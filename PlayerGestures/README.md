# Player Gestures (Jellyfin 12.x plugin)

Adds touch, mouse and trackpad gestures to the video player in Jellyfin's web client: in a browser, and
in apps that show the web client. On its own, the player only shows or hides its controls when you tap.

**Touch:**

| Gesture | What it does |
| --- | --- |
| Tap | Shows or hides the controls, as before |
| Double-tap left / right | Skips back / forward 10 s; each further tap on the same side adds 10 s more |
| Double-tap the middle | Plays or pauses |
| Swipe sideways | Scrubs: a swipe across the whole screen moves 2 minutes. While you swipe, a timeline shows where you'll land, with a preview frame and the chapter name |
| Tap or drag the timeline | After a swipe the timeline stays up for 2.5 s. Tap it to jump to that spot, or drag along it like a slider, with the same preview. A touch anywhere else puts it away |
| Hold | Plays at 2× until you lift your finger (only while playing) |
| Spread two fingers / pinch | Enters / leaves fullscreen |

**Mouse and trackpad** (on the video, not the control bar):

| Gesture | What it does |
| --- | --- |
| Click / double-click | Plays or pauses / toggles fullscreen, as before |
| Drag sideways | Scrubs, with the same preview |
| Two-finger sideways swipe on a trackpad | Scrubs, with the same preview; it follows your fingers, whichever scrolling direction you use (Safari reports it; other browsers are assumed to use the macOS default, natural scrolling) |
| Hold the button down | Plays at 2× until you let go |
| Scroll up / down | Volume, as before |

When Jellyfin's control bar is showing, the preview floats over its position slider, at the spot you'll
land on.

It also adds an **Autoplay next episode** row to the player's settings menu (the gear). It's a switch for
your own "Play next episode automatically" setting, which is stored on the server for every device, so
another app that turns it off turns it off everywhere. This row works with a mouse too.

The preview frames are Jellyfin's trickplay images, the same ones the position slider shows. A library
only has them if **Enable trickplay image extraction** is on in its settings and the **Generate Trickplay
Images** task has run. Without them the timeline still shows the time, without a picture.

Only input on the video itself counts. The control bar, menus, dialogs and keyboard shortcuts work as
before. Seeks go through the web client's own playback manager, to the exact second, so transcodes are
handled exactly as when you drag the slider. (The script finds the playback manager inside the page; if a
Jellyfin update makes that impossible, it seeks through the position slider instead, which is accurate to
0.01% of the video, and the browser console says `playback manager not found`.)

A single tap now waits about a third of a second before showing the controls, to see whether a second
tap follows.

## What it can't do

- **Volume or brightness swipes:** browsers on iPad and iPhone don't let a web page change either.
- **iPhone fullscreen:** there, Safari plays the video in Apple's own player, which has its own gestures.
- **Native players** (Swiftfin, the Android app's own player, TV apps) don't run the web client, so they
  don't get these gestures.

## How it works

The plugin adds one script tag to the web client's `index.html` as the server sends it. The file on disk
isn't touched, so disabling or removing the plugin removes the tag. The script is served from
`/PlayerGestures/client.js` with the current settings built in. When the server starts serving the page,
it logs `Player Gestures: client script injected into the web client (<version>)`. The browser console
shows `[Player Gestures] <version> loaded`.

It relies on how jellyfin-web lays out its player page. If a Jellyfin update changes that, the gestures
may stop working until the plugin is updated, but the player itself keeps working as normal.

This only works when Jellyfin serves the web client itself (the default). If a reverse proxy serves the
web client's files directly, the tag isn't added.

## Troubleshooting

Add `?pgdebug=1` anywhere in the address (for example `https://your-server/web/#/home?pgdebug=1`) to show a small panel
listing the last touches and what the script made of them: where each one landed, whether it became a
tap, swipe or hold, and whether the browser cancelled it. It stays on in that browser until you open
`?pgdebug=0`.

**After an update:** an open page keeps running the old script until it's reloaded, so the script
checks now and then (when the page comes back on screen, when you pause, and every 10 minutes) whether
the server has a newer one. Changing the plugin's settings counts too. Once it's out of date, the page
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

Then install **Player Gestures** from the catalog, restart Jellyfin, and reload any open Jellyfin tabs.

## Settings

On the plugin's settings page, for every user:

- **Turn gestures on** (default on)
- **Double-tap left or right skips** (default 10 seconds; 0 turns skipping off)
- **Double-tap the middle to play or pause** (default on; when off, the screen splits into two halves for
  skipping)
- **Swipe sideways to scrub** (default on), and how far a full-width swipe moves (default 120 seconds)
- **Hold a finger down to play faster** (default on), and the speed (default 2×)
- **Spread two fingers for fullscreen, pinch to leave it** (default on)
- **Mouse and trackpad gestures** (default on): these follow the scrub and hold settings
- **Add "Autoplay next episode" to the player's settings menu** (default on)

Changes apply the next time a browser loads Jellyfin, so reload open tabs to pick them up.

## Build and release

From the repository root:

    dotnet build PlayerGestures -c Release
    ./release.sh PlayerGestures 1.0.0.0 "What changed"
