using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.PlayerGestures;

/// <summary>
/// Registers the plugin's services with the server.
/// </summary>
public class ServiceRegistrator : IPluginServiceRegistrator
{
    /// <inheritdoc />
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // Plugins register into the same service collection as the web host, and the host runs every
        // IStartupFilter when it builds its request pipeline. This one puts a step in front of the
        // server's own pipeline that adds the gesture script to the web client's index.html.
        serviceCollection.AddTransient<IStartupFilter, WebClientInjector>();
    }
}
