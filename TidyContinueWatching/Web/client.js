// Tidy Continue Watching: page script for the Jellyfin web client.
//
// Served by the plugin with TIDY_CONTINUE_WATCHING_CONFIG defined in front of it. It asks the plugin over
// plain HTTP whether this device is behind another one, at the moments that matter:
// - a video starts or resumes: if another device got further in it, jump there (with Undo); if it's an
//   episode already finished elsewhere, move on to the next one at its saved spot, or from the start if
//   another device finished this one while this tab sat partway through it (with Back);
// - the tab comes back on screen with a video paused: if another device got further in it, move there
//   while still paused, so the old tab can't overwrite the newer position.
// It says hello to the plugin so the server stops pushing the same moves over the websocket, which
// only worked once a backgrounded tab had reconnected.
//
// Moves go through Jellyfin's own playback manager when the script can find it in the page (it isn't
// public, so it's looked up by what its code contains and checked against the live player). Without it,
// seeks go through the position slider and episode switches through a play command from the server.
JF_WEB.start('Tidy Continue Watching', TIDY_CONTINUE_WATCHING_CONFIG.version, function (life) {
    'use strict';

    // Started through Shared/jf-web.js, which can swap in a newer version while the page is open: what this
    // leaves in the page goes through `life`, and `memory` is handed on to the next version.
    const config = TIDY_CONTINUE_WATCHING_CONFIG;
    const memory = Object.assign(life.state, {
        keepPlaying: life.state.keepPlaying || [], // finished episodes you went Back to: don't move on from them again
        lastSrc: life.state.lastSrc || null,
        wasPaused: !!life.state.wasPaused,
    });

    const BANNER_MS = 10000;
    const HELLO_EVERY_MS = 30 * 60 * 1000;
    const log = (...args) => console.info('[Tidy Continue Watching]', ...args);
    const api = () => window.ApiClient;

    // ---- Jellyfin's playback manager (optional) ----------------------------------------------------------

    // Looked up by Shared/jf-web.js, which is served in front of this script.
    const playbackManager = JF_WEB.playbackManagerLookup('tidy-continue-watching', log);

    // ---- the player ---------------------------------------------------------------------------------------

    function playerView() {
        return document.querySelector('#videoOsdPage:not(.hide)');
    }

    function videoElement() {
        return document.querySelector('.videoPlayerContainer video') || document.querySelector('video.htmlvideoplayer');
    }

    function pick(obj, name) {
        // The server's JSON casing differs between versions; accept either.
        if (!obj) {
            return undefined;
        }
        const camel = name.charAt(0).toLowerCase() + name.slice(1);
        return obj[name] !== undefined ? obj[name] : obj[camel];
    }

    /** What's playing and where: { itemId, serverId, ticks, runtimeTicks }, or null. */
    async function current() {
        const pm = playbackManager();
        if (pm) {
            const state = pm.getPlayerState(pm.getCurrentPlayer());
            const item = state && state.NowPlayingItem;
            if (item && item.Id) {
                return {
                    itemId: item.Id,
                    serverId: item.ServerId,
                    ticks: (state.PlayState && state.PlayState.PositionTicks) || 0,
                    runtimeTicks: item.RunTimeTicks,
                };
            }
        }

        // Fallback: the server knows what's playing; the position comes off the player's slider (the
        // server's copy can be 10 seconds old).
        const a = api();
        const sessions = await a.getJSON(a.getUrl('Sessions', { deviceId: a.deviceId() }));
        const session = (sessions || []).find((s) => pick(s, 'NowPlayingItem'));
        const item = session && pick(session, 'NowPlayingItem');
        if (!item) {
            return null;
        }
        const runtimeTicks = pick(item, 'RunTimeTicks');
        const slider = document.querySelector('#videoOsdPage:not(.hide) .osdPositionSlider');
        const percent = slider ? parseFloat(slider.value) : NaN;
        const playState = pick(session, 'PlayState') || {};
        return {
            itemId: pick(item, 'Id'),
            serverId: pick(item, 'ServerId'),
            ticks: isFinite(percent) && runtimeTicks ? percent / 100 * runtimeTicks : pick(playState, 'PositionTicks') || 0,
            runtimeTicks,
        };
    }

    function seek(ticks, runtimeTicks) {
        const pm = playbackManager();
        if (pm) {
            pm.seek(Math.round(ticks), pm.getCurrentPlayer());
            return true;
        }
        const slider = document.querySelector('#videoOsdPage:not(.hide) .osdPositionSlider');
        if (!slider || slider.disabled || !runtimeTicks) {
            return false;
        }
        slider.value = String(Math.min(Math.max(ticks / runtimeTicks * 100, 0), 100));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    /** Starts a video at a position: through the playback manager, or else a play command from the server. */
    async function playItem(itemId, ticks, serverId) {
        const pm = playbackManager();
        if (pm) {
            pm.play({ ids: [itemId], serverId: serverId || api().serverId(), startPositionTicks: Math.round(ticks) });
            return true;
        }
        const a = api();
        const result = await a.ajax({
            type: 'POST',
            url: a.getUrl('TidyContinueWatching/Play', { itemId, positionTicks: Math.round(ticks) }),
            dataType: 'json',
        });
        return !!pick(result, 'Sent');
    }

    // ---- talking to the plugin --------------------------------------------------------------------------

    function hello() {
        const a = api();
        if (!a || !a.getCurrentUserId || !a.getCurrentUserId()) {
            return;
        }
        a.ajax({ type: 'POST', url: a.getUrl('TidyContinueWatching/Hello') }).catch(() => {});
    }

    let busyUntil = 0;              // right after our own move, its own start/seek isn't a resume to check
    let checks = 0;                 // checks waiting or under way
    let lastCheckAt = 0;

    async function check(trigger) {
        if (Date.now() < busyUntil) {
            return;
        }
        const now = await current();
        if (!now || !now.itemId || memory.keepPlaying.includes(now.itemId)) {
            return;
        }
        const a = api();
        const result = await a.getJSON(a.getUrl('TidyContinueWatching/Check', {
            itemId: now.itemId,
            positionTicks: Math.round(now.ticks),
            trigger,
        }));
        const action = pick(result, 'Action');
        const target = pick(result, 'PositionTicks');
        const from = pick(result, 'FromDevice');
        if (action === 'seek' && target) {
            busyUntil = Date.now() + 5000;
            if (seek(target, now.runtimeTicks)) {
                const verb = trigger === 'visible' ? 'Updated' : 'Jumped';
                showBanner(`${verb} to ${formatTicks(target)}, where you got to${from ? ' on ' + from : ''}.`, 'Undo', () => {
                    busyUntil = Date.now() + 5000;
                    seek(now.ticks, now.runtimeTicks);
                });
            }
        } else if (action === 'next' && pick(result, 'ItemId')) {
            busyUntil = Date.now() + 15000;
            const nextId = pick(result, 'ItemId');
            const nextName = pick(result, 'ItemName');
            const finished = pick(result, 'FinishedName');
            const at = target ? ` at ${formatTicks(target)}` : '';
            if (await playItem(nextId, target || 0, now.serverId)) {
                showBanner(`Moved on to ${nextName}${at}: you finished ${finished}${from ? ' on ' + from : ''}.`, 'Back', () => {
                    memory.keepPlaying.push(now.itemId);
                    busyUntil = Date.now() + 15000;
                    return playItem(now.itemId, now.ticks, now.serverId);
                });
            } else {
                // Not connected and no playback manager: offer the episode's page instead.
                busyUntil = 0;
                const text = target
                    ? `${nextName} is at ${formatTicks(target)}${from ? ' on ' + from : ''}.`
                    : `You finished ${finished}${from ? ' on ' + from : ''}; ${nextName} is next.`;
                showBanner(text, 'Open', () => {
                    location.hash = '#/details?id=' + nextId;
                });
            }
        } else {
            log(`${trigger}: nothing to do (${pick(result, 'Reason') || 'no reason given'})`);
        }
    }

    function checkSoon(trigger, delay) {
        checks += 1;
        lastCheckAt = Date.now();
        setTimeout(() => {
            check(trigger).catch((err) => log('check failed', err)).finally(() => {
                checks -= 1;
            });
        }, delay);
    }

    // ---- when to check ----------------------------------------------------------------------------------

    life.on(document, 'pause', (e) => {
        if (e.target instanceof HTMLVideoElement && playerView()) {
            memory.wasPaused = true;
            hello(); // before the resume, so the server already knows not to push to this tab
        }
    }, true);

    life.on(document, 'playing', (e) => {
        if (!(e.target instanceof HTMLVideoElement) || !playerView()) {
            return;
        }
        const src = e.target.currentSrc || e.target.src;
        const started = src !== memory.lastSrc;
        const resumed = memory.wasPaused;
        memory.lastSrc = src;
        memory.wasPaused = false;
        if (started) {
            // A new video: give the server a moment to register what's playing.
            checkSoon('resume', 1500);
        } else if (resumed) {
            checkSoon('resume', 0);
        }
    }, true);

    life.on(document, 'visibilitychange', () => {
        if (document.visibilityState !== 'visible') {
            return;
        }
        hello();
        const video = videoElement();
        if (video && video.paused && playerView()) {
            checkSoon('visible', 300);
        }
    });

    life.every(HELLO_EVERY_MS, () => {
        if (document.visibilityState === 'visible') {
            hello();
        }
    });
    setTimeout(hello, 2000);

    // ---- the banner ---------------------------------------------------------------------------------------

    // A toast in the plugins' shared stack (Shared/jf-web.js). A new one replaces the last.
    const TOAST = 'tidy-continue-watching';

    function showBanner(text, actionLabel, action) {
        const run = () => Promise.resolve().then(action).catch((err) => log('action failed', err));
        JF_WEB.toast({ key: TOAST, text, actionLabel, action: run, durationMs: BANNER_MS });
    }

    function formatTicks(ticks) {
        const s = Math.round(ticks / 1e7);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = String(s % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
    }

    // Don't swap in a newer version in the middle of a move, or while you can still take one back.
    // (A check whose request hangs doesn't count for long.)
    life.busy(() => (checks > 0 && Date.now() - lastCheckAt < 30000) || Date.now() < busyUntil || JF_WEB.toastShowing(TOAST));

    log(`${config.version} loaded`);
});
