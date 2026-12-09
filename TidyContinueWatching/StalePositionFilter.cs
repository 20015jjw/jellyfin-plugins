using System;
using System.Collections.Concurrent;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Stops a player that's left behind from overwriting the newer position: in a paused report, or the report
/// a player sends when it stops, from a device that another device has played past since, the position is
/// replaced with the other device's before the server saves it.
/// </summary>
/// <remarks>
/// <para>Players keep reporting while paused (the web client every 10 seconds) and the server saves each
/// report, so a tab left paused on one device kept putting its old spot back. Dropping those reports instead
/// would backfire: the server then stops the session as idle after 5 minutes and saves the session's last
/// known position, which would be the old one. With the position rewritten, that last known position is the
/// newer one too.</para>
/// <para>Reports while playing are never touched, nor are reports from the device that played most
/// recently. If the other device finished the video, the position becomes 0, so the old spot doesn't come
/// back on a finished episode.</para>
/// </remarks>
public class StalePositionFilter : IAsyncActionFilter
{
    private readonly IAuthorizationContext _authContext;
    private readonly ILibraryManager _libraryManager;
    private readonly PositionTracker _tracker;
    private readonly ILogger<StalePositionFilter> _logger;

    // Per (device, video): the last replacement logged, so a paused tab's reports log once, not every 10 s.
    private static readonly ConcurrentDictionary<(string Device, Guid Item), long> _logged = new();

    /// <summary>
    /// Initializes a new instance of the <see cref="StalePositionFilter"/> class.
    /// </summary>
    /// <param name="authContext">Who is reporting.</param>
    /// <param name="libraryManager">The library manager.</param>
    /// <param name="tracker">Where each device last played each video.</param>
    /// <param name="logger">The logger.</param>
    public StalePositionFilter(IAuthorizationContext authContext, ILibraryManager libraryManager, PositionTracker tracker, ILogger<StalePositionFilter> logger)
    {
        _authContext = authContext;
        _libraryManager = libraryManager;
        _tracker = tracker;
        _logger = logger;
    }

    /// <inheritdoc />
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (context.ActionDescriptor is ControllerActionDescriptor { ControllerName: "Playstate" } action)
        {
            try
            {
                await RewriteAsync(context, action.ActionName).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // Never let this get in the way of playback reporting.
                _logger.LogError(ex, "Tidy Continue Watching: could not check a playback report; leaving it as it is");
            }
        }

        await next().ConfigureAwait(false);
    }

    private async Task RewriteAsync(ActionExecutingContext context, string actionName)
    {
        var args = context.ActionArguments;
        switch (actionName)
        {
            case "ReportPlaybackProgress" when args.TryGetValue("playbackProgressInfo", out var a) && a is PlaybackProgressInfo info:
                if (info.IsPaused && info.PositionTicks is { } paused)
                {
                    var replaced = await ReplacementAsync(context, info.ItemId, paused).ConfigureAwait(false);
                    if (replaced is { } r)
                    {
                        info.PositionTicks = r;
                    }
                }

                break;

            case "ReportPlaybackStopped" when args.TryGetValue("playbackStopInfo", out var a) && a is PlaybackStopInfo stop:
                if (stop.PositionTicks is { } stopped)
                {
                    var replaced = await ReplacementAsync(context, stop.ItemId, stopped).ConfigureAwait(false);
                    if (replaced is { } r)
                    {
                        stop.PositionTicks = r;
                    }
                }

                break;

            case "OnPlaybackProgress" or "OnPlaybackProgressLegacy":
            case "OnPlaybackStopped" or "OnPlaybackStoppedLegacy":
                // Older clients: the same reports as query parameters.
                var isProgress = actionName.StartsWith("OnPlaybackProgress", StringComparison.Ordinal);
                var isPaused = args.TryGetValue("isPaused", out var p) && p is true;
                if ((!isProgress || isPaused)
                    && args.TryGetValue("itemId", out var id) && id is Guid itemId
                    && args.TryGetValue("positionTicks", out var pos) && pos is long position)
                {
                    var replaced = await ReplacementAsync(context, itemId, position).ConfigureAwait(false);
                    if (replaced is { } r)
                    {
                        args["positionTicks"] = r;
                    }
                }

                break;
        }
    }

    private async Task<long?> ReplacementAsync(ActionExecutingContext context, Guid itemId, long positionTicks)
    {
        if (_libraryManager.GetItemById(itemId) is not Video video)
        {
            return null;
        }

        var auth = await _authContext.GetAuthorizationInfo(context.HttpContext).ConfigureAwait(false);
        if (auth.User is null || string.IsNullOrEmpty(auth.DeviceId))
        {
            return null;
        }

        var primary = StaleEpisodeNudge.PrimaryId(video);
        if (_tracker.StaleReplacement(auth.User.Id, primary, auth.DeviceId) is not { } replacement
            || Math.Abs(replacement.PositionTicks - positionTicks) < TimeSpan.FromSeconds(1).Ticks)
        {
            _logged.TryRemove((auth.DeviceId, primary), out _);
            return null;
        }

        if (!_logged.TryGetValue((auth.DeviceId, primary), out var last) || last != replacement.PositionTicks)
        {
            _logged[(auth.DeviceId, primary)] = replacement.PositionTicks;
            _logger.LogInformation(
                "Tidy Continue Watching: {Device} ({Client}) is sitting at {Old} in {Item}, but {Other} played since; saving {New} instead",
                auth.Device,
                auth.Client,
                StaleEpisodeNudge.FormatPosition(positionTicks),
                StaleEpisodeNudge.Describe(video),
                replacement.FromDevice,
                replacement.PositionTicks == 0 ? "0:00 (it finished it)" : StaleEpisodeNudge.FormatPosition(replacement.PositionTicks));
        }

        return replacement.PositionTicks;
    }
}
