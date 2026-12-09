// Tidy Continue Watching: page script for the Jellyfin web client.
//
// Served by the plugin with TIDY_CONTINUE_WATCHING_CONFIG defined in front of it. It asks the plugin over
// plain HTTP whether this device is behind another one, at the moments that matter:
// - a video starts or resumes: if another device got further in it, jump there (with Undo); if it's an
//   episode already finished elsewhere, move on to the next one at its saved spot (with Back);
// - the tab comes back on screen with a video paused: if another device got further in it, move there
//   while still paused, so the old tab can't overwrite the newer position.
// It says hello to the plugin so the server stops pushing the same moves over the websocket, which
// only worked once a backgrounded tab had reconnected.
//
// Moves go through Jellyfin's own playback manager when the script can find it in the page (it isn't
// public, so it's looked up by what its code contains and checked against the live player). Without it,
// seeks go through the position slider and episode switches through a play command from the server.
(function () {
    'use strict';

    const config = TIDY_CONTINUE_WATCHING_CONFIG;
    if (window.__tidyContinueWatching) {
        return;
    }
    window.__tidyContinueWatching = config.version;

    const BANNER_MS = 10000;
    const HELLO_EVERY_MS = 30 * 60 * 1000;
    const log = (...args) => console.info('[Tidy Continue Watching]', ...args);
    const api = () => window.ApiClient;

    // ---- Jellyfin's playback manager (optional) ----------------------------------------------------------

    let manager; // undefined: not looked for yet; null: not available

    function playbackManager() {
        if (manager) {
            return manager.getCurrentPlayer() ? manager : null;
        }
        if (manager === null) {
            return null;
        }
        manager = null;
        try {
            const chunks = Object.keys(window).filter((k) => k.startsWith('webpackChunk')).map((k) => window[k]);
            const chunk = chunks.find((c) => c && typeof c.push === 'function');
            let req = null;
            if (chunk) {
                chunk.push([[Symbol('tidy-continue-watching')], {}, (r) => {
                    req = r;
                }]);
            }
            for (const id of Object.keys((req && req.m) || {})) {
                const src = String(req.m[id]);
                if (!src.includes('seekPercent') || !src.includes('getCurrentPlayer') || !src.includes('toggleFullscreen')) {
                    continue;
                }
                // Already loaded (a video is playing), so this returns the page's own instance.
                const found = Object.values(req(id) || {}).find((v) => v && typeof v.play === 'function'
                    && typeof v.seek === 'function' && typeof v.getPlayerState === 'function'
                    && typeof v.getCurrentPlayer === 'function');
                // The live one has the player that's playing right now.
                if (found && found.getCurrentPlayer()) {
                    manager = found;
                    break;
                }
            }
        } catch (err) {
            log('could not find the playback manager; using fallbacks', err);
        }
        log(manager ? 'using the playback manager' : 'playback manager not found; using fallbacks');
        return manager;
    }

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
    const keepPlaying = new Set();  // finished episodes you went Back to: don't move on from them again

    async function check(trigger) {
        if (Date.now() < busyUntil) {
            return;
        }
        const now = await current();
        if (!now || !now.itemId || keepPlaying.has(now.itemId)) {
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
        } else if (action === 'next' && target) {
            busyUntil = Date.now() + 15000;
            const nextId = pick(result, 'ItemId');
            const nextName = pick(result, 'ItemName');
            const finished = pick(result, 'FinishedName');
            if (await playItem(nextId, target, now.serverId)) {
                showBanner(`Moved on to ${nextName} at ${formatTicks(target)}: you finished ${finished}${from ? ' on ' + from : ''}.`, 'Back', () => {
                    keepPlaying.add(now.itemId);
                    busyUntil = Date.now() + 15000;
                    playItem(now.itemId, now.ticks, now.serverId);
                });
            } else {
                // Not connected and no playback manager: offer the episode's page instead.
                busyUntil = 0;
                showBanner(`${nextName} is at ${formatTicks(target)}${from ? ' on ' + from : ''}.`, 'Open', () => {
                    location.hash = '#/details?id=' + nextId;
                });
            }
        } else {
            log(`${trigger}: nothing to do (${pick(result, 'Reason') || 'no reason given'})`);
        }
    }

    function checkSoon(trigger, delay) {
        setTimeout(() => {
            check(trigger).catch((err) => log('check failed', err));
        }, delay);
    }

    // ---- when to check ----------------------------------------------------------------------------------

    let lastSrc = null;
    let wasPaused = false;

    document.addEventListener('pause', (e) => {
        if (e.target instanceof HTMLVideoElement && playerView()) {
            wasPaused = true;
            hello(); // before the resume, so the server already knows not to push to this tab
        }
    }, true);

    document.addEventListener('playing', (e) => {
        if (!(e.target instanceof HTMLVideoElement) || !playerView()) {
            return;
        }
        const src = e.target.currentSrc || e.target.src;
        const started = src !== lastSrc;
        const resumed = wasPaused;
        lastSrc = src;
        wasPaused = false;
        if (started) {
            // A new video: give the server a moment to register what's playing.
            checkSoon('resume', 1500);
        } else if (resumed) {
            checkSoon('resume', 0);
        }
    }, true);

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') {
            return;
        }
        hello();
        const video = videoElement();
        if (video && video.paused && playerView()) {
            checkSoon('visible', 300);
        }
    });

    setInterval(() => {
        if (document.visibilityState === 'visible') {
            hello();
        }
    }, HELLO_EVERY_MS);
    setTimeout(hello, 2000);

    // ---- the banner ---------------------------------------------------------------------------------------

    let banner = null;
    let bannerTimer = 0;

    function showBanner(text, actionLabel, action) {
        if (!banner) {
            const style = document.createElement('style');
            style.textContent = `
.tcw-banner { position: fixed; top: max(4.5em, calc(env(safe-area-inset-top) + 3.5em)); left: 50%; z-index: 2147483002;
  transform: translate(-50%, -12px); opacity: 0; transition: opacity .25s, transform .25s; pointer-events: none;
  display: flex; align-items: center; gap: .9em; max-width: min(92vw, 40em); padding: .65em .7em .65em 1.1em;
  border-radius: 14px; background: rgba(20,20,20,.82); color: #fff; box-shadow: 0 4px 18px rgba(0,0,0,.45);
  -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
  font: 500 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.tcw-banner.tcw-show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
.tcw-banner button { flex: none; border: 0; border-radius: 9px; padding: .45em .95em; cursor: pointer;
  font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.tcw-banner .tcw-action { background: #00a4dc; color: #fff; }
.tcw-banner .tcw-close { background: transparent; color: rgba(255,255,255,.7); padding: .45em .5em; font-size: 18px; }`;
            document.head.appendChild(style);
            banner = document.createElement('div');
            banner.className = 'tcw-banner';
            banner.innerHTML = '<span class="tcw-text"></span><button type="button" class="tcw-action"></button>'
                + '<button type="button" class="tcw-close" aria-label="Close">✕</button>';
            banner.querySelector('.tcw-close').addEventListener('click', hideBanner);
        }
        // In fullscreen, only the fullscreen element and what's inside it is drawn.
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        const parent = fs && fs !== document.documentElement ? fs : document.body;
        if (banner.parentNode !== parent) {
            parent.appendChild(banner);
        }
        banner.querySelector('.tcw-text').textContent = text;
        const button = banner.querySelector('.tcw-action');
        button.textContent = actionLabel;
        button.onclick = (e) => {
            e.stopPropagation();
            hideBanner();
            try {
                const done = action();
                if (done && typeof done.catch === 'function') {
                    done.catch((err) => log('action failed', err));
                }
            } catch (err) {
                log('action failed', err);
            }
        };
        banner.classList.add('tcw-show');
        clearTimeout(bannerTimer);
        bannerTimer = setTimeout(hideBanner, BANNER_MS);
    }

    function hideBanner() {
        clearTimeout(bannerTimer);
        if (banner) {
            banner.classList.remove('tcw-show');
        }
    }

    function formatTicks(ticks) {
        const s = Math.round(ticks / 1e7);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = String(s % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
    }

    log(`${config.version} loaded`);
})();
