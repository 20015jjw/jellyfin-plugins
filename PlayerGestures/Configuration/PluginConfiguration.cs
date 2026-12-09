using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.PlayerGestures.Configuration;

/// <summary>
/// Plugin settings, edited on the plugin's settings page. They apply to every user and take effect when
/// a browser next loads the web client.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>
    /// Gets or sets a value indicating whether the gestures are on at all.
    /// </summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// Gets or sets how many seconds a double-tap on the left or right side skips. Each further tap on
    /// the same side adds the same amount again.
    /// </summary>
    public int SkipSeconds { get; set; } = 10;

    /// <summary>
    /// Gets or sets a value indicating whether a double-tap in the middle plays or pauses.
    /// </summary>
    public bool DoubleTapMiddlePlayPause { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether swiping sideways scrubs through the video.
    /// </summary>
    public bool SwipeToScrub { get; set; } = true;

    /// <summary>
    /// Gets or sets how many seconds a swipe across the whole width of the screen moves.
    /// </summary>
    public int ScrubSecondsPerScreen { get; set; } = 120;

    /// <summary>
    /// Gets or sets a value indicating whether holding a finger down plays faster until it's lifted.
    /// </summary>
    public bool HoldToSpeedUp { get; set; } = true;

    /// <summary>
    /// Gets or sets the playback speed while holding.
    /// </summary>
    public double HoldSpeed { get; set; } = 2.0;

    /// <summary>
    /// Gets or sets a value indicating whether the mouse and trackpad get gestures too: drag sideways or
    /// swipe two fingers sideways on a trackpad to scrub, hold the button down to play faster. They follow
    /// the scrub and hold settings. A plain click and double-click work as before.
    /// </summary>
    public bool MouseGestures { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether spreading two fingers apart enters fullscreen and pinching
    /// them together leaves it.
    /// </summary>
    public bool PinchForFullscreen { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether the player's settings menu gets an "Autoplay next episode"
    /// row, a switch for the user's "Play next episode automatically" setting.
    /// </summary>
    public bool AutoplayToggle { get; set; } = true;
}
