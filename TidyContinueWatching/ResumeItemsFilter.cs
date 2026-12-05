using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using MediaBrowser.Controller.Dto;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.TV;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Querying;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Rewrites the result of the resume-items endpoints (what every client shows as Continue Watching):
/// for each series only its Next Up episode, and nothing that is already marked played.
/// </summary>
/// <remarks>
/// The server pages the list before we see it, so the filter asks it for the whole list
/// (up to <see cref="FetchLimit"/>), tidies that, and then applies the client's own paging.
/// </remarks>
public class ResumeItemsFilter : IAsyncActionFilter
{
    /// <summary>
    /// The most resumable items fetched from the server per request.
    /// </summary>
    public const int FetchLimit = 1000;

    private const string UserIdArg = "userId";
    private const string StartIndexArg = "startIndex";
    private const string LimitArg = "limit";
    private const string EnableUserDataArg = "enableUserData";

    // Jellyfin.Api's InternalClaimTypes.UserId; that assembly isn't referenced by plugins.
    private const string UserIdClaim = "Jellyfin-UserId";

    private static readonly HashSet<string> _resumeActions = new(StringComparer.Ordinal)
    {
        "GetResumeItems",
        "GetResumeItemsLegacy",
    };

    private readonly ITVSeriesManager _tvSeriesManager;
    private readonly IUserManager _userManager;
    private readonly ILogger<ResumeItemsFilter> _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="ResumeItemsFilter"/> class.
    /// </summary>
    /// <param name="tvSeriesManager">The TV series manager, for Next Up.</param>
    /// <param name="userManager">The user manager.</param>
    /// <param name="logger">The logger.</param>
    public ResumeItemsFilter(ITVSeriesManager tvSeriesManager, IUserManager userManager, ILogger<ResumeItemsFilter> logger)
    {
        _tvSeriesManager = tvSeriesManager;
        _userManager = userManager;
        _logger = logger;
    }

    /// <inheritdoc />
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (context.ActionDescriptor is not ControllerActionDescriptor action
            || action.ControllerName != "Items"
            || !_resumeActions.Contains(action.ActionName))
        {
            await next().ConfigureAwait(false);
            return;
        }

        var args = context.ActionArguments;
        var startIndex = args.TryGetValue(StartIndexArg, out var s) ? s as int? : null;
        var limit = args.TryGetValue(LimitArg, out var l) ? l as int? : null;
        var enableUserData = args.TryGetValue(EnableUserDataArg, out var u) ? u as bool? : null;

        // Same rule as the endpoint itself: an explicit user id wins, otherwise the signed-in user.
        var userId = args.TryGetValue(UserIdArg, out var id) && id is Guid g && g != Guid.Empty
            ? g
            : Guid.TryParse(context.HttpContext.User.FindFirst(UserIdClaim)?.Value, out var claimId) ? claimId : Guid.Empty;

        // Fetch from the top, and always with user data: the played flag lives there.
        args[StartIndexArg] = null;
        args[LimitArg] = FetchLimit;
        args[EnableUserDataArg] = true;

        var executed = await next().ConfigureAwait(false);

        if (executed.Exception is not null
            || executed.Result is not ObjectResult { Value: QueryResult<BaseItemDto> result } objectResult)
        {
            return;
        }

        try
        {
            var user = userId == Guid.Empty ? null : _userManager.GetUserById(userId);
            if (user is null)
            {
                _logger.LogWarning("Could not tell which user asked for Continue Watching; returning it unchanged");
                return;
            }

            var tidy = Tidy(result.Items, seriesId => GetNextUpIds(user, seriesId));

            IEnumerable<BaseItemDto> page = tidy.Skip(Math.Max(0, startIndex ?? 0));
            if (limit is >= 0)
            {
                page = page.Take(limit.Value);
            }

            var items = page.ToList();
            if (enableUserData == false)
            {
                // The client asked for no user data; don't hand it what we added for ourselves.
                foreach (var item in items)
                {
                    item.UserData = null;
                }
            }

            objectResult.Value = new QueryResult<BaseItemDto>(startIndex, tidy.Count, items);
            _logger.LogDebug(
                "Continue Watching: {Before} resumable items, {After} after tidying, returned {Returned}",
                result.Items.Count,
                tidy.Count,
                items.Count);
        }
        catch (Exception ex)
        {
            // Never break the home screen: fall back to what the server produced.
            _logger.LogError(ex, "Could not tidy the Continue Watching list; returning it unchanged");
        }
    }

    /// <summary>
    /// Keeps, for each series, only the resume entry for the episode Jellyfin calls Next Up, and drops
    /// any other item that is already played.
    /// </summary>
    /// <param name="items">Resumable items, most recently played first (the server's order).</param>
    /// <param name="getNextUpIds">
    /// For a series id, the ids of its Next Up episode (every version of it), or an empty set if it has none.
    /// Called at most once per series.
    /// </param>
    /// <returns>The tidied list, in the same order.</returns>
    /// <remarks>
    /// Next Up is the episode after the furthest one you have finished, the same one the series page shows.
    /// Going by it rather than by which episode was touched last means a stale progress report from another
    /// device (an episode finished on one device but still open on another) can't hide or replace the
    /// episode you're actually on. If Next Up has no saved position, the series is left to the Next Up row.
    /// </remarks>
    public static List<BaseItemDto> Tidy(IReadOnlyList<BaseItemDto> items, Func<Guid, IReadOnlySet<Guid>> getNextUpIds)
    {
        var nextUpBySeries = new Dictionary<Guid, IReadOnlySet<Guid>>();
        var shownSeries = new HashSet<Guid>();
        var kept = new List<BaseItemDto>(items.Count);

        foreach (var item in items)
        {
            if (item.Type == BaseItemKind.Episode && item.SeriesId is { } seriesId && seriesId != Guid.Empty)
            {
                if (!nextUpBySeries.TryGetValue(seriesId, out var nextUpIds))
                {
                    nextUpIds = getNextUpIds(seriesId);
                    nextUpBySeries[seriesId] = nextUpIds;
                }

                // Only the Next Up episode, and only once even if several of its versions have progress.
                if (nextUpIds.Contains(item.Id) && shownSeries.Add(seriesId))
                {
                    kept.Add(item);
                }

                continue;
            }

            if (item.UserData?.Played == true)
            {
                continue;
            }

            kept.Add(item);
        }

        return kept;
    }

    private IReadOnlySet<Guid> GetNextUpIds(User user, Guid seriesId)
    {
        var nextUp = _tvSeriesManager.GetNextUp(
            new NextUpQuery
            {
                User = user,
                SeriesId = seriesId,
                Limit = 1,
                EnableResumable = true,
                EnableRewatching = false,
                EnableTotalRecordCount = false,
            },
            new DtoOptions(false)).Items.FirstOrDefault();

        return nextUp switch
        {
            null => new HashSet<Guid>(),
            Video video => video.GetAllVersions().Select(v => v.Id).Append(video.Id).ToHashSet(),
            _ => new HashSet<Guid> { nextUp.Id },
        };
    }
}
