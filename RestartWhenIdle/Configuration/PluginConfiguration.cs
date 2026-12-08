using System;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.RestartWhenIdle.Configuration;

/// <summary>
/// Plugin settings, edited on the plugin's settings page.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>
    /// Gets or sets a value indicating whether the server is restarted automatically at all.
    /// </summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether restarts only happen between <see cref="WindowStart"/>
    /// and <see cref="WindowEnd"/>. When off, any idle moment will do.
    /// </summary>
    public bool OnlyInWindow { get; set; } = true;

    /// <summary>
    /// Gets or sets the start of the restart window, server time, as HH:mm.
    /// </summary>
    public string WindowStart { get; set; } = "02:00";

    /// <summary>
    /// Gets or sets the end of the restart window, server time, as HH:mm. Earlier than the start means
    /// the window runs past midnight.
    /// </summary>
    public string WindowEnd { get; set; } = "06:00";

    /// <summary>
    /// Gets or sets how many minutes nothing may have been playing before restarting.
    /// </summary>
    public int IdleMinutes { get; set; } = 30;

    /// <summary>
    /// Gets or sets when this plugin last restarted the server (UTC), to avoid restarting over and over.
    /// </summary>
    public DateTime LastAutoRestartUtc { get; set; } = DateTime.MinValue;
}
