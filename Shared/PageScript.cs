using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.Shared;

/// <summary>
/// Builds and serves a plugin's page script: its settings, then the shared helpers (Shared/jf-web.js), then
/// the plugin's own script, all in one block so none of it leaks into the page's global scope.
/// </summary>
/// <remarks>
/// Shared source, compiled into each plugin that links it. The plugin embeds Shared/jf-web.js with the
/// logical name <see cref="HelpersResource"/>.
/// </remarks>
public static class PageScript
{
    /// <summary>The logical resource name each plugin gives the embedded Shared/jf-web.js.</summary>
    public const string HelpersResource = "Shared.jf-web.js";

    // This class is compiled into the plugin, so its assembly is the plugin's.
    private static readonly Lazy<string> Helpers = new(() => ReadResource(HelpersResource));

    /// <summary>Reads a text resource embedded in the plugin.</summary>
    /// <param name="name">The resource name.</param>
    /// <returns>The resource's text.</returns>
    public static string ReadResource(string name)
    {
        using var stream = typeof(PageScript).Assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException(name + " is missing from the plugin");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }

    /// <summary>
    /// Puts the script together: <c>{ const CONFIG_NAME = settings; const JF_PAGE_BUILD = "…"; helpers; script }</c>.
    /// JF_PAGE_BUILD is a hash of the rest, so a page can tell that its copy is out of date (the plugin was
    /// updated, or its settings changed) by fetching the script again and comparing.
    /// </summary>
    /// <param name="script">The plugin's own script.</param>
    /// <param name="configName">The name the script reads its settings from, such as <c>MY_PLUGIN_CONFIG</c>.</param>
    /// <param name="settings">The settings, serialized as JSON.</param>
    /// <param name="jsonOptions">How to serialize them, or null for the defaults.</param>
    /// <returns>The script as sent.</returns>
    public static byte[] Build(string script, string configName, object settings, JsonSerializerOptions? jsonOptions = null)
    {
        var config = "const " + configName + " = " + JsonSerializer.Serialize(settings, jsonOptions) + ";\n";
        var rest = Helpers.Value + "\n" + script + "\n}\n";
        var build = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(config + rest)), 0, 8).ToLowerInvariant();
        var body = "{\n" + config + "const JF_PAGE_BUILD = \"" + build + "\";\n" + rest;
        return Encoding.UTF8.GetBytes(body);
    }

    /// <summary>
    /// Sends the script. Browsers check back on every load (settings changes must reach them), and get a 304
    /// while it hasn't changed.
    /// </summary>
    /// <param name="controller">The controller answering the request.</param>
    /// <param name="bytes">The script, from <see cref="Build"/>.</param>
    /// <param name="etagPrefix">A short prefix for the ETag, such as the plugin's initials.</param>
    /// <returns>The response.</returns>
    public static IActionResult Serve(ControllerBase controller, byte[] bytes, string etagPrefix)
    {
        var etag = "\"" + etagPrefix + "-" + Convert.ToHexString(SHA256.HashData(bytes), 0, 8).ToLowerInvariant() + "\"";
        controller.Response.Headers.CacheControl = "no-cache";
        controller.Response.Headers.ETag = etag;
        if (controller.Request.Headers.IfNoneMatch.ToString().Contains(etag, StringComparison.Ordinal))
        {
            return controller.StatusCode(StatusCodes.Status304NotModified);
        }

        return controller.File(bytes, "application/javascript; charset=utf-8");
    }
}
