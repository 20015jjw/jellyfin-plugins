# Restart When Idle (Jellyfin 12.x plugin)

Jellyfin's **Update Plugins** task installs new plugin versions every day, but they only take effect after
a restart, and Jellyfin never restarts on its own. This plugin restarts the server for you once a restart
is waiting and nobody is watching, the same way the Dashboard's **Restart** button does.

It restarts only when all of these are true:

- the server is waiting for a restart (installed plugin updates, or a setting that needs one);
- nothing has been playing for a while (30 minutes by default). A player left **paused** doesn't count as
  watching, so a forgotten browser tab can't hold off updates forever;
- no scheduled task is running (a library scan, for example);
- if you set one, it's inside the restart window (02:00–06:00 server time by default; a window can run
  past midnight, like 23:00–05:00);
- it hasn't restarted the server in the last hour, so a restart that keeps being asked for can't loop.

Because **Update Plugins** also runs at startup, a restart can install yet another update; that one is
picked up by the next quiet moment.

## Install

In Jellyfin: **Dashboard > Plugins > Repositories > add**

    https://raw.githubusercontent.com/20015jjw/jellyfin-plugins/main/manifest.json

Then install **Restart When Idle** from the catalog and restart Jellyfin (one last manual restart).

## Settings

On the plugin's settings page:

- **Restart automatically** (default on)
- **Nothing playing for** (default 30 minutes)
- **Only restart between** (default on, 02:00 until 06:00): the page shows the server's own time and time
  zone, which may not be yours
- **Status**: what it would do right now, or what it's waiting for, and when it last restarted the server

Each decision that matters is also logged, prefixed `Restart When Idle:`.

## Build and release

See the [repository README](../README.md#build-and-release):

    ./release.sh RestartWhenIdle 1.0.1.0 "What changed"
