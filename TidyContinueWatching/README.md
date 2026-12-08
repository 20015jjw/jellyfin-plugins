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

Players keep reporting their position while paused (the web client every 10 seconds), so a tab left
paused on one device keeps overwriting the newer position from the device you actually watched on. The
plugin remembers where each device last *played* each video (paused reports don't count) and helps the
stale device catch up:

- **Same episode or movie:** if a device resumes from its own old spot while another device has since
  played at least 15 seconds further, it's moved there, with a toast: *"Jumped to 3:18, where you got to
  on Chrome."* Starting over, seeking somewhere else, or a device that never played it is left alone.
- **An episode you already finished:** if it's the one right before the show's Next Up, which has
  progress, the device gets a dialog (*"Friends S4E22 is at 12:34 on another device. Press Next ⏭ (or
  Shift+N) to jump there."*) every time it starts or resumes that episode. It's a dialog rather than a toast
  because a toast covers the player's Next button; tap outside it or **Got It** to close it. The player's **Next** button, and the **Up Next**
  popup near the end, go to that episode, and it starts at the saved position rather than 0:00. (The web
  player already queues the following episodes when auto-play is on; the plugin queues it only when it
  isn't already next.)

The same-episode jump happens once per resume. Only players that accept remote control are moved (the web client does; native
apps vary). A browser tab that was off screen (Safari on iPad, for one) needs a few seconds to reconnect
before it can be controlled, so the plugin keeps trying for up to a minute after you resume. The plugin's
memory of positions starts empty after a server restart.

Each time a player starts or resumes, the server log gets one `Tidy Continue Watching:` line saying
whether it was moved and why.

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
