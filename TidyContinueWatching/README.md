# Tidy Continue Watching (Jellyfin 12.x plugin)

Cleans up the **Continue Watching** row:

- **One entry per show.** Only the show's most recently played episode is listed.
- **No finished items.** Anything already marked played is left out, even if it still has a
  saved playback position (those are the ones with both a checkmark and a progress bar).
- If a show's most recently played episode is finished, the show is left out entirely rather
  than falling back to an older, half-watched episode. **Next Up** covers what comes next.
- Movies are kept as they are, except finished ones.

It changes what the server returns for Continue Watching, so it works the same in the web
client, the TV apps and the mobile apps. Nothing in the database is changed: disable or
uninstall the plugin and the row is back to normal.

## Install

In Jellyfin: **Dashboard > Plugins > Repositories > add**

    https://raw.githubusercontent.com/20015jjw/jellyfin-plugins/main/manifest.json

Then install **Tidy Continue Watching** from the catalog and restart Jellyfin.

## How it works

A global MVC action filter wraps the resume-items endpoints (`/UserItems/Resume` and the older
`/Users/{userId}/Items/Resume`). It asks the server for the whole resumable list (up to 1000
items), keeps one episode per series and drops played items, then applies the client's own
`startIndex` and `limit`. If anything goes wrong, the server's original list is returned.

## Build and release

See the [repository README](../README.md#build-and-release):

    ./release.sh TidyContinueWatching 1.2.0.0 "What changed"
