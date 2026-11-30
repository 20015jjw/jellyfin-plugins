using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Querying;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Rewrites the result of the resume-items endpoints (what every client shows as Continue Watching):
/// one entry per series, and nothing that is already marked played.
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

    private const string StartIndexArg = "startIndex";
    private const string LimitArg = "limit";
    private const string EnableUserDataArg = "enableUserData";

    private static readonly HashSet<string> _resumeActions = new(StringComparer.Ordinal)
    {
        "GetResumeItems",
        "GetResumeItemsLegacy",
    };

    private readonly ILogger<ResumeItemsFilter> _logger;

    /// <summary>
    /// Initializes a new instance of the <see cref="ResumeItemsFilter"/> class.
    /// </summary>
    /// <param name="logger">The logger.</param>
    public ResumeItemsFilter(ILogger<ResumeItemsFilter> logger)
    {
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
            var tidy = Tidy(result.Items);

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
    /// Keeps, for each series, only its most recently played episode, and drops anything already played.
    /// </summary>
    /// <param name="items">Resumable items, most recently played first (the server's order).</param>
    /// <returns>The tidied list, in the same order.</returns>
    /// <remarks>
    /// The series is decided by its most recently played episode: if that one is finished, the series
    /// is left out entirely, rather than falling back to an older, half-watched episode.
    /// </remarks>
    public static List<BaseItemDto> Tidy(IReadOnlyList<BaseItemDto> items)
    {
        var seenSeries = new HashSet<Guid>();
        var kept = new List<BaseItemDto>(items.Count);

        foreach (var item in items)
        {
            if (item.Type == BaseItemKind.Episode
                && item.SeriesId is { } seriesId
                && seriesId != Guid.Empty
                && !seenSeries.Add(seriesId))
            {
                continue; // an episode of this series was played more recently
            }

            if (item.UserData?.Played == true)
            {
                continue;
            }

            kept.Add(item);
        }

        return kept;
    }
}
