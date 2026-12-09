using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Extensions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.PlayerGestures;

/// <summary>
/// Puts a step in front of the server's request pipeline that serves the web client's index.html with
/// one extra script tag, which loads the gesture script from <see cref="Api.PlayerGesturesController"/>.
/// </summary>
/// <remarks>
/// The file on disk is never changed: removing or disabling the plugin removes the tag with it. Every
/// other request, and index.html itself when anything is unexpected, goes to the server untouched.
/// </remarks>
public class WebClientInjector : IStartupFilter
{
    /// <summary>
    /// What the tag's src starts with, relative to /web/index.html so it also works under a base URL.
    /// </summary>
    private const string ScriptPath = "../PlayerGestures/client.js";

    private readonly IServerConfigurationManager _serverConfig;
    private readonly IApplicationPaths _appPaths;
    private readonly IConfiguration _appConfig;
    private readonly ILogger<WebClientInjector> _logger;

    private volatile Injected? _cached;
    private int _loggedInjected;
    private int _loggedNoBody;

    /// <summary>
    /// Initializes a new instance of the <see cref="WebClientInjector"/> class.
    /// </summary>
    /// <param name="serverConfig">The server configuration, for the base URL.</param>
    /// <param name="appPaths">The application paths, for where the web client lives.</param>
    /// <param name="appConfig">The startup configuration, for whether the server hosts the web client.</param>
    /// <param name="logger">The logger.</param>
    public WebClientInjector(
        IServerConfigurationManager serverConfig,
        IApplicationPaths appPaths,
        IConfiguration appConfig,
        ILogger<WebClientInjector> logger)
    {
        _serverConfig = serverConfig;
        _appPaths = appPaths;
        _appConfig = appConfig;
        _logger = logger;
    }

    /// <inheritdoc />
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(ServeIndexAsync);
            next(app);
        };
    }

    private Task ServeIndexAsync(HttpContext context, RequestDelegate next)
    {
        try
        {
            if (IsIndexRequest(context.Request) && TryGetInjectedIndex(out var injected))
            {
                return WriteAsync(context, injected);
            }
        }
        catch (Exception ex)
        {
            // Never let this step break the web client: hand the request to the server as if we weren't here.
            _logger.LogError(ex, "Player Gestures: could not add the gesture script to index.html; serving it unchanged");
        }

        return next(context);
    }

    private bool IsIndexRequest(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method))
        {
            return false;
        }

        var path = request.Path.Value;
        if (string.IsNullOrEmpty(path) || Plugin.Instance?.Configuration.Enabled != true || !_appConfig.HostWebClient())
        {
            return false;
        }

        // This step runs before the server maps its base URL, so the path still includes it.
        var baseUrl = _serverConfig.GetNetworkConfiguration().BaseUrl?.TrimEnd('/') ?? string.Empty;
        return path.Equals(baseUrl + "/web/", StringComparison.OrdinalIgnoreCase)
            || path.Equals(baseUrl + "/web/index.html", StringComparison.OrdinalIgnoreCase);
    }

    private bool TryGetInjectedIndex(out Injected injected)
    {
        var file = new FileInfo(Path.Combine(_appPaths.WebPath, "index.html"));
        if (!file.Exists)
        {
            injected = null!;
            return false;
        }

        var version = Plugin.Instance?.Version.ToString() ?? "0";
        var cached = _cached;
        if (cached is not null && cached.LastWriteUtc == file.LastWriteTimeUtc && cached.Length == file.Length && cached.Version == version)
        {
            injected = cached;
            return true;
        }

        var html = File.ReadAllText(file.FullName);
        var bodyEnd = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        if (bodyEnd < 0)
        {
            if (Interlocked.Exchange(ref _loggedNoBody, 1) == 0)
            {
                _logger.LogWarning("Player Gestures: the web client's index.html has no </body>; gestures are off until that changes");
            }

            injected = null!;
            return false;
        }

        var tag = $"<script defer src=\"{ScriptPath}?v={Uri.EscapeDataString(version)}\"></script>";
        var body = Encoding.UTF8.GetBytes(html.Insert(bodyEnd, tag));
        var etag = "\"pg-" + Convert.ToHexString(SHA256.HashData(body), 0, 8).ToLowerInvariant() + "\"";
        injected = new Injected(file.LastWriteTimeUtc, file.Length, version, body, etag);
        _cached = injected;

        if (Interlocked.Exchange(ref _loggedInjected, 1) == 0)
        {
            _logger.LogInformation("Player Gestures: client script injected into the web client ({Version})", version);
        }

        return true;
    }

    private static Task WriteAsync(HttpContext context, Injected injected)
    {
        var response = context.Response;

        // Same caching as the server gives index.html: the browser checks back every time.
        response.Headers.CacheControl = "no-cache";
        response.Headers.ETag = injected.ETag;

        if (context.Request.Headers.IfNoneMatch.ToString().Contains(injected.ETag, StringComparison.Ordinal))
        {
            response.StatusCode = StatusCodes.Status304NotModified;
            return Task.CompletedTask;
        }

        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = "text/html; charset=utf-8";
        response.ContentLength = injected.Body.Length;
        return HttpMethods.IsHead(context.Request.Method)
            ? Task.CompletedTask
            : response.Body.WriteAsync(injected.Body, 0, injected.Body.Length, context.RequestAborted);
    }

    private sealed record Injected(DateTime LastWriteUtc, long Length, string Version, byte[] Body, string ETag);
}
