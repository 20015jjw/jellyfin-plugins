// Shared helpers for the plugins' page scripts in the Jellyfin web client.
//
// Shared source: each plugin embeds this file and serves it in the same block as its own script, after its
// settings and before the script itself (see Shared/PageScript.cs). So each plugin has its own copy at
// runtime and JF_WEB stays inside that block, out of the page's global scope. JF_PAGE_BUILD, defined in
// front of this file, identifies the copy the page loaded.
const JF_WEB = (function () {
    'use strict';

    // This copy's own address, for looking whether the server has a newer one. Only known while the script
    // first runs.
    const ownSrc = document.currentScript && document.currentScript.src;

    // ---- starting, and swapping in a newer version -------------------------------------------------------
    //
    // An open page keeps running the script it loaded. So that a plugin update (or a settings change) doesn't
    // need a page reload, which would interrupt the video, each copy looks now and then whether the server
    // has another build, and if so adds that script to the page. The new copy waits until the running one has
    // nothing going on, stops it, and starts in its place. Until then, and if it never loads, the old one
    // just keeps running; if it fails to start, the old one is started again.

    const LOOK_EVERY_MS = 10 * 60 * 1000;
    const LOOK_AGAIN_MS = 60 * 1000;
    const LOOK_TIMEOUT_MS = 30 * 1000;

    /**
     * Runs a plugin's script, in place of an older copy of it if the page has one.
     *
     * Everything the script leaves in the page has to go through the object it's given, or be undone in
     * onStop, so that it can be replaced:
     * - on(target, type, listener, options): addEventListener
     * - observe(target, options, callback): a MutationObserver
     * - every(ms, fn): setInterval
     * - onStop(fn): anything else to undo
     * - busy(fn): fn says whether something is under way that a swap would break off
     * - state: an object handed on to the next copy
     *
     * @param {string} name The plugin's name.
     * @param {string} version Its version.
     * @param {(life: any) => void} main The script.
     */
    function start(name, version, main) {
        const all = window.__jfPluginScripts || (window.__jfPluginScripts = {});
        // running: the copy that's running. wanted: the build the server had at the last look. failed: a build
        // that couldn't start.
        const plugin = all[name] || (all[name] = { running: null, wanted: JF_PAGE_BUILD, failed: null });
        const log = (...args) => console.info(`[${name}]`, ...args);

        let waiting = false;
        const begin = () => {
            const old = plugin.running;
            if (old && old.build === JF_PAGE_BUILD) {
                return; // already running (the tag is in the page twice)
            }
            if (plugin.wanted !== JF_PAGE_BUILD) {
                log(`${version} (build ${JF_PAGE_BUILD}) not started: the server has another build by now`);
                return;
            }
            if (old && old.isBusy()) {
                if (!waiting) {
                    waiting = true;
                    log(`${version} (build ${JF_PAGE_BUILD}) is loaded; waiting for the running copy to finish what it's doing`);
                }
                setTimeout(begin, 500);
                return;
            }
            if (old) {
                old.stop();
            }
            try {
                run((old && old.state) || {});
                if (old && old.version !== version) {
                    log(`updated in place: ${old.version} to ${version}`);
                    toast({ key: 'updated-' + name, text: `${name} updated to ${version}`, durationMs: 4000 });
                } else if (old) {
                    log(`updated in place: new settings (${version}, build ${JF_PAGE_BUILD})`);
                }
            } catch (err) {
                log(`${version} could not start` + (old ? `; going back to ${old.version}` : ''), err);
                plugin.failed = JF_PAGE_BUILD;
                plugin.running.stop();
                if (old) {
                    old.run(old.state);
                }
            }
        };

        const run = (state) => {
            const cleanups = [];
            const busyChecks = [];
            const life = {
                state,
                on(target, type, listener, options) {
                    target.addEventListener(type, listener, options);
                    cleanups.push(() => target.removeEventListener(type, listener, options));
                },
                observe(target, options, callback) {
                    const observer = new MutationObserver(callback);
                    observer.observe(target, options);
                    cleanups.push(() => observer.disconnect());
                },
                every(ms, fn) {
                    const timer = setInterval(fn, ms);
                    cleanups.push(() => clearInterval(timer));
                },
                onStop: (fn) => cleanups.push(fn),
                busy: (fn) => busyChecks.push(fn),
            };
            plugin.running = {
                build: JF_PAGE_BUILD,
                version,
                state,
                run,
                isBusy: () => busyChecks.some((fn) => fn()),
                stop() {
                    cleanups.splice(0).forEach((fn) => {
                        try {
                            fn();
                        } catch (err) {
                            log('could not clean up', err);
                        }
                    });
                },
            };
            lookForUpdates(plugin, life, log);
            main(life);
        };
        begin();
    }

    function lookForUpdates(plugin, life, log) {
        if (!ownSrc) {
            return;
        }
        let lastLook = 0;
        let loading = false;

        async function look() {
            if (loading || document.visibilityState !== 'visible' || Date.now() - lastLook < LOOK_AGAIN_MS) {
                return;
            }
            lastLook = Date.now();
            loading = true;
            // A request that hangs (the server going down, the device asleep) mustn't end the looking.
            const giveUp = new AbortController();
            const timer = setTimeout(() => giveUp.abort(), LOOK_TIMEOUT_MS);
            try {
                // Cheap: the server answers 304 while it's unchanged.
                const response = await fetch(ownSrc, { cache: 'no-cache', signal: giveUp.signal });
                const found = response.ok && /const JF_PAGE_BUILD = "([0-9a-f]+)"/.exec(await response.text());
                if (found) {
                    plugin.wanted = found[1];
                }
                if (found && found[1] !== JF_PAGE_BUILD && found[1] !== plugin.failed) {
                    log(`the server has another build (${found[1]}, this is ${JF_PAGE_BUILD}); loading it`);
                    const url = new URL(ownSrc);
                    url.searchParams.set('build', found[1]);
                    const script = document.createElement('script');
                    script.src = url.href;
                    // From here on it's up to the new copy; if it didn't load, a later look tries again.
                    script.onload = () => script.remove();
                    script.onerror = () => {
                        log('could not load it; this copy keeps running, and looks again later');
                        script.remove();
                    };
                    document.head.appendChild(script);
                }
            } catch (err) {
                // Offline, or the server is restarting.
                log('could not look for an update; will try again', String(err));
            } finally {
                clearTimeout(timer);
                loading = false;
            }
        }

        life.on(document, 'visibilitychange', look);
        life.every(LOOK_EVERY_MS, look);
    }

    // ---- the web client's playback manager ----------------------------------------------------------------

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

    // ---- toasts ------------------------------------------------------------------------------------------
    //
    // Every plugin's messages go in one stack at the top of the page, so they never cover each other. Each
    // shows straight away, below the ones already there, so an Undo or Back never waits behind another
    // message; a message with the same key replaces the earlier one.

    /**
     * Shows a toast.
     *
     * @param {object} t What to show.
     * @param {string} t.key Replaces the toast with the same key, if one is showing.
     * @param {string} t.text The message.
     * @param {string} [t.actionLabel] Its button, such as "Undo". Without one it only says something: it has no
     *     buttons at all, and clicks and touches go through it.
     * @param {() => void} [t.action] What the button does; the toast closes first.
     * @param {number} t.durationMs How long it stays.
     */
    function toast(t) {
        // The stack is found in the page, not kept here: another plugin's copy may have made it.
        let stack = document.querySelector('.jfp-toasts');
        if (!stack) {
            stack = document.createElement('div');
            stack.className = 'jfp-toasts';
            stack.innerHTML = `<style>
.jfp-toasts { position: fixed; top: max(4.5em, calc(env(safe-area-inset-top) + 3.5em)); left: 50%; z-index: 2147483002;
  transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: .5em;
  width: max-content; max-width: min(92vw, 40em); pointer-events: none; }
.jfp-toast { display: flex; align-items: center; gap: .9em; padding: .65em .7em .65em 1.1em;
  border-radius: 14px; background: rgba(20,20,20,.86); color: #fff; box-shadow: 0 4px 18px rgba(0,0,0,.45);
  -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
  font: 500 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  opacity: 0; transform: translateY(-12px); transition: opacity .25s, transform .25s; pointer-events: none; }
.jfp-toast.jfp-show { opacity: 1; transform: none; pointer-events: auto; }
.jfp-toast.jfp-notice { padding-right: 1.1em; pointer-events: none; }
.jfp-toast button { flex: none; border: 0; border-radius: 9px; padding: .45em .95em; cursor: pointer;
  font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.jfp-toast .jfp-action { background: #00a4dc; color: #fff; }
.jfp-toast .jfp-close { background: transparent; color: rgba(255,255,255,.7); padding: .45em .5em; font-size: 18px; }
</style>`;
        }
        // In fullscreen, only the fullscreen element and what's inside it is drawn.
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        const parent = fs && fs !== document.documentElement ? fs : document.body;
        if (stack.parentNode !== parent) {
            parent.appendChild(stack);
        }
        stack.querySelectorAll('.jfp-toast').forEach((other) => {
            if (other.dataset.key === t.key) {
                other.remove();
            }
        });

        const el = document.createElement('div');
        el.className = 'jfp-toast';
        el.dataset.key = t.key;
        el.setAttribute('role', 'status');
        el.innerHTML = '<span class="jfp-text"></span>';
        el.querySelector('.jfp-text').textContent = t.text;
        const close = () => {
            el.classList.remove('jfp-show');
            setTimeout(() => el.remove(), 300);
        };
        const addButton = (className, label, onClick) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = className;
            button.textContent = label;
            button.addEventListener('click', (e) => {
                e.stopPropagation();
                close();
                onClick();
            }, { once: true });
            el.append(button);
            return button;
        };
        if (t.actionLabel) {
            addButton('jfp-action', t.actionLabel, t.action);
            addButton('jfp-close', '✕', () => {}).setAttribute('aria-label', 'Close');
        } else {
            el.classList.add('jfp-notice');
        }
        stack.appendChild(el);
        void el.offsetWidth; // it starts hidden, so it slides in
        el.classList.add('jfp-show');
        setTimeout(close, t.durationMs);
    }

    /** Whether the toast with this key is showing. */
    function toastShowing(key) {
        return [...document.querySelectorAll('.jfp-toast.jfp-show')].some((el) => el.dataset.key === key);
    }

    return { start, playbackManagerLookup, toast, toastShowing };
})();
