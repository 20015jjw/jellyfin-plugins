using System;
using Jellyfin.Plugin.TidyContinueWatching.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Plugin entry point. The work happens in <see cref="ResumeItemsFilter"/>, <see cref="StaleEpisodeNudge"/>
/// and the page script (<see cref="WebClientInjector"/>, <see cref="Api.TidyContinueWatchingController"/>).
/// </summary>
/// <remarks>
/// Derives from the generic base class because only its constructor fills in Version and
/// AssemblyFilePath; the server dereferences Version while loading the plugin.
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>
{
    /// <summary>
    /// Initializes a new instance of the <see cref="Plugin"/> class.
    /// </summary>
    /// <param name="applicationPaths">The application paths.</param>
    /// <param name="xmlSerializer">The XML serializer.</param>
    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    /// <summary>
    /// Gets the current plugin instance.
    /// </summary>
    public static Plugin? Instance { get; private set; }

    /// <inheritdoc />
    public override string Name => "Tidy Continue Watching";

    /// <inheritdoc />
    public override string Description =>
        "Shows one Continue Watching entry per show (its Next Up episode), hides movies already marked played, and helps a device left behind on another device catch up.";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("9f55c839-0faf-436e-b4f2-b81e13fccc85");
}
