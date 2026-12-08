using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.RestartWhenIdle;

/// <summary>
/// Checks once a minute whether the server is waiting for a restart and nobody is watching, and if so
/// restarts it, the same way the Dashboard's Restart button does.
/// </summary>
public sealed class RestartWatcher : IHostedService, IDisposable
{
    private static readonly TimeSpan _checkEvery = TimeSpan.FromMinutes(1);

    private readonly IServerApplicationHost _appHost;
    private readonly ISystemManager _systemManager;
    private readonly ISessionManager _sessionManager;
    private readonly ITaskManager _taskManager;
    private readonly ILogger<RestartWatcher> _logger;

    // When something last played, unpaused. Starts at startup, so a fresh start counts as activity.
    private long _lastPlaybackTicks = DateTime.UtcNow.Ticks;
    private string _lastLoggedReason = string.Empty;
    private Timer? _timer;
    private int _restarting;

    /// <summary>
    /// Initializes a new instance of the <see cref="RestartWatcher"/> class.
    /// </summary>
    /// <param name="appHost">The application host, which knows whether a restart is waiting.</param>
    /// <param name="systemManager">The system manager, which restarts the server.</param>
    /// <param name="sessionManager">The session manager, to see what's playing.</param>
    /// <param name="taskManager">The task manager, to see which scheduled tasks are running.</param>
    /// <param name="logger">The logger.</param>
    public RestartWatcher(
        IServerApplicationHost appHost,
        ISystemManager systemManager,
        ISessionManager sessionManager,
        ITaskManager taskManager,
        ILogger<RestartWatcher> logger)
    {
        _appHost = appHost;
        _systemManager = systemManager;
        _sessionManager = sessionManager;
        _taskManager = taskManager;
        _logger = logger;
    }

    /// <inheritdoc />
    public Task StartAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart += OnPlayback;
        _sessionManager.PlaybackProgress += OnPlayback;
        _timer = new Timer(_ => Check(), null, _checkEvery, _checkEvery);
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart -= OnPlayback;
        _sessionManager.PlaybackProgress -= OnPlayback;
        _timer?.Change(Timeout.Infinite, Timeout.Infinite);
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public void Dispose() => _timer?.Dispose();

    /// <summary>
    /// Gets what the watcher would decide right now, for the settings page.
    /// </summary>
    /// <returns>The current state and decision.</returns>
    public (RestartRules.State State, bool Restart, string Reason) GetStatus()
    {
        var state = CurrentState();
        var (restart, reason) = RestartRules.Evaluate(state);
        return (state, restart, reason);
    }

    private void OnPlayback(object? sender, PlaybackProgressEventArgs e)
    {
        if (!e.IsPaused)
        {
            Interlocked.Exchange(ref _lastPlaybackTicks, DateTime.UtcNow.Ticks);
        }
    }

    private RestartRules.State CurrentState()
    {
        var config = Plugin.Instance?.Configuration ?? new Configuration.PluginConfiguration();
        var nowUtc = DateTime.UtcNow;

        // Paused players don't count: a tab left paused would otherwise hold off restarts forever.
        var playing = _sessionManager.Sessions
            .Where(s => s.NowPlayingItem is not null && s.PlayState is { IsPaused: false })
            .Select(s => $"{s.NowPlayingItem.Name} on {s.DeviceName}")
            .ToList();
        if (playing.Count > 0)
        {
            Interlocked.Exchange(ref _lastPlaybackTicks, nowUtc.Ticks);
        }

        var running = _taskManager.ScheduledTasks
            .Where(t => t.State == TaskState.Running)
            .Select(t => t.Name)
            .ToList();

        return new RestartRules.State(
            config.Enabled,
            _appHost.HasPendingRestart,
            playing,
            new DateTime(Interlocked.Read(ref _lastPlaybackTicks), DateTimeKind.Utc),
            running,
            config.IdleMinutes,
            config.OnlyInWindow,
            config.WindowStart,
            config.WindowEnd,
            config.LastAutoRestartUtc,
            nowUtc,
            DateTime.Now);
    }

    private void Check()
    {
        try
        {
            var (state, restart, reason) = GetStatus();

            // Log when the situation changes, not every minute.
            if (state.RestartPending && reason != _lastLoggedReason && !reason.StartsWith("A restart is waiting. Something played", StringComparison.Ordinal))
            {
                _logger.LogInformation("Restart When Idle: {Reason}", reason);
            }

            _lastLoggedReason = reason;

            if (!restart || Interlocked.Exchange(ref _restarting, 1) == 1)
            {
                return;
            }

            if (Plugin.Instance is { } plugin)
            {
                plugin.Configuration.LastAutoRestartUtc = state.NowUtc;
                plugin.SaveConfiguration();
            }

            _logger.LogWarning("Restart When Idle: {Reason}", reason);
            _systemManager.Restart();
        }
        catch (Exception ex)
        {
            Interlocked.Exchange(ref _restarting, 0);
            _logger.LogError(ex, "Restart When Idle: could not check or restart");
        }
    }
}
