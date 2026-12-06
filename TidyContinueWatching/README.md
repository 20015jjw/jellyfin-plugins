# Tidy Continue Watching (Jellyfin 12.x plugin)

Cleans up the **Continue Watching** row:

- **One entry per show: its Next Up episode.** That's the episode after the furthest one you've
  finished, the same one the show's page lists under Next Up. If it has a saved position, it's
  in Continue Watching; if not, the show is left to the **Next Up** row. Either way each show you're
  watching appears once on the home screen.
- **Switching devices can't confuse it.** An episode you finished on one device but still had open on
  another can come back with an old position and look like the latest thing you watched. Going by
  Next Up instead of "most recently touched" means those leftovers never hide or replace the episode
  you're actually on.
- **Movies:** kept, unless already marked played.

### Picking up where another device left off

If a device resumes an episode you've already finished, and it's the episode right before the show's
Next Up which has saved progress (typically a tab left open on another device), the plugin:

1. shows a toast on that device: *"Friends S4E22 is at 12:34 on another device. Press Next ⏭ to jump there."*
2. queues that episode next, so the player's **Next** button, and the **Up Next** popup near the end of
   the current episode, go there; and
3. moves it to the saved position once it starts (a queued episode would otherwise start from 0:00).

Nothing changes if you ignore it. It's offered once per episode per device, and only to players that
accept remote control (the web client does; native apps vary).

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
items), keeps each series' Next Up episode (asking Jellyfin's own Next Up logic) and drops played
movies, then applies the client's own `startIndex` and `limit`. If anything goes wrong, the server's original list is returned.

## Build and release

See the [repository README](../README.md#build-and-release):

    ./release.sh TidyContinueWatching 1.2.0.0 "What changed"
