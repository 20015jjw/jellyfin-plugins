using System;
using System.IO;
using System.Linq;
using System.Net.Mime;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching.Api;

/// <summary>
/// The page script that <see cref="WebClientInjector"/> adds to the web client, and what it asks the server:
/// whether this device is behind another one, when a video starts, resumes or comes back on screen.
/// </summary>
[ApiController]
[Route("TidyContinueWatching")]
public class TidyContinueWatchingController : ControllerBase
{
    private static readonly Lazy<string> Script = new(() =>
    {
        using var stream = typeof(TidyContinueWatchingController).Assembly
            .GetManifestResourceStream("Jellyfin.Plugin.TidyContinueWatching.Web.client.js")
            ?? throw new InvalidOperationException("client.js is missing from the plugin");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    });

    private readonly IAuthorizationContext _authContext;
    private readonly ILibraryManager _libraryManager;
    private readonly ISessionManager _sessionManager;
    private readonly PositionTracker _tracker;
    private readonly ClientRegistry _clients;
    private readonly StaleEpisodeNudge _nudge;
    private readonly ILogger<TidyContinueWatchingController> _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="TidyContinueWatchingController"/> class.
    /// </summary>
    /// <param name="authContext">Who is asking.</param>
    /// <param name="libraryManager">The library manager.</param>
    /// <param name="sessionManager">The session manager.</param>
    /// <param name="tracker">Where each device last played each video.</param>
    /// <param name="clients">Which devices run the page script.</param>
    /// <param name="nudge">The server-side catch-up, for its Next Up rules.</param>
    /// <param name="logger">The logger.</param>
    public TidyContinueWatchingController(
        IAuthorizationContext authContext,
        ILibraryManager libraryManager,
        ISessionManager sessionManager,
        PositionTracker tracker,
        ClientRegistry clients,
        StaleEpisodeNudge nudge,
        ILogger<TidyContinueWatchingController> logger)
    {
        _authContext = authContext;
        _libraryManager = libraryManager;
        _sessionManager = sessionManager;
        _tracker = tracker;
        _clients = clients;
        _nudge = nudge;
        _logger = logger;
    }

    /// <summary>
    /// Gets the page script.
    /// </summary>
    /// <returns>The script.</returns>
    [HttpGet("client.js")]
    [AllowAnonymous] // The login page loads it too; it holds nothing but the plugin's version.
    [ProducesResponseType(StatusCodes.Status200OK)]
    public IActionResult GetClientScript()
    {
        var settings = new { version = Plugin.Instance?.Version.ToString() ?? "0" };
        var body = "{\nconst TIDY_CONTINUE_WATCHING_CONFIG = " + JsonSerializer.Serialize(settings) + ";\n" + Script.Value + "\n}\n";
        var bytes = Encoding.UTF8.GetBytes(body);
        var etag = "\"tcw-" + Convert.ToHexString(SHA256.HashData(bytes), 0, 8).ToLowerInvariant() + "\"";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.ETag = etag;
        if (Request.Headers.IfNoneMatch.ToString().Contains(etag, StringComparison.Ordinal))
        {
            return StatusCode(StatusCodes.Status304NotModified);
        }

        return File(bytes, "application/javascript; charset=utf-8");
    }

    /// <summary>
    /// Records that the calling device runs the page script, so the server stops pushing catch-ups to it.
    /// </summary>
    /// <returns>Nothing.</returns>
    [HttpPost("Hello")]
    [Authorize]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    public async Task<IActionResult> Hello()
    {
        var auth = await _authContext.GetAuthorizationInfo(Request).ConfigureAwait(false);
        _clients.Hello(auth.DeviceId ?? string.Empty, DateTime.UtcNow);
        return NoContent();
    }

    /// <summary>
    /// Says whether the calling device should move: to a further spot in the same video, or on to the next
    /// episode when this one was finished elsewhere.
    /// </summary>
    /// <param name="itemId">What the device is playing.</param>
    /// <param name="positionTicks">Where it is.</param>
    /// <param name="trigger">Why it asks: <c>resume</c> (started or resumed) or <c>visible</c> (its tab came
    /// back on screen while paused). Moving on to another episode only happens on <c>resume</c>.</param>
    /// <returns>What to do.</returns>
    [HttpGet("Check")]
    [Authorize]
    [Produces(MediaTypeNames.Application.Json)]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public async Task<ActionResult<CheckResult>> Check([FromQuery] Guid itemId, [FromQuery] long positionTicks, [FromQuery] string? trigger)
    {
        var auth = await _authContext.GetAuthorizationInfo(Request).ConfigureAwait(false);
        var user = auth.User;
        var now = DateTime.UtcNow;
        _clients.Hello(auth.DeviceId ?? string.Empty, now);
        if (user is null || _libraryManager.GetItemById(itemId) is not Video video)
        {
            return new CheckResult("none", "not a video, or no user");
        }

        var onResume = !string.Equals(trigger, "visible", StringComparison.OrdinalIgnoreCase);
        var device = string.IsNullOrEmpty(auth.Device) ? "this device" : auth.Device;
        CheckResult result;
        string reason;

        var (nextUp, nextUpPosition, skip) = onResume && video is Episode episode
            ? _nudge.FindNextUp(user, episode)
            : (null, 0L, "not an episode being resumed");

        if (nextUp is not null)
        {
            var finishedOn = _tracker.WhoFinished(user.Id, StaleEpisodeNudge.PrimaryId(video));
            result = new CheckResult(
                "next",
                null,
                nextUpPosition,
                finishedOn,
                nextUp.Id.ToString("N"),
                StaleEpisodeNudge.Describe(nextUp),
                StaleEpisodeNudge.Describe(video));
            reason = "moving on to " + StaleEpisodeNudge.Describe(nextUp) + " at " + StaleEpisodeNudge.FormatPosition(nextUpPosition);
        }
        else
        {
            var key = (user.Id, StaleEpisodeNudge.PrimaryId(video), auth.DeviceId ?? string.Empty);

            // What the tracker says now, unless this device's resume report got here first (then the tracker has
            // it as the latest, and the move it worked out from that report is waiting).
            var (catchUp, peekReason) = _tracker.Peek(user.Id, key.Item2, key.Item3, positionTicks);
            var waiting = _clients.Take(key, positionTicks, now);
            catchUp ??= waiting;
            reason = catchUp is null ? peekReason : "moving it to where " + catchUp.FromDevice + " got to";

            if (catchUp is not null)
            {
                _clients.Acted(key, now);
                _tracker.RecordMoved(user.Id, key.Item2, key.Item3, device, catchUp.PositionTicks, now);
                result = new CheckResult("seek", null, catchUp.PositionTicks, catchUp.FromDevice);
            }
            else
            {
                result = new CheckResult("none", reason);
                reason = (video is Episode ? "same episode: " : string.Empty) + reason + (onResume && video is Episode ? "; next episode: " + skip : string.Empty);
            }
        }

        _logger.LogInformation(
            "Tidy Continue Watching: {Device} ({Client}, page script) {Trigger} {Item} at {Position}: {Reason}",
            device,
            auth.Client,
            onResume ? "resumed" : "came back to",
            StaleEpisodeNudge.Describe(video),
            StaleEpisodeNudge.FormatPosition(positionTicks),
            reason);
        return result;
    }

    /// <summary>
    /// Starts a video at a position on the calling device, through its websocket: what the page script falls
    /// back to when it can't start it itself.
    /// </summary>
    /// <param name="itemId">The video.</param>
    /// <param name="positionTicks">Where to start.</param>
    /// <returns>Whether the command could be sent.</returns>
    [HttpPost("Play")]
    [Authorize]
    [Produces(MediaTypeNames.Application.Json)]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public async Task<ActionResult<PlayResult>> Play([FromQuery] Guid itemId, [FromQuery] long positionTicks)
    {
        var auth = await _authContext.GetAuthorizationInfo(Request).ConfigureAwait(false);
        var user = auth.User;
        var session = user is null ? null : _sessionManager.Sessions.FirstOrDefault(s =>
            s.UserId.Equals(user.Id) && string.Equals(s.DeviceId, auth.DeviceId, StringComparison.OrdinalIgnoreCase));
        if (user is null || session is null || !session.SupportsMediaControl)
        {
            return new PlayResult(false);
        }

        await _sessionManager.SendPlayCommand(
            null!,
            session.Id,
            new PlayRequest
            {
                ItemIds = [itemId],
                PlayCommand = PlayCommand.PlayNow,
                StartPositionTicks = positionTicks,
                ControllingUserId = user.Id,
            },
            CancellationToken.None).ConfigureAwait(false);
        return new PlayResult(true);
    }
}

/// <summary>
/// What the page script should do.
/// </summary>
/// <param name="Action"><c>none</c>, <c>seek</c> (to <paramref name="PositionTicks"/> in the same video) or
/// <c>next</c> (start <paramref name="ItemId"/> at <paramref name="PositionTicks"/>).</param>
/// <param name="Reason">Why nothing, for the console.</param>
/// <param name="PositionTicks">Where to go.</param>
/// <param name="FromDevice">The device that got there (or finished the episode), if known.</param>
/// <param name="ItemId">For <c>next</c>: the episode to start.</param>
/// <param name="ItemName">For <c>next</c>: its short name, like "Friends S4E23".</param>
/// <param name="FinishedName">For <c>next</c>: the finished episode's short name.</param>
public record CheckResult(
    string Action,
    string? Reason,
    long? PositionTicks = null,
    string? FromDevice = null,
    string? ItemId = null,
    string? ItemName = null,
    string? FinishedName = null);

/// <summary>
/// Whether a play command could be sent.
/// </summary>
/// <param name="Sent">Whether the device was connected and the command went out.</param>
public record PlayResult(bool Sent);
