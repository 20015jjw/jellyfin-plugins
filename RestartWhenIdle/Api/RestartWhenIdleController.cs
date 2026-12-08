using System;
using System.Collections.Generic;
using System.Net.Mime;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.RestartWhenIdle.Api;

/// <summary>
/// Status for the plugin's settings page.
/// </summary>
[ApiController]
[Route("RestartWhenIdle")]
[Authorize(Policy = Policies.RequiresElevation)]
[Produces(MediaTypeNames.Application.Json)]
public class RestartWhenIdleController : ControllerBase
{
    private readonly RestartWatcher _watcher;

    /// <summary>
    /// Initializes a new instance of the <see cref="RestartWhenIdleController"/> class.
    /// </summary>
    /// <param name="watcher">The restart watcher.</param>
    public RestartWhenIdleController(RestartWatcher watcher)
    {
        _watcher = watcher;
    }

    /// <summary>
    /// Gets what the plugin would do right now and why.
    /// </summary>
    /// <returns>The status.</returns>
    [HttpGet("Status")]
    [ProducesResponseType(StatusCodes.Status200OK)]
    public ActionResult<RestartStatus> GetStatus()
    {
        var (state, _, reason) = _watcher.GetStatus();
        return new RestartStatus(
            state.NowLocal.ToString("HH:mm", System.Globalization.CultureInfo.InvariantCulture),
            TimeZoneInfo.Local.Id,
            state.RestartPending,
            reason,
            state.LastAutoRestartUtc == DateTime.MinValue ? null : state.LastAutoRestartUtc,
            state.RunningTasks);
    }
}

/// <summary>
/// The plugin's status.
/// </summary>
/// <param name="ServerTime">The server's local time, HH:mm.</param>
/// <param name="TimeZone">The server's time zone.</param>
/// <param name="RestartPending">Whether a restart is waiting.</param>
/// <param name="Reason">What the plugin is doing or waiting for.</param>
/// <param name="LastAutoRestartUtc">When the plugin last restarted the server, if ever.</param>
/// <param name="RunningTasks">Scheduled tasks running now.</param>
public record RestartStatus(
    string ServerTime,
    string TimeZone,
    bool RestartPending,
    string Reason,
    DateTime? LastAutoRestartUtc,
    IReadOnlyList<string> RunningTasks);
