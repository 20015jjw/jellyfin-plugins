# Jellyfin plugins (Jellyfin 12.x)

| Plugin | What it does |
| --- | --- |
| [Reidentify by TMDB ID](ReidentifyByTmdb/) | Re-runs Identify on each movie and series, once, using the TMDB ID already stored on the item. |
| [Tidy Continue Watching](TidyContinueWatching/) | One Continue Watching entry per show (its Next Up episode), unaffected by switching devices. |
| [Restart When Idle](RestartWhenIdle/) | Restarts the server for installed plugin updates once nobody is watching, optionally only in a time window. |
| [Player Gestures](PlayerGestures/) | Touch, mouse and trackpad gestures for the web client's video player: double-tap to skip, swipe or drag to scrub with a preview, hold for 2×, pinch for fullscreen. |

## Install

In Jellyfin: **Dashboard > Plugins > Repositories > add**

    https://raw.githubusercontent.com/20015jjw/jellyfin-plugins/main/manifest.json

Then install the plugins you want from the catalog and restart Jellyfin.

## Build and release

Needs the .NET 10 SDK, `gh`, `python3` and `zip`.

    dotnet build TidyContinueWatching -c Release
    ./release.sh TidyContinueWatching 1.0.1.0 "What changed"

`release.sh` builds the plugin in the given folder, publishes a GitHub release with the zip
(tagged `<folder>-v<version>`), and adds the version to that plugin's entry in `manifest.json`.
A new plugin needs its entry in `manifest.json` (with an empty `versions` list) before its first
release.

## Shared code

`Shared/` holds code used by the plugins that add a script to the web client (Tidy Continue Watching,
Player Gestures): the step that adds the script tag to index.html, serving the script, and `jf-web.js`,
the page-side helpers served in front of each script. Each plugin's `.csproj` links these files in, so
every plugin still builds, ships and loads on its own. A change here needs a release of each plugin
that uses it.
