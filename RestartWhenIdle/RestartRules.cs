using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Jellyfin.Plugin.RestartWhenIdle;

/// <summary>
/// Decides whether now is a good moment to restart. Pure, so it can be tested without a server.
/// </summary>
public static class RestartRules
{
    /// <summary>
    /// The shortest time between two automatic restarts, so a restart that keeps being asked for (say, a
    /// plugin that fails to install) can't restart the server over and over.
    /// </summary>
    public static readonly TimeSpan MinTimeBetweenRestarts = TimeSpan.FromHours(1);

    /// <summary>
    /// Decides whether to restart now.
    /// </summary>
    /// <param name="state">What's going on.</param>
    /// <returns>Whether to restart, and a sentence saying why or what it's waiting for.</returns>
    public static (bool Restart, string Reason) Evaluate(State state)
    {
        if (!state.Enabled)
        {
            return (false, "Automatic restarts are turned off.");
        }

        if (!state.RestartPending)
        {
            return (false, "Nothing is waiting for a restart.");
        }

        if (state.PlayingNow.Count > 0)
        {
            return (false, "A restart is waiting, but something is playing: " + string.Join(", ", state.PlayingNow) + ".");
        }

        var idle = state.NowUtc - state.LastPlaybackUtc;
        var needed = TimeSpan.FromMinutes(Math.Max(0, state.IdleMinutes));
        if (idle < needed)
        {
            var left = needed - idle;
            return (false, string.Format(
                CultureInfo.InvariantCulture,
                "A restart is waiting. Something played {0} ago; waiting until nothing has played for {1} min (about {2} more).",
                Describe(idle),
                state.IdleMinutes,
                Describe(left)));
        }

        if (state.RunningTasks.Count > 0)
        {
            return (false, "A restart is waiting, but a scheduled task is running: " + string.Join(", ", state.RunningTasks) + ".");
        }

        if (state.OnlyInWindow)
        {
            if (!TryParseTime(state.WindowStart, out var start) || !TryParseTime(state.WindowEnd, out var end))
            {
                return (false, "A restart is waiting, but the restart window isn't a valid time range (use HH:mm).");
            }

            if (!InWindow(state.NowLocal.TimeOfDay, start, end))
            {
                return (false, string.Format(
                    CultureInfo.InvariantCulture,
                    "A restart is waiting until the restart window, {0}–{1} server time.",
                    state.WindowStart,
                    state.WindowEnd));
            }
        }

        if (state.NowUtc - state.LastAutoRestartUtc < MinTimeBetweenRestarts)
        {
            return (false, "A restart is waiting, but this plugin restarted the server less than an hour ago.");
        }

        return (true, string.Format(
            CultureInfo.InvariantCulture,
            "Restarting: a restart was waiting and nothing has played for {0}.",
            Describe(idle)));
    }

    /// <summary>
    /// Whether a time of day falls in a window. A window whose end is earlier than its start runs past
    /// midnight; one whose start and end are equal covers the whole day.
    /// </summary>
    /// <param name="time">The time of day.</param>
    /// <param name="start">The window's start.</param>
    /// <param name="end">The window's end (not included).</param>
    /// <returns>Whether the time is in the window.</returns>
    public static bool InWindow(TimeSpan time, TimeSpan start, TimeSpan end)
    {
        if (start == end)
        {
            return true;
        }

        return start < end
            ? time >= start && time < end
            : time >= start || time < end;
    }

    /// <summary>
    /// Parses HH:mm (or H:mm).
    /// </summary>
    /// <param name="text">The text.</param>
    /// <param name="time">The time of day.</param>
    /// <returns>Whether it parsed.</returns>
    public static bool TryParseTime(string? text, out TimeSpan time)
    {
        return TimeSpan.TryParseExact(text?.Trim(), [@"hh\:mm", @"h\:mm"], CultureInfo.InvariantCulture, out time)
            && time >= TimeSpan.Zero
            && time < TimeSpan.FromDays(1);
    }

    private static string Describe(TimeSpan span)
    {
        if (span.TotalMinutes < 1)
        {
            return "less than a minute";
        }

        if (span.TotalHours < 1)
        {
            return string.Format(CultureInfo.InvariantCulture, "{0} min", (int)span.TotalMinutes);
        }

        return string.Format(CultureInfo.InvariantCulture, "{0} h {1} min", (int)span.TotalHours, span.Minutes);
    }

    /// <summary>
    /// What's going on, as far as restarting is concerned.
    /// </summary>
    /// <param name="Enabled">Whether automatic restarts are on.</param>
    /// <param name="RestartPending">Whether the server is waiting for a restart (installed plugin updates, for one).</param>
    /// <param name="PlayingNow">What's playing right now (not paused), one entry per player.</param>
    /// <param name="LastPlaybackUtc">When something last played (not paused).</param>
    /// <param name="RunningTasks">The names of the scheduled tasks running now.</param>
    /// <param name="IdleMinutes">How long nothing may have played before restarting.</param>
    /// <param name="OnlyInWindow">Whether to restart only inside the window.</param>
    /// <param name="WindowStart">The window's start, HH:mm, server time.</param>
    /// <param name="WindowEnd">The window's end, HH:mm, server time.</param>
    /// <param name="LastAutoRestartUtc">When this plugin last restarted the server.</param>
    /// <param name="NowUtc">Now, UTC.</param>
    /// <param name="NowLocal">Now, server time.</param>
    public sealed record State(
        bool Enabled,
        bool RestartPending,
        IReadOnlyList<string> PlayingNow,
        DateTime LastPlaybackUtc,
        IReadOnlyList<string> RunningTasks,
        int IdleMinutes,
        bool OnlyInWindow,
        string WindowStart,
        string WindowEnd,
        DateTime LastAutoRestartUtc,
        DateTime NowUtc,
        DateTime NowLocal);
}
