using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Remembers where each device last actually played each video (paused reports don't count), and spots a
/// device resuming a video from its own old spot while another device has since played further.
/// </summary>
/// <remarks>
/// The server's saved position can't be used for this: players keep reporting while paused (the web client
/// every 10 seconds), and the server stops idle sessions at their last position, so a stale device keeps
/// overwriting the newer position saved by the device you actually watched on.
/// </remarks>
public sealed class PositionTracker
{
    /// <summary>
    /// The smallest gap worth jumping for. Players report about every 10 seconds, so a smaller gap is
    /// mostly reporting lag.
    /// </summary>
    public static readonly long ThresholdTicks = TimeSpan.FromSeconds(15).Ticks;

    /// <summary>
    /// How close to its own last spot a device must resume to count as continuing. Anything further away
    /// is a deliberate choice ("play from beginning", a seek) and is left alone. This is also how long a
    /// catch-up waits for a player that can't be remote-controlled yet.
    /// </summary>
    public static readonly long ContinuingTicks = TimeSpan.FromSeconds(60).Ticks;

    private static readonly TimeSpan _forgetAfter = TimeSpan.FromDays(30);

    private readonly object _lock = new();
    private readonly Dictionary<(Guid User, Guid Item), Report> _latest = new();
    private readonly Dictionary<(Guid User, Guid Item, string Device), Report> _byDevice = new();
    private readonly Dictionary<(Guid User, Guid Item), (string DeviceName, DateTime At)> _finishedBy = new();

    // Devices that were partway through a video when another device finished it, noticed when they resumed.
    // Kept apart because the resume report itself replaces the latest report (the finish) straight away.
    private readonly Dictionary<(Guid User, Guid Item, string Device), FinishedAway> _finishedAway = new();

    // Devices whose next unpaused report is a resume (they were paused), and catch-ups held back until the
    // player can be remote-controlled.
    private readonly HashSet<(Guid User, Guid Item, string Device)> _resuming = new();
    private readonly HashSet<(Guid User, Guid Item, string Device)> _waiting = new();
    private DateTime _lastPrune = DateTime.MinValue;

    /// <summary>
    /// Records a progress report and says whether the reporting device should be moved forward.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The reporting device.</param>
    /// <param name="deviceName">The reporting device's name, for the toast on other devices.</param>
    /// <param name="positionTicks">The reported position.</param>
    /// <param name="isPaused">Whether the player is paused. Paused reports don't count as playing.</param>
    /// <param name="isStart">Whether this is the start of playback.</param>
    /// <param name="canControl">Whether the player takes remote control right now. If not, a catch-up is
    /// held back and tried again on the next reports.</param>
    /// <param name="skip">Whether something else is about to move this player; record the report only.</param>
    /// <param name="now">The current time.</param>
    /// <param name="pageScript">Whether the device runs the page script, which moves its own player. Then a
    /// catch-up is only worked out for a start or resume (for the script to collect), and the report is
    /// recorded as it is, since the player hasn't moved yet.</param>
    /// <returns>What to do, and why.</returns>
    public Decision Observe(
        Guid userId,
        Guid itemId,
        string deviceId,
        string deviceName,
        long positionTicks,
        bool isPaused,
        bool isStart,
        bool canControl,
        bool skip,
        DateTime now,
        bool pageScript = false)
    {
        var key = (userId, itemId, deviceId);
        lock (_lock)
        {
            if (isPaused)
            {
                _resuming.Add(key);
                return Decision.Quiet;
            }

            var isResume = _resuming.Remove(key) || isStart;
            _latest.TryGetValue((userId, itemId), out var latest);
            _byDevice.TryGetValue(key, out var own);

            string reason;
            CatchUp? result = null;
            if (skip)
            {
                reason = "another move is already lined up for this player";
            }
            else if (own is null)
            {
                reason = "this device hasn't played it before";
            }
            else if (latest is null || latest.DeviceId == deviceId || latest.At <= own.At)
            {
                reason = "no other device has played it since";
            }
            else if (latest.Completed)
            {
                reason = latest.DeviceName + " finished it";
                if (Math.Abs(positionTicks - own.PositionTicks) <= ContinuingTicks
                    && !(_finishedAway.TryGetValue(key, out var away) && away.FinishedAt == latest.At))
                {
                    _finishedAway[key] = new FinishedAway(latest.DeviceName, own.PositionTicks, latest.At, MovedOn: false);
                }
            }
            else if (Math.Abs(positionTicks - own.PositionTicks) > ContinuingTicks)
            {
                reason = "it isn't continuing from its own last spot (a deliberate start or seek)";
            }
            else if (latest.PositionTicks - positionTicks < ThresholdTicks)
            {
                reason = "the gap to " + latest.DeviceName + " is under 15 seconds";
            }
            else if (pageScript && !isResume)
            {
                reason = "the page script checks for itself when it resumes";
            }
            else if (!canControl)
            {
                // Don't record it: keep the old spot so the next reports can still catch up once the player
                // reconnects. Say so only the first time.
                var first = _waiting.Add(key);
                return new Decision(null, first, "it can't be remote-controlled yet (not connected); will keep trying");
            }
            else
            {
                result = new CatchUp(latest.PositionTicks, latest.DeviceName);
                reason = "moving it to where " + latest.DeviceName + " got to";

                // Record it as already moved, so it's done once. The page script records its own move.
                if (!pageScript)
                {
                    positionTicks = latest.PositionTicks;
                }
            }

            var waited = _waiting.Remove(key);
            var report = new Report(deviceId, deviceName, positionTicks, now, Completed: false);
            _latest[(userId, itemId)] = report;
            _byDevice[key] = report;
            PruneIfDue(now);
            return new Decision(result, isResume || result is not null || waited, reason);
        }
    }

    /// <summary>
    /// Says, without recording anything, whether a device sitting at <paramref name="positionTicks"/> (paused,
    /// or about to resume) is behind another device: the page script asks this when a tab comes back on
    /// screen or resumes, which may be before the player's own report arrives.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The asking device.</param>
    /// <param name="positionTicks">Where the asking device is.</param>
    /// <returns>Where to move it (or null), and why.</returns>
    public (CatchUp? CatchUp, string Reason) Peek(Guid userId, Guid itemId, string deviceId, long positionTicks)
    {
        lock (_lock)
        {
            _latest.TryGetValue((userId, itemId), out var latest);
            _byDevice.TryGetValue((userId, itemId, deviceId), out var own);
            if (own is null)
            {
                return (null, "this device hasn't played it before");
            }

            if (latest is null || latest.DeviceId == deviceId || latest.At <= own.At)
            {
                return (null, "no other device has played it since");
            }

            if (latest.Completed)
            {
                return (null, latest.DeviceName + " finished it");
            }

            if (Math.Abs(positionTicks - own.PositionTicks) > ContinuingTicks)
            {
                return (null, "it isn't at its own last spot (a deliberate start or seek)");
            }

            if (latest.PositionTicks - positionTicks < ThresholdTicks)
            {
                return (null, "the gap to " + latest.DeviceName + " is under 15 seconds");
            }

            return (new CatchUp(latest.PositionTicks, latest.DeviceName), "moving it to where " + latest.DeviceName + " got to");
        }
    }

    /// <summary>
    /// For a report from a device that isn't playing (paused, or stopping): if another device has played the
    /// video since this one last did, the position the report should carry instead, so the server saves the
    /// newer spot rather than the old one this device is still sitting at. 0 if the other device finished it.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The reporting device.</param>
    /// <returns>The position to save instead and the device it's from, or null if the report is current.</returns>
    public (long PositionTicks, string FromDevice)? StaleReplacement(Guid userId, Guid itemId, string deviceId)
    {
        lock (_lock)
        {
            if (!_latest.TryGetValue((userId, itemId), out var latest) || latest.DeviceId == deviceId)
            {
                return null;
            }

            // A device the plugin hasn't seen play this since the server started is a leftover too: anything
            // that starts playing is recorded at its start.
            if (_byDevice.TryGetValue((userId, itemId, deviceId), out var own) && own.At >= latest.At)
            {
                return null;
            }

            return (latest.Completed ? 0 : latest.PositionTicks, latest.DeviceName);
        }
    }

    /// <summary>
    /// Records that a device has been moved to <paramref name="positionTicks"/> by the page script, so its
    /// own reports don't count as an old spot to catch up from again.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The device.</param>
    /// <param name="deviceName">The device's name.</param>
    /// <param name="positionTicks">Where it was moved to.</param>
    /// <param name="now">The current time.</param>
    public void RecordMoved(Guid userId, Guid itemId, string deviceId, string deviceName, long positionTicks, DateTime now)
    {
        lock (_lock)
        {
            var report = new Report(deviceId, deviceName, positionTicks, now, Completed: false);
            _latest[(userId, itemId)] = report;
            _byDevice[(userId, itemId, deviceId)] = report;
            _waiting.Remove((userId, itemId, deviceId));
        }
    }

    /// <summary>
    /// Says whether another device finished a video while this device was partway through it, and this
    /// device is now continuing from its own spot (not starting it over): then it's behind, even if the
    /// next episode has no saved position yet.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The asking device.</param>
    /// <param name="positionTicks">Where the asking device is.</param>
    /// <returns>The name of the device that finished it, or null.</returns>
    public string? FinishedElsewhere(Guid userId, Guid itemId, string deviceId, long positionTicks)
    {
        var key = (userId, itemId, deviceId);
        lock (_lock)
        {
            _finishedAway.TryGetValue(key, out var away);

            // Not yet seen by a resume report (the script usually asks first): the latest report is the finish.
            if (_latest.TryGetValue((userId, itemId), out var latest)
                && latest.Completed
                && latest.DeviceId != deviceId
                && _byDevice.TryGetValue(key, out var own)
                && own.At < latest.At
                && Math.Abs(positionTicks - own.PositionTicks) <= ContinuingTicks)
            {
                return away is { MovedOn: true } && away.FinishedAt == latest.At ? null : latest.DeviceName;
            }

            return away is { MovedOn: false } && Math.Abs(positionTicks - away.OwnTicks) <= ContinuingTicks
                ? away.DeviceName
                : null;
        }
    }

    /// <summary>
    /// Records that a device was moved on from a video another device finished, so that's done once.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The device.</param>
    public void MovedOn(Guid userId, Guid itemId, string deviceId)
    {
        var key = (userId, itemId, deviceId);
        lock (_lock)
        {
            if (_latest.TryGetValue((userId, itemId), out var latest) && latest.Completed && latest.DeviceId != deviceId)
            {
                _finishedAway[key] = new FinishedAway(latest.DeviceName, 0, latest.At, MovedOn: true);
            }
            else if (_finishedAway.TryGetValue(key, out var away))
            {
                _finishedAway[key] = away with { MovedOn = true };
            }
        }
    }

    /// <summary>
    /// Gets the name of the device that last played a video to the end, if the plugin saw it happen.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <returns>The device's name, or null.</returns>
    public string? WhoFinished(Guid userId, Guid itemId)
    {
        lock (_lock)
        {
            // Kept apart from the latest report: the device that's behind reports on the episode too.
            return _finishedBy.TryGetValue((userId, itemId), out var finished) ? finished.DeviceName : null;
        }
    }

    /// <summary>
    /// Records that a device played a video to the end: nothing to catch up to any more.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The device.</param>
    /// <param name="now">The current time.</param>
    public void MarkCompleted(Guid userId, Guid itemId, string deviceId, DateTime now)
    {
        lock (_lock)
        {
            var key = (userId, itemId, deviceId);
            var name = _byDevice.TryGetValue(key, out var own) ? own.DeviceName : deviceId;
            var report = new Report(deviceId, name, 0, now, Completed: true);
            _finishedBy[(userId, itemId)] = (name, now);
            _latest[(userId, itemId)] = report;
            _byDevice[key] = report;
            _waiting.Remove(key);
            _finishedAway.Remove(key);
        }
    }

    private void PruneIfDue(DateTime now)
    {
        if (now - _lastPrune < TimeSpan.FromHours(1))
        {
            return;
        }

        _lastPrune = now;
        foreach (var key in _latest.Where(kv => now - kv.Value.At > _forgetAfter).Select(kv => kv.Key).ToList())
        {
            _latest.Remove(key);
        }

        foreach (var key in _finishedBy.Where(kv => now - kv.Value.At > _forgetAfter).Select(kv => kv.Key).ToList())
        {
            _finishedBy.Remove(key);
        }

        foreach (var key in _finishedAway.Where(kv => now - kv.Value.FinishedAt > _forgetAfter).Select(kv => kv.Key).ToList())
        {
            _finishedAway.Remove(key);
        }

        foreach (var key in _byDevice.Where(kv => now - kv.Value.At > _forgetAfter).Select(kv => kv.Key).ToList())
        {
            _byDevice.Remove(key);
            _resuming.Remove(key);
            _waiting.Remove(key);
        }
    }

    /// <summary>
    /// Where to move a device, and which device got there.
    /// </summary>
    /// <param name="PositionTicks">The position to move to.</param>
    /// <param name="FromDevice">The name of the device that played that far.</param>
    public sealed record CatchUp(long PositionTicks, string FromDevice);

    /// <summary>
    /// The outcome of a report.
    /// </summary>
    /// <param name="CatchUp">Where to move the device, or null.</param>
    /// <param name="Notable">Whether it's worth logging: the device started or resumed, was moved, or is
    /// waiting to be.</param>
    /// <param name="Reason">Why it was or wasn't moved.</param>
    public sealed record Decision(CatchUp? CatchUp, bool Notable, string Reason)
    {
        /// <summary>
        /// Gets the outcome of a report with nothing to say.
        /// </summary>
        public static Decision Quiet { get; } = new(null, false, string.Empty);
    }

    private sealed record Report(string DeviceId, string DeviceName, long PositionTicks, DateTime At, bool Completed);

    private sealed record FinishedAway(string DeviceName, long OwnTicks, DateTime FinishedAt, bool MovedOn);
}
