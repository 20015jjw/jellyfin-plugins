using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Extensions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.Shared;

/// <summary>
/// Puts a step in front of the server's request pipeline that adds one script tag to the web client's
/// index.html as it's sent. Each plugin that injects a page script derives its own injector from this.
/// </summary>
/// <remarks>
/// <para>Shared source: this file lives in the repository's Shared folder and is compiled into each plugin
/// that links it, so every plugin still ships and loads on its own.</para>
/// <para>The file on disk is never changed: removing or disabling the plugin removes the tag with it.</para>
/// <para>The step lets the server produce index.html as usual and edits the result, so every plugin doing
/// the same thing chains with the others in any order. It asks for the page uncompressed and
/// unconditionally, then answers the browser's own If-None-Match against the edited page. Anything
/// unexpected, and every other request, goes through untouched.</para>
/// </remarks>
public abstract class WebClientInjectorBase : IStartupFilter
{
    private readonly IServerConfigurationManager _serverConfig;
    private readonly IConfiguration _appConfig;
    private readonly ILogger _logger;
    private int _loggedInjected;
    private int _loggedNoBody;

    /// <summary>
    /// Initializes a new instance of the <see cref="WebClientInjectorBase"/> class.
    /// </summary>
    /// <param name="serverConfig">The server configuration, for the base URL.</param>
    /// <param name="appConfig">The startup configuration, for whether the server hosts the web client.</param>
    /// <param name="logger">The plugin's logger.</param>
    protected WebClientInjectorBase(IServerConfigurationManager serverConfig, IConfiguration appConfig, ILogger logger)
    {
        _serverConfig = serverConfig;
        _appConfig = appConfig;
        _logger = logger;
    }

    /// <summary>
    /// Gets the tag's src, relative to /web/index.html so it also works under a base URL, such as
    /// <c>../MyPlugin/client.js</c>. Also how a page that already has the tag is recognised.
    /// </summary>
    protected abstract string ScriptPath { get; }

    /// <summary>Gets the plugin's name, for the log.</summary>
    protected abstract string PluginName { get; }

    /// <summary>Gets what the plugin loses when the tag can't be added, for the log.</summary>
    protected abstract string WithoutScript { get; }

    /// <summary>Gets a value indicating whether the tag should be added right now.</summary>
    protected abstract bool Enabled { get; }

    /// <summary>Gets the plugin's version, added to the tag so browsers load a new script after an update.</summary>
    protected abstract string Version { get; }

    /// <inheritdoc />
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(InjectAsync);
            next(app);
        };
    }

    private async Task InjectAsync(HttpContext context, RequestDelegate next)
    {
        bool isIndex;
        try
        {
            isIndex = Enabled && IsIndexRequest(context.Request);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "{Plugin}: could not check a request; leaving it alone", PluginName);
            isIndex = false;
        }

        if (!isIndex)
        {
            await next(context).ConfigureAwait(false);
            return;
        }

        var request = context.Request;
        var ifNoneMatch = request.Headers.IfNoneMatch.ToString();
        request.Headers.Remove("If-None-Match");
        request.Headers.Remove("If-Modified-Since");
        request.Headers.Remove("Accept-Encoding");

        var response = context.Response;
        var realBody = response.Body;
        using var buffer = new MemoryStream();
        response.Body = buffer;
        try
        {
            await next(context).ConfigureAwait(false);
        }
        finally
        {
            response.Body = realBody;
        }

        byte[] output;
        try
        {
            output = Edit(response, buffer.ToArray());
        }
        catch (Exception ex)
        {
            // Never let this step break the web client: send what the server produced.
            _logger.LogError(ex, "{Plugin}: could not add the page script to index.html; sending it unchanged", PluginName);
            output = buffer.ToArray();
        }

        if (response.StatusCode == StatusCodes.Status200OK
            && response.Headers.ETag.ToString() is { Length: > 0 } etag
            && ifNoneMatch.Contains(etag, StringComparison.Ordinal))
        {
            response.StatusCode = StatusCodes.Status304NotModified;
            response.ContentLength = null;
            return;
        }

        response.ContentLength = output.Length;
        await realBody.WriteAsync(output, context.RequestAborted).ConfigureAwait(false);
    }

    /// <summary>Adds the tag to a successful, uncompressed HTML page, and gives it an ETag of its own.</summary>
    private byte[] Edit(HttpResponse response, byte[] body)
    {
        if (response.StatusCode != StatusCodes.Status200OK
            || response.ContentType?.StartsWith("text/html", StringComparison.OrdinalIgnoreCase) != true
            || response.Headers.ContentEncoding.Count > 0)
        {
            return body;
        }

        var html = Encoding.UTF8.GetString(body);
        if (!html.Contains(ScriptPath, StringComparison.Ordinal))
        {
            var bodyEnd = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
            if (bodyEnd < 0)
            {
                if (Interlocked.Exchange(ref _loggedNoBody, 1) == 0)
                {
                    _logger.LogWarning("{Plugin}: the web client's index.html has no </body>; {WithoutScript}", PluginName, WithoutScript);
                }

                return body;
            }

            html = html.Insert(bodyEnd, $"<script defer src=\"{ScriptPath}?v={Uri.EscapeDataString(Version)}\"></script>");
            if (Interlocked.Exchange(ref _loggedInjected, 1) == 0)
            {
                _logger.LogInformation("{Plugin}: client script injected into the web client ({Version})", PluginName, Version);
            }
        }

        var output = Encoding.UTF8.GetBytes(html);

        // The page is now ours: a fresh ETag, and the same caching the server gives index.html (the browser
        // checks back every time).
        response.Headers.ETag = "\"wc-" + Convert.ToHexString(SHA256.HashData(output), 0, 8).ToLowerInvariant() + "\"";
        response.Headers.Remove("Last-Modified");
        response.Headers.CacheControl = "no-cache";
        return output;
    }

    private bool IsIndexRequest(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method) || !_appConfig.HostWebClient())
        {
            return false;
        }

        var path = request.Path.Value;
        if (string.IsNullOrEmpty(path))
        {
            return false;
        }

        // This step runs before the server maps its base URL, so the path still includes it.
        var baseUrl = _serverConfig.GetNetworkConfiguration().BaseUrl?.TrimEnd('/') ?? string.Empty;
        return path.Equals(baseUrl + "/web/", StringComparison.OrdinalIgnoreCase)
            || path.Equals(baseUrl + "/web/index.html", StringComparison.OrdinalIgnoreCase);
    }
}
