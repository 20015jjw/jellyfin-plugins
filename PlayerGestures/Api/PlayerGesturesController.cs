using System;
using System.Text.Json;
using Jellyfin.Plugin.Shared;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.PlayerGestures.Api;

/// <summary>
/// Serves the gesture script that <see cref="WebClientInjector"/> adds to the web client.
/// </summary>
[ApiController]
[Route("PlayerGestures")]
public class PlayerGesturesController : ControllerBase
{
    private static readonly Lazy<string> Script = new(() => PageScript.ReadResource("Jellyfin.Plugin.PlayerGestures.Web.gestures.js"));

    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    /// <summary>
    /// Gets the gesture script, with the current settings built in.
    /// </summary>
    /// <returns>The script.</returns>
    [HttpGet("client.js")]
    [AllowAnonymous] // The login page loads it too; it holds nothing but the settings below.
    [ProducesResponseType(StatusCodes.Status200OK)]
    public IActionResult GetClientScript()
    {
        var plugin = Plugin.Instance;
        var c = plugin?.Configuration ?? new Configuration.PluginConfiguration();
        var settings = new
        {
            version = plugin?.Version.ToString() ?? "0",
            enabled = c.Enabled,
            skipSeconds = Math.Clamp(c.SkipSeconds, 0, 600),
            doubleTapMiddlePlayPause = c.DoubleTapMiddlePlayPause,
            swipeToScrub = c.SwipeToScrub,
            scrubSecondsPerScreen = Math.Clamp(c.ScrubSecondsPerScreen, 10, 3600),
            holdToSpeedUp = c.HoldToSpeedUp,
            holdSpeed = Math.Clamp(c.HoldSpeed, 0.25, 4.0),
            pinchForFullscreen = c.PinchForFullscreen,
            mouseGestures = c.MouseGestures,
            autoplayToggle = c.AutoplayToggle,
        };

        // Settings changes must reach browsers on their next load, so they check back every time.
        return PageScript.Serve(this, PageScript.Build(Script.Value, "PLAYER_GESTURES_CONFIG", settings, JsonOptions), "pg");
    }
}
