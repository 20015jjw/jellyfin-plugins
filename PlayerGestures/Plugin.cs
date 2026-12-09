using System;
using System.Collections.Generic;
using Jellyfin.Plugin.PlayerGestures.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.PlayerGestures;

/// <summary>
/// Plugin entry point. <see cref="WebClientInjector"/> adds the gesture script to the web client and
/// <see cref="Api.PlayerGesturesController"/> serves it.
/// </summary>
/// <remarks>
/// Derives from the generic base class because only its constructor fills in Version and
/// AssemblyFilePath; the server dereferences Version while loading the plugin.
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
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
    public override string Name => "Player Gestures";

    /// <inheritdoc />
    public override string Description =>
        "Adds touch gestures to the web client's video player: double-tap to skip, swipe to scrub, hold to speed up.";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("555e894c-84e8-4da4-a8a6-e306781dd0f9");

    /// <inheritdoc />
    public IEnumerable<PluginPageInfo> GetPages()
    {
        return
        [
            new PluginPageInfo
            {
                Name = Name,
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html"
            }
        ];
    }
}
