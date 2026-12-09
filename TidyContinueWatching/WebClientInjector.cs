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

namespace Jellyfin.Plugin.TidyContinueWatching;

/// <summary>
/// Puts a step in front of the server's request pipeline that adds one script tag to the web client's
/// index.html as it's sent, loading the catch-up script from <see cref="Api.TidyContinueWatchingController"/>.
/// </summary>
/// <remarks>
/// <para>The file on disk is never changed: removing or disabling the plugin removes the tag with it.</para>
/// <para>The step lets the server produce index.html as usual and edits the result, so other plugins doing
/// the same thing (Player Gestures) chain with it in any order. It asks for the page uncompressed and
/// unconditionally, then answers the browser's own If-None-Match against the edited page. Anything
/// unexpected, and every other request, goes through untouched.</para>
/// </remarks>
public class WebClientInjector : IStartupFilter
{
    /// <summary>
    /// The tag's src, relative to /web/index.html so it also works under a base URL. Also how a page that
    /// already has the tag is recognised.
    /// </summary>
    private const string ScriptPath = "../TidyContinueWatching/client.js";

    private readonly IServerConfigurationManager _serverConfig;
    private readonly IConfiguration _appConfig;
    private readonly ILogger<WebClientInjector> _logger;
    private int _loggedInjected;
    private int _loggedNoBody;

    /// <summary>
    /// Initializes a new instance of the <see cref="WebClientInjector"/> class.
    /// </summary>
    /// <param name="serverConfig">The server configuration, for the base URL.</param>
    /// <param name="appConfig">The startup configuration, for whether the server hosts the web client.</param>
    /// <param name="logger">The logger.</param>
    public WebClientInjector(IServerConfigurationManager serverConfig, IConfiguration appConfig, ILogger<WebClientInjector> logger)
    {
        _serverConfig = serverConfig;
        _appConfig = appConfig;
        _logger = logger;
    }

    /// <inheritdoc />
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(InjectAsync);
            next(app);
        };
    }

    private static bool Enabled => Plugin.Instance is not null;

    private static string Version => Plugin.Instance?.Version.ToString() ?? "0";

    private async Task InjectAsync(HttpContext context, RequestDelegate next)
    {
        bool isIndex;
        try
        {
            isIndex = Enabled && IsIndexRequest(context.Request);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Tidy Continue Watching: could not check a request; leaving it alone");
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
            _logger.LogError(ex, "Tidy Continue Watching: could not add the catch-up script to index.html; sending it unchanged");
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
                    _logger.LogWarning("Tidy Continue Watching: the web client's index.html has no </body>; the web client gets the server-side catch-ups only");
                }

                return body;
            }

            html = html.Insert(bodyEnd, $"<script defer src=\"{ScriptPath}?v={Uri.EscapeDataString(Version)}\"></script>");
            if (Interlocked.Exchange(ref _loggedInjected, 1) == 0)
            {
                _logger.LogInformation("Tidy Continue Watching: client script injected into the web client ({Version})", Version);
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
