using Jellyfin.Plugin.Shared;
using MediaBrowser.Controller.Configuration;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Adds the catch-up script to the web client's index.html as it's sent, loading it from
/// <see cref="Api.TidyContinueWatchingController"/>. The work is in <see cref="WebClientInjectorBase"/> (Shared folder), which
/// chains with Player Gestures's injector in any order.
/// </summary>
public class WebClientInjector : WebClientInjectorBase
{
    /// <summary>
    /// Initializes a new instance of the <see cref="WebClientInjector"/> class.
    /// </summary>
    /// <param name="serverConfig">The server configuration, for the base URL.</param>
    /// <param name="appConfig">The startup configuration, for whether the server hosts the web client.</param>
    /// <param name="logger">The logger.</param>
    public WebClientInjector(IServerConfigurationManager serverConfig, IConfiguration appConfig, ILogger<WebClientInjector> logger)
        : base(serverConfig, appConfig, logger)
    {
    }

    /// <inheritdoc />
    protected override string ScriptPath => "../TidyContinueWatching/client.js";

    /// <inheritdoc />
    protected override string PluginName => "Tidy Continue Watching";

    /// <inheritdoc />
    protected override string WithoutScript => "the web client gets the server-side catch-ups only";

    /// <inheritdoc />
    protected override bool Enabled => Plugin.Instance is not null;

    /// <inheritdoc />
    protected override string Version => Plugin.Instance?.Version.ToString() ?? "0";
}
