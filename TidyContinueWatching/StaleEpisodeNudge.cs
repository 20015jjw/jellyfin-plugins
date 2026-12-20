using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using MediaBrowser.Controller.Dto;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.TV;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Controller.TV;
using MediaBrowser.Model.Querying;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Helps a device that was left behind on another device (typically a paused tab) catch up:
/// <list type="bullet">
/// <item>Resuming a video from its own old spot while another device has since played further moves it
/// there, with a toast saying so.</item>
/// <item>Resuming an episode you already finished, while the next episode has progress, shows a toast,
/// queues the next episode so the player's Next button (and its Up Next popup) goes there, and moves it to
/// the saved position once it starts.</item>
/// </list>
/// </summary>
public sealed class StaleEpisodeNudge : IHostedService
{
    private static readonly TimeSpan _notConnectedRecheck = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan _notConnectedGiveUp = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan _seekWindow = TimeSpan.FromHours(6);


    private readonly ISessionManager _sessionManager;
    private readonly IUserDataManager _userDataManager;
    private readonly ITVSeriesManager _tvSeriesManager;
    private readonly ILogger<StaleEpisodeNudge> _logger;

    // (session, episode) pairs already nudged, and when each was last looked at.
    // Per (session, episode): first heard of, last paused, last looked at, and waiting for remote control
    // (until when). Per (session, next episode): queued.
    private readonly ConcurrentDictionary<(string SessionId, Guid ItemId), DateTime> _seen = new();
    private readonly ConcurrentDictionary<(string SessionId, Guid ItemId), DateTime> _paused = new();
    private readonly ConcurrentDictionary<(string SessionId, Guid ItemId), DateTime> _lastChecked = new();
    private readonly ConcurrentDictionary<(string SessionId, Guid ItemId), DateTime> _waitingForControl = new();
    private readonly ConcurrentDictionary<(string SessionId, Guid ItemId), DateTime> _queued = new();
    private DateTime _lastPrune = DateTime.MinValue;

    // Per session: the queued episode to move to its saved position when it starts.
    private readonly ConcurrentDictionary<string, PendingSeek> _pendingSeeks = new(StringComparer.Ordinal);

    private readonly PositionTracker _tracker;
    private readonly ClientRegistry _clients;

    /// <summary>
    /// Initializes a new instance of the <see cref="StaleEpisodeNudge"/> class.
    /// </summary>
    /// <param name="sessionManager">The session manager.</param>
    /// <param name="userDataManager">The user data manager.</param>
    /// <param name="tvSeriesManager">The TV series manager, for Next Up.</param>
    /// <param name="tracker">Where each device last played each video.</param>
    /// <param name="clients">Which devices run the page script.</param>
    /// <param name="logger">The logger.</param>
    public StaleEpisodeNudge(
        ISessionManager sessionManager,
        IUserDataManager userDataManager,
        ITVSeriesManager tvSeriesManager,
        PositionTracker tracker,
        ClientRegistry clients,
        ILogger<StaleEpisodeNudge> logger)
    {
        _sessionManager = sessionManager;
        _userDataManager = userDataManager;
        _tvSeriesManager = tvSeriesManager;
        _tracker = tracker;
        _clients = clients;
        _logger = logger;
    }

    /// <inheritdoc />
    public Task StartAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart += OnPlaybackStart;
        _sessionManager.PlaybackProgress += OnPlaybackProgress;
        _sessionManager.PlaybackStopped += OnPlaybackStopped;
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart -= OnPlaybackStart;
        _sessionManager.PlaybackProgress -= OnPlaybackProgress;
        _sessionManager.PlaybackStopped -= OnPlaybackStopped;
        return Task.CompletedTask;
    }

    private void OnPlaybackStart(object? sender, PlaybackProgressEventArgs e)
    {
        CatchUpIfBehind(e, isStart: true);
        Dispatch(e, isStart: true);
    }

    private void OnPlaybackProgress(object? sender, PlaybackProgressEventArgs e)
    {
        CatchUpIfBehind(e, isStart: false);
        Dispatch(e, isStart: false);
    }

    private void OnPlaybackStopped(object? sender, PlaybackStopEventArgs e)
    {
        if (e.PlayedToCompletion && e.Session is not null && e.Item is Video video && e.Users is { Count: > 0 })
        {
            _tracker.MarkCompleted(e.Users[0].Id, PrimaryId(video), DeviceKey(e.Session), DateTime.UtcNow);
        }
    }

    /// <summary>
    /// Same video, different device: if this device is resuming from its own old spot while another device
    /// has since played further, move it there.
    /// </summary>
    private void CatchUpIfBehind(PlaybackProgressEventArgs e, bool isStart)
    {
        if (e.Session is not { } session
            || e.Item is not Video video
            || e.Users is not { Count: > 0 }
            || e.PlaybackPositionTicks is not { } position)
        {
            return;
        }

        // Synchronous and in memory, so reports are taken in the order they arrive.
        var now = DateTime.UtcNow;
        var hasScript = _clients.IsPresent(DeviceKey(session), now);
        var aboutToBeMoved = _pendingSeeks.TryGetValue(session.Id, out var pending) && pending.ItemIds.Contains(video.Id);
        var decision = _tracker.Observe(
            e.Users[0].Id,
            PrimaryId(video),
            DeviceKey(session),
            session.DeviceName ?? session.Client ?? "another device",
            position,
            e.IsPaused,
            isStart,
            canControl: session.SupportsMediaControl || hasScript,
            skip: aboutToBeMoved,
            now,
            pageScript: hasScript);

        if (decision.Notable)
        {
            _logger.LogInformation(
                "Tidy Continue Watching: {Device} ({Client}) {Action} {Item} at {Position}: {Reason}",
                session.DeviceName,
                session.Client,
                isStart ? "started" : "is playing",
                Describe(video),
                FormatPosition(position),
                decision.Reason);
        }

        if (decision.CatchUp is not { } catchUp)
        {
            return;
        }

        if (hasScript)
        {
            // The page script moves its own player: leave the catch-up for it to collect (it may also have
            // worked it out already, before this report arrived).
            var kept = _clients.Offer((e.Users[0].Id, PrimaryId(video), DeviceKey(session)), catchUp, position, now);
            _logger.LogInformation(
                "Tidy Continue Watching: {Device} runs the page script; {What}",
                session.DeviceName,
                kept ? "left the move for it to collect" : "it has just moved itself");
            return;
        }

        _ = Task.Run(async () =>
        {
            try
            {
                await _sessionManager.SendPlaystateCommand(
                    null!,
                    session.Id,
                    new PlaystateRequest { Command = PlaystateCommand.Seek, SeekPositionTicks = catchUp.PositionTicks },
                    CancellationToken.None).ConfigureAwait(false);

                await _sessionManager.SendMessageCommand(
                    null!,
                    session.Id,
                    new MessageCommand
                    {
                        Header = "Picked up where you left off",
                        Text = string.Format(
                            CultureInfo.InvariantCulture,
                            "Jumped to {0}, where you got to on {1}.",
                            FormatPosition(catchUp.PositionTicks),
                            catchUp.FromDevice),
                        TimeoutMs = 10000,
                    },
                    CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Tidy Continue Watching: could not move {Device} forward in {Item}", session.DeviceName, Describe(video));
            }
        });
    }

    /// <summary>
    /// Gets the key a device is known by: its device id, which is also what the page script's requests carry.
    /// </summary>
    /// <param name="session">The session.</param>
    /// <returns>The key.</returns>
    internal static string DeviceKey(SessionInfo session) =>
        string.IsNullOrEmpty(session.DeviceId) ? session.Id : session.DeviceId;

    private void Dispatch(PlaybackProgressEventArgs e, bool isStart)
    {
        if (e.Session is null || e.Item is not Episode || e.Users is not { Count: > 0 })
        {
            return;
        }

        // Off the session manager's thread; never let a failure here affect playback reporting.
        _ = Task.Run(async () =>
        {
            try
            {
                await HandleAsync(e, isStart).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Tidy Continue Watching: error while checking {Item} on {Device}", e.Item.Name, e.Session.DeviceName);
            }
        });
    }

    private async Task HandleAsync(PlaybackProgressEventArgs e, bool isStart)
    {
        var session = e.Session;
        var episode = (Episode)e.Item;
        var user = e.Users[0];

        if (_pendingSeeks.TryGetValue(session.Id, out var pending) && pending.ItemIds.Contains(episode.Id))
        {
            await HandlePendingSeekAsync(e, session, episode, user, pending, isStart).ConfigureAwait(false);
            return;
        }

        var key = (session.Id, episode.Id);
        var now = DateTime.UtcNow;
        PruneIfDue(now);

        if (e.IsPaused)
        {
            // The next unpaused report is a resume.
            _paused[key] = now;
            _seen.TryAdd(key, now);
            return;
        }

        // Look only when the player starts or resumes this episode (or when the plugin first hears of it),
        // plus a retry every few seconds while waiting for a player to reconnect.
        var firstSeen = _seen.TryAdd(key, now);
        var resumed = isStart | _paused.TryRemove(key, out _) | firstSeen;
        var waiting = _waitingForControl.TryGetValue(key, out var waitingUntil);
        if (waiting && now > waitingUntil)
        {
            _waitingForControl.TryRemove(key, out _);
            _logger.LogInformation(
                "Tidy Continue Watching: {Device} ({Client}) never became remote-controllable while playing finished {Episode}; giving up",
                session.DeviceName,
                session.Client,
                Describe(episode));
            waiting = false;
        }

        if (!resumed && !waiting)
        {
            return;
        }

        if (!resumed && _lastChecked.TryGetValue(key, out var last) && now - last < _notConnectedRecheck)
        {
            return;
        }

        _lastChecked[key] = now;

        // Cheap test first: only an episode that's already finished can be a stale one.
        if (_userDataManager.GetUserData(user, episode) is not { Played: true })
        {
            _waitingForControl.TryRemove(key, out _);
            return;
        }

        var (nextUp, nextUpPosition, skip) = FindNextUp(user, episode);
        if (skip is null && _clients.IsPresent(DeviceKey(session), now))
        {
            skip = "it runs the page script, which moves on by itself";
        }

        if (skip is not null)
        {
            _waitingForControl.TryRemove(key, out _);
            if (resumed)
            {
                _logger.LogInformation(
                    "Tidy Continue Watching: {Device} ({Client}) resumed finished {Episode}; not offering anything: {Reason}",
                    session.DeviceName,
                    session.Client,
                    Describe(episode),
                    skip);
            }

            return;
        }

        if (!session.SupportsMediaControl)
        {
            // Typically a browser tab that was off screen and is still reconnecting: look again every few
            // seconds, for up to a minute. A player that never connects (some native apps) is then left alone.
            if (_waitingForControl.TryAdd(key, now + _notConnectedGiveUp))
            {
                _logger.LogInformation(
                    "Tidy Continue Watching: {Device} ({Client}) resumed finished {Episode}, but it can't be remote-controlled yet (not connected); will keep trying",
                    session.DeviceName,
                    session.Client,
                    Describe(episode));
            }

            return;
        }

        _waitingForControl.TryRemove(key, out _);
        _pendingSeeks[session.Id] = new PendingSeek(VersionIds(nextUp!), nextUpPosition, now + _seekWindow);

        // The web player queues the following episodes itself when auto-play is on; only queue it when
        // it isn't already next, and only once per player.
        var alreadyNext = IsNextInQueue(session, episode, nextUp!);
        var queue = !alreadyNext && _queued.TryAdd((session.Id, PrimaryId(nextUp!)), now);

        _logger.LogInformation(
            "Tidy Continue Watching: {Device} ({Client}) resumed finished {Episode}; offering {NextUp} at {Position} ({Queue})",
            session.DeviceName,
            session.Client,
            Describe(episode),
            Describe(nextUp!),
            FormatPosition(nextUpPosition),
            alreadyNext ? "already next in its queue" : queue ? "queued next" : "queued earlier");

        if (queue)
        {
            await _sessionManager.SendPlayCommand(
                null!,
                session.Id,
                new PlayRequest
                {
                    ItemIds = [nextUp!.Id],
                    PlayCommand = PlayCommand.PlayNext,
                    ControllingUserId = user.Id,
                },
                CancellationToken.None).ConfigureAwait(false);
        }

        await _sessionManager.SendMessageCommand(
            null!,
            session.Id,
            new MessageCommand
            {
                // No timeout: the web client shows a dialog rather than a toast. A toast sits on top of the
                // player's Next button for its few seconds; the dialog is centered and closes with a tap
                // anywhere outside it.
                Header = "You're further along",
                Text = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0} is at {1} on another device. Press Next ⏭ (or Shift+N) to jump there.",
                    Describe(nextUp!),
                    FormatPosition(nextUpPosition)),
            },
            CancellationToken.None).ConfigureAwait(false);
    }

    /// <summary>
    /// For an episode you've finished: the show's Next Up episode to move on to, if it comes right after this
    /// one and has a saved position (or, with <paramref name="finishedElsewhere"/>, even without one: then
    /// it starts from the beginning).
    /// </summary>
    /// <param name="user">The user.</param>
    /// <param name="episode">The finished episode a player is on.</param>
    /// <param name="finishedElsewhere">Whether another device finished this episode while the player was
    /// partway through it, so it's behind even if the next episode hasn't been started.</param>
    /// <returns>The episode and where to start it, or why not.</returns>
    internal (BaseItem? NextUp, long PositionTicks, string? Skip) FindNextUp(User user, Episode episode, bool finishedElsewhere = false)
    {
        if (_userDataManager.GetUserData(user, episode) is not { Played: true })
        {
            return (null, 0, "it isn't marked played");
        }

        var series = episode.Series;
        var nextUp = series is null ? null : GetNextUp(user, series.Id);
        long position;
        if (series is null || nextUp is null)
        {
            return (null, 0, "the show has no Next Up episode");
        }

        if (SameEpisode(nextUp, episode))
        {
            return (null, 0, "it is the show's Next Up itself");
        }

        if ((position = GetSavedPosition(user, nextUp)) <= 0 && !finishedElsewhere)
        {
            return (null, 0, "Next Up " + Describe(nextUp) + " has no saved position, and no other device finished this one while this device was partway through it");
        }

        if (!IsImmediatelyBefore(series, user, episode, nextUp))
        {
            return (null, 0, "it isn't the episode right before Next Up " + Describe(nextUp));
        }

        return (nextUp, position, null);
    }

    private static bool IsNextInQueue(SessionInfo session, Episode current, BaseItem nextUp)
    {
        var queue = session.NowPlayingQueue;
        if (queue is not { Count: > 1 })
        {
            return false;
        }

        var currentIds = VersionIds(current);
        var nextIds = VersionIds(nextUp);
        for (var i = 0; i < queue.Count - 1; i++)
        {
            if (currentIds.Contains(queue[i].Id))
            {
                return nextIds.Contains(queue[i + 1].Id);
            }
        }

        return false;
    }

    private void PruneIfDue(DateTime now)
    {
        if (now - _lastPrune < TimeSpan.FromHours(1))
        {
            return;
        }

        _lastPrune = now;
        var cutoff = now - TimeSpan.FromDays(1);
        Prune(_seen, cutoff);
        Prune(_paused, cutoff);
        Prune(_lastChecked, cutoff);
        Prune(_queued, now - _seekWindow);
    }

    private async Task HandlePendingSeekAsync(
        PlaybackProgressEventArgs e,
        SessionInfo session,
        Episode episode,
        User user,
        PendingSeek pending,
        bool isStart)
    {
        if (DateTime.UtcNow > pending.Expires)
        {
            _pendingSeeks.TryRemove(session.Id, out _);
            return;
        }

        if (isStart)
        {
            // The saved position is still intact at start (the first progress report from near 0:00
            // overwrites it), so refresh the target in case it moved since the nudge.
            var fresh = GetSavedPosition(user, episode);
            if (fresh > 0)
            {
                _pendingSeeks[session.Id] = pending with { PositionTicks = fresh };
            }

            return;
        }

        // Wait for a progress report: by then the player is ready to take a seek.
        _pendingSeeks.TryRemove(session.Id, out _);
        var position = e.PlaybackPositionTicks ?? 0;
        if (position >= pending.PositionTicks - PositionTracker.ThresholdTicks)
        {
            return; // already there, or past it
        }

        _logger.LogInformation(
            "Tidy Continue Watching: {Device} started {Episode} at {From}; moving it to {To}",
            session.DeviceName,
            Describe(episode),
            FormatPosition(position),
            FormatPosition(pending.PositionTicks));

        await _sessionManager.SendPlaystateCommand(
            null!,
            session.Id,
            new PlaystateRequest
            {
                Command = PlaystateCommand.Seek,
                SeekPositionTicks = pending.PositionTicks,
            },
            CancellationToken.None).ConfigureAwait(false);
    }

    private BaseItem? GetNextUp(User user, Guid seriesId)
    {
        return _tvSeriesManager.GetNextUp(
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
    }

    private long GetSavedPosition(User user, BaseItem item)
    {
        var versions = item is Video video ? video.GetAllVersions().Cast<BaseItem>().Append(item) : [item];
        return versions.Max(v => _userDataManager.GetUserData(user, v)?.PlaybackPositionTicks ?? 0);
    }

    private static bool IsImmediatelyBefore(Series series, User user, Episode episode, BaseItem nextUp)
    {
        var order = series.GetEpisodes(user, new DtoOptions(false) { EnableImages = false }, false)
            .Where(i => !i.IsVirtualItem)
            .Select(i => i.Id)
            .ToList();

        var episodeIndex = order.IndexOf(PrimaryId(episode));
        var nextUpIndex = order.IndexOf(PrimaryId(nextUp));
        return episodeIndex >= 0 && nextUpIndex == episodeIndex + 1;
    }

    /// <summary>
    /// Gets a video's primary version, which is what positions are tracked by.
    /// </summary>
    /// <param name="item">The item.</param>
    /// <returns>The id.</returns>
    internal static Guid PrimaryId(BaseItem item) =>
        item is Video { PrimaryVersionId: { } primary } ? primary : item.Id;

    private static bool SameEpisode(BaseItem a, BaseItem b) => PrimaryId(a) == PrimaryId(b);

    private static HashSet<Guid> VersionIds(BaseItem item) =>
        item is Video video ? video.GetAllVersions().Select(v => v.Id).Append(item.Id).ToHashSet() : [item.Id];

    /// <summary>
    /// Gets a short name for an item, like "Friends S4E22".
    /// </summary>
    /// <param name="item">The item.</param>
    /// <returns>The name.</returns>
    internal static string Describe(BaseItem item) => item is Episode ep
        ? string.Format(CultureInfo.InvariantCulture, "{0} S{1}E{2}", ep.SeriesName, ep.ParentIndexNumber, ep.IndexNumber)
        : item.Name;

    /// <summary>
    /// Formats a position like 12:34 or 1:02:03.
    /// </summary>
    /// <param name="ticks">The position.</param>
    /// <returns>The text.</returns>
    internal static string FormatPosition(long ticks)
    {
        var t = TimeSpan.FromTicks(ticks);
        return t.TotalHours >= 1
            ? t.ToString(@"h\:mm\:ss", CultureInfo.InvariantCulture)
            : t.ToString(@"m\:ss", CultureInfo.InvariantCulture);
    }

    private static void Prune<TKey>(ConcurrentDictionary<TKey, DateTime> map, DateTime olderThan)
        where TKey : notnull
    {
        foreach (var (key, when) in map)
        {
            if (when < olderThan)
            {
                map.TryRemove(key, out _);
            }
        }
    }

    private sealed record PendingSeek(HashSet<Guid> ItemIds, long PositionTicks, DateTime Expires);
}
