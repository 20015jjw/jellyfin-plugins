using System;
using System.Collections.Concurrent;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Which devices run the plugin's page script (the web client), and catch-ups waiting for them to collect.
/// </summary>
/// <remarks>
/// A device with the script asks the plugin itself when a video starts, resumes or comes back on screen, and
/// moves its own player. The server then doesn't push seeks, messages or queue changes to it, which needed a
/// working websocket and arrived only once the player had reconnected.
/// </remarks>
public sealed class ClientRegistry
{
    /// <summary>
    /// How long a device counts as running the script after it last said so. The script says hello when it
    /// loads, when its tab comes back on screen, and every 30 minutes while visible.
    /// </summary>
    private static readonly TimeSpan _presence = TimeSpan.FromHours(6);

    // Only for the race between a resume report and the script's own question about it, which arrive within
    // a second or two of each other.
    private static readonly TimeSpan _pendingFor = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan _actedFor = TimeSpan.FromSeconds(30);

    private readonly ConcurrentDictionary<string, DateTime> _seen = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<(Guid User, Guid Item, string Device), (PositionTracker.CatchUp CatchUp, long FromTicks, DateTime At)> _pending = new();
    private readonly ConcurrentDictionary<(Guid User, Guid Item, string Device), DateTime> _acted = new();

    /// <summary>
    /// Records that a device runs the script.
    /// </summary>
    /// <param name="deviceId">The device.</param>
    /// <param name="now">The current time.</param>
    public void Hello(string deviceId, DateTime now)
    {
        if (!string.IsNullOrEmpty(deviceId))
        {
            _seen[deviceId] = now;
        }
    }

    /// <summary>
    /// Gets whether a device runs the script.
    /// </summary>
    /// <param name="deviceId">The device.</param>
    /// <param name="now">The current time.</param>
    /// <returns>Whether it said so recently.</returns>
    public bool IsPresent(string deviceId, DateTime now) =>
        !string.IsNullOrEmpty(deviceId) && _seen.TryGetValue(deviceId, out var at) && now - at < _presence;

    /// <summary>
    /// Keeps a catch-up the server worked out from a device's own report, for the device's script to collect,
    /// unless the script has just moved that player itself.
    /// </summary>
    /// <param name="key">User, video and device.</param>
    /// <param name="catchUp">Where to move it.</param>
    /// <param name="fromTicks">Where the device was when this was worked out.</param>
    /// <param name="now">The current time.</param>
    /// <returns>Whether it was kept.</returns>
    public bool Offer((Guid User, Guid Item, string Device) key, PositionTracker.CatchUp catchUp, long fromTicks, DateTime now)
    {
        if (_acted.TryGetValue(key, out var acted) && now - acted < _actedFor)
        {
            return false;
        }

        _pending[key] = (catchUp, fromTicks, now);
        return true;
    }

    /// <summary>
    /// Takes the catch-up waiting for a device, if there is a recent one that still fits where the device is
    /// now: it hasn't moved away on its own (a seek) since, and the target is still well ahead.
    /// </summary>
    /// <param name="key">User, video and device.</param>
    /// <param name="positionTicks">Where the device is now.</param>
    /// <param name="now">The current time.</param>
    /// <returns>The catch-up, or null.</returns>
    public PositionTracker.CatchUp? Take((Guid User, Guid Item, string Device) key, long positionTicks, DateTime now) =>
        _pending.TryRemove(key, out var pending)
        && now - pending.At < _pendingFor
        && Math.Abs(positionTicks - pending.FromTicks) <= PositionTracker.ContinuingTicks
        && pending.CatchUp.PositionTicks - positionTicks >= PositionTracker.ThresholdTicks
            ? pending.CatchUp
            : null;

    /// <summary>
    /// Records that a device's script has just moved its player in a video, so the server doesn't line up the
    /// same move again from the report that follows.
    /// </summary>
    /// <param name="key">User, video and device.</param>
    /// <param name="now">The current time.</param>
    public void Acted((Guid User, Guid Item, string Device) key, DateTime now)
    {
        _acted[key] = now;
        _pending.TryRemove(key, out _);
    }
}
