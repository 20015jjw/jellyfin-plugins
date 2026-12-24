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
stale device catch up.

**In the web client** (browsers, and apps that show the web client), a small script the plugin adds to the
page asks the plugin itself, at the moments that matter:

- **You resume, or start, a video another device got further in** (15 seconds or more, and you're
  resuming from this device's own last spot): it jumps there, with a banner at the top: *"Jumped to 23:45,
  where you got to on Chrome. [Undo]"*.
- **A tab comes back on screen with a video paused** that another device got further in: it moves there
  straight away, still paused (*"Updated to 23:45, …"*), so the old tab can't overwrite the newer
  position.
- **You resume an episode you already finished elsewhere**, and it's the one right before the show's Next
  Up: it moves on to that episode, with *"Moved on to Friends S4E23 at 12:34: you finished Friends S4E22
  on Chrome. [Back]"*. **Back** returns to where you were and stays. It starts at the next episode's saved
  spot. If that episode has none yet (you stopped after the finished one, or Jellyfin hadn't saved a spot
  yet because you'd watched only the first few percent), it starts from the beginning. But it does that only
  when this device was partway through the episode when the other device finished it, so starting a
  finished episode over on purpose isn't interrupted.

Each banner shows for 10 seconds and doesn't block anything. The script asks over plain HTTP, so it works
the moment a tab is back, without waiting for the tab's connection to the server to come back (which
could take minutes on an iPad). Moves go through the web client's own playback manager, so the next
episode starts straight at its saved spot. (The script finds the playback manager inside the page; if a
Jellyfin update makes that impossible, it falls back to the position slider and to a play command from
the server.)

**Other players** (native and TV apps) get the server-side version:

- **Same episode or movie:** the server moves the player there, with a toast: *"Jumped to 3:18, where you
  got to on Chrome."* This needs the player to accept remote control; the plugin keeps trying for up to a
  minute after you resume while it reconnects.
- **An episode you already finished:** a dialog (*"Friends S4E23 is at 12:34 on another device. Press Next
  ⏭ to jump there."*), with the episode queued next so the player's Next button goes there and starts at
  the saved position.

**For every player:** a paused player that another device has played past since no longer saves its old
spot. Its paused reports, and the report it sends when it stops, are saved with the other device's
position instead (or 0:00 if the other device finished it), so the progress bar and Continue Watching
don't jump back while an old tab sits paused somewhere. Reports while playing are never changed, nor are
those from the device that played most recently. The server log says so once per stale stretch: *"Safari
is sitting at 0:41 in …, but Chrome played since; saving 4:21 instead"*.

The plugin's memory of positions starts empty after a server restart.

Each time a player starts or resumes, or the script asks, the server log gets one `Tidy Continue Watching:`
line saying what it did and why.

The Continue Watching part changes what the server returns, so it works the same in the web client, the
TV apps and the mobile apps. Nothing in the database is changed: disable or
uninstall the plugin and the row is back to normal.

**After an update:** an open page keeps running the old script until it's reloaded, so the script
checks now and then (when the page comes back on screen, when you pause, and every 10 minutes) whether
the server has a newer one. Once it's out of date, the page
reloads itself at a moment that costs nothing:

- **In the player, when the next episode starts** (or any other video): the page reloads and starts that
  episode again, at the same spot, with the rest of the queue. An iPad won't start sound without a tap
  after a reload, so there it waits for you to press play.
- **In the player, when you come back to the page with the video paused:** it reloads and comes back to the
  same spot, still paused, with the same audio and subtitle tracks.
- **Elsewhere, when you come back to the page:** it just reloads, but only on pages with nothing to lose
  (home, libraries, a show's page; no dialog open, nothing being typed, no music playing). Not on the
  Dashboard, where you may be changing those very settings.

Fullscreen doesn't survive a reload: browsers only enter it on a tap or click. A reload in the player
restarts playback, which Jellyfin counts as another play of that video. It never happens during live TV or a
SyncPlay group, while you're using the player, or in a video's last 10% (where stopping would mark it played). While a video plays, a
notice says the page may reload by itself at a good moment (such as the next video), with a **Reload** button to do it now. The plugins' messages
share one stack at the top of the page, so they never cover each other; while a Tidy Continue Watching
message with Undo or Back is up, the page doesn't reload.

## Install

In Jellyfin: **Dashboard > Plugins > Repositories > add**

    https://raw.githubusercontent.com/20015jjw/jellyfin-plugins/main/manifest.json

Then install **Tidy Continue Watching** from the catalog and restart Jellyfin.

## How it works

A global MVC action filter wraps the resume-items endpoints (`/UserItems/Resume` and the older
`/Users/{userId}/Items/Resume`). It asks the server for the whole resumable list (up to 1000
items), keeps each series' Next Up episode (asking Jellyfin's own Next Up logic) and drops played
movies, then applies the client's own `startIndex` and `limit`. If anything goes wrong, the server's original list is returned.

The page script is added to the web client's `index.html` as the server sends it (the file on disk isn't
changed) and served from `/TidyContinueWatching/client.js`. The server logs `Tidy Continue Watching:
client script injected into the web client (<version>)` when it starts sending it.

## Build and release

See the [repository README](../README.md#build-and-release):

    ./release.sh TidyContinueWatching 1.2.0.0 "What changed"
