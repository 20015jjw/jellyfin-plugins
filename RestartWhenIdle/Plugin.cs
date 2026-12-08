using System;
using System.Collections.Generic;
using Jellyfin.Plugin.RestartWhenIdle.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.RestartWhenIdle;

/// <summary>
/// Plugin entry point. The work happens in <see cref="RestartWatcher"/>.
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
    public override string Name => "Restart When Idle";

    /// <inheritdoc />
    public override string Description =>
        "Restarts the server when a restart is waiting (such as installed plugin updates) and nothing is being watched.";

    /// <inheritdoc />
    public override Guid Id => Guid.Parse("3557d6e6-7b87-4995-b02d-bb10607d4e8d");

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
