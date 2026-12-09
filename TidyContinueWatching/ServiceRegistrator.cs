using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Registers the plugin's services with the server.
/// </summary>
public class ServiceRegistrator : IPluginServiceRegistrator
{
    /// <inheritdoc />
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // Plugins register into the same service collection as the web host, so this adds a
        // global MVC filter. It ignores every action except the resume-items endpoints.
        serviceCollection.Configure<MvcOptions>(options => options.Filters.Add<ResumeItemsFilter>());

        // Keeps a paused, left-behind player from saving its old position over the newer one.
        serviceCollection.Configure<MvcOptions>(options => options.Filters.Add<StalePositionFilter>());

        // Catches up a device left behind on another device. The page script (web client) asks the
        // controller itself; other players are moved by the nudge from the server.
        serviceCollection.AddSingleton<PositionTracker>();
        serviceCollection.AddSingleton<ClientRegistry>();
        serviceCollection.AddSingleton<StaleEpisodeNudge>();
        serviceCollection.AddHostedService(provider => provider.GetRequiredService<StaleEpisodeNudge>());

        // Adds the page script to the web client's index.html as it's sent.
        serviceCollection.AddTransient<IStartupFilter, WebClientInjector>();
    }
}
