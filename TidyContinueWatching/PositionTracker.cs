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
    /// is a deliberate choice ("play from beginning", a seek) and is left alone.
    /// </summary>
    public static readonly long ContinuingTicks = TimeSpan.FromSeconds(60).Ticks;

    private static readonly TimeSpan _forgetAfter = TimeSpan.FromDays(30);

    private readonly object _lock = new();
    private readonly Dictionary<(Guid User, Guid Item), Report> _latest = new();
    private readonly Dictionary<(Guid User, Guid Item, string Device), Report> _byDevice = new();
    private DateTime _lastPrune = DateTime.MinValue;

    /// <summary>
    /// Records a progress report and says whether the reporting device should be moved forward.
    /// </summary>
    /// <param name="userId">The user.</param>
    /// <param name="itemId">The video (its primary version).</param>
    /// <param name="deviceId">The reporting device.</param>
    /// <param name="deviceName">The reporting device's name, for the toast on other devices.</param>
    /// <param name="positionTicks">The reported position.</param>
    /// <param name="isPaused">Whether the player is paused. Paused reports are ignored.</param>
    /// <param name="canCatchUp">Whether a catch-up may be returned (the device takes remote control, and
    /// nothing else is about to move it).</param>
    /// <param name="now">The current time.</param>
    /// <returns>Where to move the device, or null.</returns>
    public CatchUp? Observe(
        Guid userId,
        Guid itemId,
        string deviceId,
        string deviceName,
        long positionTicks,
        bool isPaused,
        bool canCatchUp,
        DateTime now)
    {
        if (isPaused)
        {
            return null;
        }

        lock (_lock)
        {
            _latest.TryGetValue((userId, itemId), out var latest);
            _byDevice.TryGetValue((userId, itemId, deviceId), out var own);

            CatchUp? result = null;
            if (canCatchUp
                && latest is { Completed: false }
                && own is not null
                && latest.DeviceId != deviceId
                && latest.At > own.At
                && Math.Abs(positionTicks - own.PositionTicks) <= ContinuingTicks
                && latest.PositionTicks - positionTicks >= ThresholdTicks)
            {
                result = new CatchUp(latest.PositionTicks, latest.DeviceName);

                // Record it as already moved, so it's offered once.
                positionTicks = latest.PositionTicks;
            }

            var report = new Report(deviceId, deviceName, positionTicks, now, Completed: false);
            _latest[(userId, itemId)] = report;
            _byDevice[(userId, itemId, deviceId)] = report;
            PruneIfDue(now);
            return result;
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
            var name = _byDevice.TryGetValue((userId, itemId, deviceId), out var own) ? own.DeviceName : deviceId;
            var report = new Report(deviceId, name, 0, now, Completed: true);
            _latest[(userId, itemId)] = report;
            _byDevice[(userId, itemId, deviceId)] = report;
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

        foreach (var key in _byDevice.Where(kv => now - kv.Value.At > _forgetAfter).Select(kv => kv.Key).ToList())
        {
            _byDevice.Remove(key);
        }
    }

    /// <summary>
    /// Where to move a device, and which device got there.
    /// </summary>
    /// <param name="PositionTicks">The position to move to.</param>
    /// <param name="FromDevice">The name of the device that played that far.</param>
    public sealed record CatchUp(long PositionTicks, string FromDevice);

    private sealed record Report(string DeviceId, string DeviceName, long PositionTicks, DateTime At, bool Completed);
}
