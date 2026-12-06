using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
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

        // Offers the way forward when a device resumes an episode already finished elsewhere.
        serviceCollection.AddHostedService<StaleEpisodeNudge>();
    }
}
