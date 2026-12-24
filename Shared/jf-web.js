// Shared helpers for the plugins' page scripts in the Jellyfin web client.
//
// Shared source: each plugin embeds this file and serves it in the same block as its own script, after its
// settings and before the script itself (see Shared/PageScript.cs). So each plugin has its own copy at
// runtime and JF_WEB stays inside that block, out of the page's global scope. JF_PAGE_BUILD, defined in
// front of this file, identifies the copy the page loaded.
const JF_WEB = (function () {
    'use strict';

    // This copy's own address, for checking whether the server now has a newer one. Only known while the
    // script first runs.
    const ownSrc = document.currentScript && document.currentScript.src;

    /**
     * Makes a lookup for jellyfin-web's playback manager. It isn't public: it's found among the page's
     * webpack modules by what its code contains, and only used if it has the player that's playing right
     * now. It's looked for once per page load (so call it while a video plays); after that the result is
     * kept.
     *
     * @param {string} tag A name for the webpack chunk this pushes, such as the plugin's name.
     * @param {(...args: any[]) => void} log Where to log whether it was found.
     * @returns {() => any} A function that returns the playback manager while something plays, or null.
     */
    function playbackManagerLookup(tag, log) {
        let manager; // undefined: not looked for yet; null: not available

        return function playbackManager() {
            if (manager) {
                return manager.getCurrentPlayer() ? manager : null;
            }
            if (manager === null) {
                return null;
            }
            manager = findPlaybackManager(tag, true, log);
            log(manager ? 'using the playback manager' : 'playback manager not found; using fallbacks');
            return manager;
        };
    }

    /**
     * Looks for jellyfin-web's playback manager among the page's webpack modules.
     *
     * @param {string} tag A name for the webpack chunk this pushes.
     * @param {boolean} playing Only accept it if it has a player playing right now (the sure sign that it's
     *     the page's live instance).
     * @param {(...args: any[]) => void} log Where to log errors.
     * @returns {any} The playback manager, or null.
     */
    function findPlaybackManager(tag, playing, log) {
        try {
            const chunk = Object.keys(window).filter((k) => k.startsWith('webpackChunk')).map((k) => window[k])
                .find((c) => c && typeof c.push === 'function');
            let req = null;
            if (chunk) {
                chunk.push([[Symbol(tag)], {}, (r) => {
                    req = r;
                }]);
            }
            for (const id of Object.keys((req && req.m) || {})) {
                const src = String(req.m[id]);
                if (!src.includes('seekPercent') || !src.includes('getCurrentPlayer') || !src.includes('toggleFullscreen')) {
                    continue;
                }
                // webpack keeps one instance of each module, so this is the page's own one.
                const found = Object.values(req(id) || {}).find((v) => v && typeof v.play === 'function'
                    && typeof v.seek === 'function' && typeof v.getPlayerState === 'function'
                    && typeof v.getCurrentPlayer === 'function');
                if (found && (!playing || found.getCurrentPlayer())) {
                    return found;
                }
            }
        } catch (err) {
            log('could not look for the playback manager', err);
        }
        return null;
    }

    // ---- reloading after an update ----------------------------------------------------------------------
    //
    // An open page keeps running the script it loaded, so after a plugin update (or a settings change) it
    // needs a reload. Each plugin's copy checks for itself, now and then: it fetches its script again
    // (cheap: the server answers 304 while it's unchanged) and compares the build id. Once it's out of date,
    // the page reloads itself at a moment that costs nothing, and puts the video back:
    // - outside the player: when the page comes back on screen (not on the Dashboard, where you may be
    //   changing the very settings that caused it);
    // - in the player: when a new video starts (the next episode), which then starts again after the
    //   reload; or when the page comes back on screen with the video paused, which comes back paused.
    // While a video plays, a notice offers to reload now. One notice, shared by every plugin that uses this,
    // lists the ones that changed.

    const CHECK_EVERY_MS = 10 * 60 * 1000;
    const RECHECK_MS = 60 * 1000;
    const IN_PLAYER_MS = 10000;
    const NOTICE_ID = 'jf-plugins-update';
    const RESTORE_KEY = 'jfPluginsRestore';
    const RESTORE_WITHIN_MS = 2 * 60 * 1000;

    // Banners of the plugins' own that matter more than this notice (they carry Undo or Back): it waits for
    // them. A plugin that has just moved the player (and shows such a banner) also sets
    // window.__jfPluginsHoldReload to a time before which the page shouldn't reload.
    const OTHER_BANNERS = '.tcw-banner.tcw-show';
    const held = () => (window.__jfPluginsHoldReload || 0) > Date.now();

    let outdated = false; // shared by this copy's checks; each plugin's copy has its own

    /**
     * Checks now and then whether the server has a newer version of this script, and reloads the page at the
     * next good moment if so (see above). Also puts back the video that a reload interrupted.
     *
     * @param {string} pluginName The plugin's name, as the notice shows it.
     * @param {(...args: any[]) => void} log Where to log what it finds.
     */
    function watchForUpdates(pluginName, log) {
        restoreAfterReload(log);
        if (!ownSrc || typeof JF_PAGE_BUILD !== 'string') {
            return;
        }
        let lastCheck = 0;

        async function check(force) {
            if (outdated || (!force && Date.now() - lastCheck < RECHECK_MS)) {
                return outdated;
            }
            lastCheck = Date.now();
            try {
                const response = await fetch(ownSrc, { cache: 'no-cache', credentials: 'same-origin' });
                if (!response.ok) {
                    return false; // the server is restarting, or the plugin was removed
                }
                const match = /const JF_PAGE_BUILD = "([0-9a-f]+)"/.exec(await response.text());
                if (match && match[1] !== JF_PAGE_BUILD) {
                    outdated = true;
                    log('a newer version is on the server; the page reloads at the next good moment');
                    addToNotice(pluginName);
                }
            } catch (err) {
                // offline, or the server is restarting: try again later
            }
            return outdated;
        }

        document.addEventListener('visibilitychange', async () => {
            if (document.visibilityState !== 'visible' || !(await check(false))) {
                return;
            }
            const video = playingVideo();
            if (!inPlayer()) {
                if (!/dashboard|configurationpage|plugins/i.test(location.hash)) {
                    reloadPage(log, null);
                }
            } else if (video && video.paused && !held()) {
                reloadPage(log, { paused: true });
            }
        });

        // A new video in the player: the next episode, or something else you picked.
        let lastSrc = null;
        document.addEventListener('playing', (e) => {
            if (!(e.target instanceof HTMLVideoElement) || !inPlayer()) {
                return;
            }
            const src = e.target.currentSrc || e.target.src;
            const started = lastSrc !== null && src !== lastSrc;
            lastSrc = src;
            if (started && outdated && !held()) {
                reloadPage(log, { paused: false });
            } else {
                check(false);
            }
        }, true);
        document.addEventListener('pause', (e) => {
            if (e.target instanceof HTMLVideoElement && inPlayer()) {
                check(false);
            }
        }, true);

        setInterval(() => {
            if (document.visibilityState === 'visible') {
                check(true);
            }
        }, CHECK_EVERY_MS);
        setTimeout(() => check(true), 5000);
    }

    function playingVideo() {
        return document.querySelector('.videoPlayerContainer video') || document.querySelector('video.htmlvideoplayer');
    }

    let reloading = false;

    /**
     * Reloads the page. With a video in the player, remembers what and where (and its audio and subtitle
     * tracks), so the reloaded page can start it again.
     */
    function reloadPage(log, videoState) {
        if (reloading) {
            return;
        }
        reloading = true;
        try {
            const pm = videoState && findPlaybackManager('jf-reload', true, log);
            const state = pm && pm.getPlayerState(pm.getCurrentPlayer());
            const item = state && state.NowPlayingItem;
            if (item && item.Id) {
                const ps = state.PlayState || {};
                sessionStorage.setItem(RESTORE_KEY, JSON.stringify({
                    at: Date.now(),
                    itemId: item.Id,
                    serverId: item.ServerId,
                    ticks: ps.PositionTicks || 0,
                    mediaSourceId: ps.MediaSourceId,
                    audioStreamIndex: ps.AudioStreamIndex,
                    subtitleStreamIndex: ps.SubtitleStreamIndex,
                    paused: videoState.paused,
                }));
                log(`reloading for the update; ${item.Name} comes back at the same spot`);
            } else {
                log('reloading for the update');
            }
        } catch (err) {
            log('could not remember the video before reloading', err);
        }
        // Reload onto the home screen: the player's own address doesn't survive a reload.
        if (sessionStorage.getItem(RESTORE_KEY)) {
            history.replaceState(history.state, '', location.pathname + location.search + '#/home');
        }
        location.reload();
    }

    /** After a reload for an update: starts the video that was playing again, at the same spot. */
    function restoreAfterReload(log) {
        let saved = null;
        try {
            // Every plugin's copy runs this; the first one takes it.
            saved = JSON.parse(sessionStorage.getItem(RESTORE_KEY) || 'null');
            sessionStorage.removeItem(RESTORE_KEY);
        } catch (err) {
            return;
        }
        if (!saved || !saved.itemId || Date.now() - saved.at > RESTORE_WITHIN_MS) {
            return;
        }
        const started = Date.now();
        const tryStart = () => {
            const api = window.ApiClient;
            const ready = api && api.getCurrentUserId && api.getCurrentUserId()
                && document.querySelector('.mainAnimatedPage:not(.hide), .page:not(.hide)');
            const pm = ready && findPlaybackManager('jf-restore', false, log);
            if (!pm) {
                if (Date.now() - started < 20000) {
                    setTimeout(tryStart, 300);
                } else {
                    log('could not start the video again after reloading');
                }
                return;
            }
            log('starting the video again after reloading');
            if (saved.paused) {
                // It was paused: pause it again as soon as it starts (an iPad may not start it at all
                // without a tap, which leaves it paused anyway).
                const pauseOnce = (e) => {
                    if (e.target instanceof HTMLVideoElement) {
                        document.removeEventListener('playing', pauseOnce, true);
                        e.target.pause();
                    }
                };
                document.addEventListener('playing', pauseOnce, true);
                setTimeout(() => document.removeEventListener('playing', pauseOnce, true), 30000);
            }
            pm.play({
                ids: [saved.itemId],
                serverId: saved.serverId || api.serverId(),
                startPositionTicks: Math.round(saved.ticks),
                mediaSourceId: saved.mediaSourceId,
                audioStreamIndex: saved.audioStreamIndex,
                subtitleStreamIndex: saved.subtitleStreamIndex,
            });
        };
        setTimeout(tryStart, 300);
    }

    function inPlayer() {
        return !!document.querySelector('#videoOsdPage:not(.hide)');
    }

    function addToNotice(pluginName) {
        let notice = document.getElementById(NOTICE_ID);
        if (!notice) {
            notice = createNotice();
        }
        const names = (notice.dataset.plugins ? notice.dataset.plugins.split('|') : []).filter((n) => n !== pluginName);
        names.push(pluginName);
        notice.dataset.plugins = names.join('|');
        const list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
        notice.querySelector('.jfp-text').textContent = `${list} ${names.length > 1 ? 'were' : 'was'} updated. `
            + (inPlayer() ? 'The page reloads at the next episode, or reload now.' : 'Reload to use the new version.');
        notice.dataset.dismissed = '';
        showNotice(notice);
    }

    function createNotice() {
        const style = document.createElement('style');
        style.textContent = `
#${NOTICE_ID} { position: fixed; top: max(4.5em, calc(env(safe-area-inset-top) + 3.5em)); left: 50%; z-index: 2147483001;
  transform: translate(-50%, -12px); opacity: 0; transition: opacity .25s, transform .25s; pointer-events: none;
  display: flex; align-items: center; gap: .9em; max-width: min(92vw, 40em); padding: .65em .7em .65em 1.1em;
  border-radius: 14px; background: rgba(20,20,20,.86); color: #fff; box-shadow: 0 4px 18px rgba(0,0,0,.45);
  -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
  font: 500 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
#${NOTICE_ID}.jfp-show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
#${NOTICE_ID} button { flex: none; border: 0; border-radius: 9px; padding: .45em .95em; cursor: pointer;
  font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
#${NOTICE_ID} .jfp-reload { background: #00a4dc; color: #fff; }
#${NOTICE_ID} .jfp-close { background: transparent; color: rgba(255,255,255,.7); padding: .45em .5em; font-size: 18px; }`;
        document.head.appendChild(style);
        const notice = document.createElement('div');
        notice.id = NOTICE_ID;
        notice.setAttribute('role', 'status');
        notice.innerHTML = '<span class="jfp-text"></span><button type="button" class="jfp-reload">Reload</button>'
            + '<button type="button" class="jfp-close" aria-label="Close">✕</button>';
        notice.querySelector('.jfp-reload').addEventListener('click', (e) => {
            e.stopPropagation();
            const video = playingVideo();
            reloadPage(() => {}, inPlayer() ? { paused: !video || video.paused } : null);
        });
        notice.querySelector('.jfp-close').addEventListener('click', (e) => {
            e.stopPropagation();
            notice.dataset.dismissed = '1';
            notice.classList.remove('jfp-show');
        });
        // Over a video it only shows for a moment; it comes back when you leave the player.
        window.addEventListener('hashchange', () => setTimeout(() => {
            if (!inPlayer()) {
                showNotice(notice);
            }
        }, 500));
        return notice;
    }

    function showNotice(notice) {
        if (notice.dataset.dismissed) {
            return;
        }
        clearTimeout(Number(notice.dataset.wait));
        if (document.querySelector(OTHER_BANNERS)) {
            // Same spot as another banner that matters more: wait until it's gone.
            notice.dataset.wait = String(setTimeout(() => showNotice(notice), 1000));
            return;
        }
        // In fullscreen, only the fullscreen element and what's inside it is drawn.
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        const parent = fs && fs !== document.documentElement ? fs : document.body;
        if (notice.parentNode !== parent) {
            parent.appendChild(notice);
        }
        notice.classList.add('jfp-show');
        clearTimeout(Number(notice.dataset.timer));
        if (inPlayer()) {
            notice.dataset.timer = String(setTimeout(() => notice.classList.remove('jfp-show'), IN_PLAYER_MS));
        }
    }

    return { playbackManagerLookup, watchForUpdates };
})();
