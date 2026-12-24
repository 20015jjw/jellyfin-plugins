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
            manager = null;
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
                log('could not look for the playback manager', err);
            }
            log(manager ? 'using the playback manager' : 'playback manager not found; using fallbacks');
            return manager;
        };
    }

    // ---- telling you to reload after an update ------------------------------------------------------------
    //
    // An open page keeps running the script it loaded, so after a plugin update (or a settings change) it
    // needs a reload. Each plugin's copy checks for itself, now and then: it fetches its script again
    // (cheap: the server answers 304 while it's unchanged) and compares the build id. One notice, shared by
    // every plugin that uses this, lists the ones that changed.

    const CHECK_EVERY_MS = 10 * 60 * 1000;
    const IN_PLAYER_MS = 10000;
    const NOTICE_ID = 'jf-plugins-update';

    /**
     * Checks now and then whether the server has a newer version of this script, and if so shows a notice
     * with a Reload button: when the page comes back on screen (at most once a minute), every 10 minutes
     * while it's on screen, and on start.
     *
     * @param {string} pluginName The plugin's name, as the notice shows it.
     * @param {(...args: any[]) => void} log Where to log what it finds.
     */
    function watchForUpdates(pluginName, log) {
        if (!ownSrc || typeof JF_PAGE_BUILD !== 'string') {
            return;
        }
        let lastCheck = 0;
        let found = false;

        async function check(force) {
            if (found || (!force && Date.now() - lastCheck < 60 * 1000)) {
                return;
            }
            lastCheck = Date.now();
            try {
                const response = await fetch(ownSrc, { cache: 'no-cache', credentials: 'same-origin' });
                if (!response.ok) {
                    return; // the server is restarting, or the plugin was removed
                }
                const match = /const JF_PAGE_BUILD = "([0-9a-f]+)"/.exec(await response.text());
                if (match && match[1] !== JF_PAGE_BUILD) {
                    found = true;
                    log('a newer version is on the server; reload the page to use it');
                    addToNotice(pluginName);
                }
            } catch (err) {
                // offline, or the server is restarting: try again later
            }
        }

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                check(false);
            }
        });
        setInterval(() => {
            if (document.visibilityState === 'visible') {
                check(true);
            }
        }, CHECK_EVERY_MS);
        setTimeout(() => check(true), 5000);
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
        notice.querySelector('.jfp-text').textContent = `${list} ${names.length > 1 ? 'were' : 'was'} updated. Reload to use the new version.`;
        notice.dataset.dismissed = '';
        showNotice(notice);
    }

    function createNotice() {
        const style = document.createElement('style');
        style.textContent = `
#${NOTICE_ID} { position: fixed; top: max(4.5em, calc(env(safe-area-inset-top) + 3.5em)); left: 50%; z-index: 2147483003;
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
            location.reload();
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
