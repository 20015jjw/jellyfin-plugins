using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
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
    private static readonly Lazy<string> Script = new(() =>
    {
        var assembly = typeof(PlayerGesturesController).Assembly;
        using var stream = assembly.GetManifestResourceStream("Jellyfin.Plugin.PlayerGestures.Web.gestures.js")
            ?? throw new InvalidOperationException("gestures.js is missing from the plugin");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    });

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

        // Wrapped in a block so the settings constant doesn't leak into the page's global scope.
        var body = "{\nconst PLAYER_GESTURES_CONFIG = " + JsonSerializer.Serialize(settings, JsonOptions) + ";\n" + Script.Value + "\n}\n";
        var bytes = Encoding.UTF8.GetBytes(body);
        var etag = "\"pg-" + Convert.ToHexString(SHA256.HashData(bytes), 0, 8).ToLowerInvariant() + "\"";

        // Settings changes must reach browsers on their next load, so they check back every time.
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.ETag = etag;
        if (Request.Headers.IfNoneMatch.ToString().Contains(etag, StringComparison.Ordinal))
        {
            return StatusCode(StatusCodes.Status304NotModified);
        }

        return File(bytes, "application/javascript; charset=utf-8");
    }
}
