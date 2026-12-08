using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.RestartWhenIdle;

/// <summary>
/// Registers the plugin's services with the server.
/// </summary>
public class ServiceRegistrator : IPluginServiceRegistrator
{
    /// <inheritdoc />
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // One instance: the background watcher, which the settings page's controller also asks for status.
        serviceCollection.AddSingleton<RestartWatcher>();
        serviceCollection.AddHostedService(provider => provider.GetRequiredService<RestartWatcher>());
    }
}
