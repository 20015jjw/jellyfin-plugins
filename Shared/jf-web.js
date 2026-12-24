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

    // State shared by every plugin's copy of this file (one toast stack, one update notice, one set of reload
    // holds), whatever version of this file each copy is: one plugin may be updated before the other. So its
    // fields may be added, but never removed or changed in meaning, and toasts.show/hide keep their
    // signature. Each copy fills in the fields it knows that are still missing.
    const shared = window.__jfPluginsShared || (window.__jfPluginsShared = {});
    const defaults = {
        toasts: null, updated: [], updateDismissed: false, updateHooked: false,
        holds: [], reloading: false, forced: false, restoredPausedAt: 0, restoredToken: null, noRestore: [], copies: [],
    };
    Object.keys(defaults).forEach((k) => {
        if (!(k in shared)) {
            shared[k] = defaults[k];
        }
    });
    const reloads = shared;

    // When you last tapped, clicked or pressed a key: a video that starts right after is your doing.
    let lastUserInput = 0;
    ['pointerdown', 'keydown', 'wheel', 'touchmove'].forEach((type) => document.addEventListener(type, () => {
        lastUserInput = Date.now();
    }, true));
    const userActedSince = (time) => lastUserInput >= time;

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
            manager = findPlaybackManager(tag, true, log, true);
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
     * @param {boolean} [force] Scan now even if a scan failed in the last few seconds.
     * @returns {any} The playback manager, or null.
     */
    function findPlaybackManager(tag, playing, log, force) {
        const modules = playbackManagerModules(tag, log, force);
        for (const id of (modules && modules.ids) || []) {
            try {
                // webpack keeps one instance of each module, so this is the page's own one.
                const found = Object.values(modules.req(id) || {}).find((v) => v && typeof v.play === 'function'
                    && typeof v.seek === 'function' && typeof v.getPlayerState === 'function'
                    && typeof v.getCurrentPlayer === 'function');
                if (found && (!playing || found.getCurrentPlayer())) {
                    return found;
                }
            } catch (err) {
                log('could not look for the playback manager', err);
            }
        }
        return null;
    }

    let pmModules = null; // { req, ids } once found
    let lastScan = 0;
    let webpackRequire = null;

    /**
     * The webpack modules that could hold the playback manager. Finding them means reading the source of every
     * module in the page, so it's done once when it works, and at most every 5 seconds while it doesn't (the
     * module may be in a part of the web client that hasn't loaded yet).
     */
    function playbackManagerModules(tag, log, force) {
        if (pmModules || (!force && Date.now() - lastScan < 5000)) {
            return pmModules;
        }
        lastScan = Date.now();
        try {
            const chunk = Object.keys(window).filter((k) => k.startsWith('webpackChunk')).map((k) => window[k])
                .find((c) => c && typeof c.push === 'function');
            let req = null;
            if (chunk) {
                chunk.push([[Symbol(tag)], {}, (r) => {
                    req = r;
                }]);
            }
            const ids = Object.keys((req && req.m) || {}).filter((id) => {
                const src = String(req.m[id]);
                return src.includes('seekPercent') && src.includes('getCurrentPlayer') && src.includes('toggleFullscreen');
            });
            webpackRequire = req || webpackRequire;
            if (ids.length) {
                pmModules = { req, ids };
            }
        } catch (err) {
            log('could not look for the playback manager', err);
        }
        return pmModules;
    }

    let syncPlay = null; // the web client's plugin manager, once found
    let syncPlayTried = 0;

    /**
     * Whether this page is in a SyncPlay group (watching together). Asked of the web client's plugin manager,
     * found among its modules like the playback manager (looked for again at most every 5 seconds until
     * found). Null when it can't tell: callers about to reload treat that as yes.
     *
     * @returns {boolean | null} Whether it is.
     */
    function inSyncPlayGroup() {
        try {
            if (!syncPlay && Date.now() - syncPlayTried > 5000) {
                syncPlayTried = Date.now();
                const req = webpackRequire || (playbackManagerModules('jf-syncplay', () => {}, true) && webpackRequire);
                for (const id of Object.keys((req && req.m) || {})) {
                    const src = String(req.m[id]);
                    if (!src.includes('firstOfType') || !src.includes('loadPlugin')) {
                        continue;
                    }
                    const plugins = Object.values(req(id) || {}).find((v) => v && typeof v.firstOfType === 'function');
                    if (plugins) {
                        syncPlay = plugins;
                        break;
                    }
                }
            }
            const plugin = syncPlay && syncPlay.firstOfType('syncplay');
            const manager = plugin && plugin.instance && plugin.instance.Manager;
            if (!manager || typeof manager.isSyncPlayEnabled !== 'function') {
                return null;
            }
            return !!manager.isSyncPlayEnabled();
        } catch (err) {
            return null;
        }
    }

    // ---- reloading after an update ----------------------------------------------------------------------
    //
    // An open page keeps running the script it loaded, so after a plugin update (or a settings change) it
    // needs a reload. Each plugin's copy checks for itself, now and then: it fetches its script again
    // (cheap: the server answers 304 while it's unchanged) and compares the build id. Once it's out of date,
    // the page reloads itself at a moment that costs nothing, and puts the video back:
    // - outside the player: when the page comes back on screen, on a page with nothing to lose (home, a
    //   library or a show page; no dialog open, nothing being typed, no music playing);
    // - in the player: when a new video starts (the next episode), which then starts again after the
    //   reload, with the rest of the queue; or when the page comes back on screen with the video paused,
    //   which comes back paused.
    // While a video plays, a toast offers to reload now. One toast, shared by every plugin that uses this,
    // lists the ones that changed.

    const CHECK_EVERY_MS = 10 * 60 * 1000;
    const RECHECK_MS = 60 * 1000;
    const IN_PLAYER_MS = 10000;
    const UPDATE_TOAST = 'jf-plugins-update';
    const RESTORE_KEY = 'jfPluginsRestore';
    const RESTORE_WITHIN_MS = 2 * 60 * 1000;

    /**
     * Keeps the page from reloading for an update for a while: a plugin calls this while it checks something
     * a reload would cut short, and when it has just moved the player and shows a toast about it (with Undo
     * or Back), which a reload would wipe out.
     *
     * @param {number} ms For how long, at most.
     * @returns {() => void} Ends this hold early (when the check is done).
     */
    function holdReload(ms) {
        const hold = { until: Date.now() + ms };
        reloads.holds = reloads.holds.filter((h) => h.until > Date.now()).concat(hold);
        return () => {
            hold.until = 0;
        };
    }

    // A page may still run Tidy Continue Watching 1.4.2.0 or older (one plugin updated, not the other), whose
    // own banner, with its Undo or Back, doesn't hold reloads off by itself.
    const held = () => reloads.holds.some((h) => h.until > Date.now()) || !!document.querySelector('.tcw-banner.tcw-show');

    /**
     * Whether the video that just started is a paused one coming back after an update reload, rather than one
     * you started: then a plugin shouldn't treat it as a fresh start (and, say, move on to another episode).
     * Says so once.
     *
     * @returns {boolean} Whether it is.
     */
    function quietStart() {
        const at = reloads.restoredPausedAt;
        const quiet = at > 0 && Date.now() - at < 3 * 60 * 1000 && !userActedSince(at);
        reloads.restoredPausedAt = 0;
        return quiet;
    }

    /** Waits until nothing holds reloads off, up to maxMs; says whether that happened. */
    async function whenNotHeld(maxMs) {
        const until = Date.now() + maxMs;
        while (held()) {
            if (Date.now() > until) {
                return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return true;
    }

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
        // Turned off, this plugin's script won't be on the reloaded page to start the video again, and whether
        // another plugin's will be can't be known for sure (it may be going too): then no reload in the player.
        let turnedOff = false;
        const canRestore = () => !turnedOff;

        /** Looks at the server again now, even if this copy already knows it's out of date. */
        async function lookAgain() {
            if (!checking) {
                checking = fetchBuild().finally(() => {
                    checking = null;
                });
            }
            await checking;
            // Only on a fresh answer: a server that can't be reached (restarting) is no place to reload into.
            return lastAnswered && outdated;
        }

        /**
         * Right before reloading in the player by itself: what's playing must be something that can be started
         * again at the same spot (not live TV), not in a SyncPlay group, picture in picture or AirPlay, and the
         * server must still say so (the plugin may have been turned off or removed, or its settings changed
         * back, since).
         */
        async function okToReloadPlayer(pm) {
            const state = pm && pm.getCurrentPlayer() && pm.getPlayerState(pm.getCurrentPlayer());
            const item = state && state.NowPlayingItem;
            if (!item || item.Type === 'TvChannel' || !item.RunTimeTicks || inSyncPlayGroup() !== false) {
                return false;
            }
            // Picture in picture or AirPlay would end, and only a tap can start them again.
            const video = playingVideo();
            if (document.pictureInPictureElement || (video && (video.webkitPresentationMode === 'picture-in-picture'
                || video.webkitCurrentPlaybackTargetIsWireless))) {
                return false;
            }
            return (await lookAgain()) && canRestore();
        }
        if (!shared.copies.includes(pluginName)) {
            shared.copies.push(pluginName);
        }

        let checking = null; // a check under way, which callers in the meantime wait for

        function check(force) {
            if (checking) {
                return checking;
            }
            // Once out of date, there's little more to find: only the regular (forced) checks, and while the
            // plugin is turned off (it may be turned back on), ask again, in case it went back to this page's build.
            if ((outdated && !turnedOff && !force) || (!force && Date.now() - lastCheck < RECHECK_MS)) {
                return Promise.resolve(outdated);
            }
            lastCheck = Date.now();
            checking = fetchBuild().finally(() => {
                checking = null;
            });
            return checking;
        }

        let lastAnswered = false; // whether the last fetch got an answer from the server

        async function fetchBuild() {
            lastAnswered = false;
            try {
                const response = await fetch(ownSrc, { cache: 'no-cache', credentials: 'same-origin' });
                if (response.status === 404) {
                    // Uninstalled: the page should drop this copy, but like a turned-off plugin it won't be on the
                    // reloaded page to start the video again.
                    const wasGone = turnedOff;
                    turnedOff = true;
                    setNoRestore(pluginName, true);
                    if (!outdated) {
                        outdated = true;
                        log('this plugin is gone from the server; the page reloads at the next good moment');
                        addToNotice(pluginName);
                    } else if (!wasGone) {
                        showUpdateToast(); // its wording depends on it
                    }
                    lastAnswered = true;
                    return outdated;
                }
                if (!response.ok) {
                    return outdated; // the server is restarting
                }
                const text = await response.text();
                lastAnswered = true;
                const match = /const JF_PAGE_BUILD = "([0-9a-f]+)"/.exec(text);
                // A version from before build ids (a downgrade) is different too; anything else without one (a
                // proxy's login page, say) tells nothing.
                const older = !match && /^\{\nconst [A-Z_]+_CONFIG = /.test(text)
                    && /javascript/i.test(response.headers.get('Content-Type') || '');
                if (older) {
                    // Its script can't start the video again after a reload, like a removed plugin's.
                    turnedOff = true;
                    setNoRestore(pluginName, true);
                    if (!outdated) {
                        outdated = true;
                        log('the server has an older version of this plugin; the page reloads at the next good moment');
                        addToNotice(pluginName);
                    }
                    return outdated;
                }
                const wasOff = turnedOff;
                if (match) {
                    // Turned off: the reloaded page won't have this plugin's script (see restoreAfterReload). Turned
                    // back on, the build may be the page's own again.
                    const differs = match[1] !== JF_PAGE_BUILD;
                    turnedOff = differs && /"enabled"\s*:\s*false/i.test(text.split('\n', 2)[1] || '');
                    setNoRestore(pluginName, turnedOff);
                }
                if (match && match[1] !== JF_PAGE_BUILD && !outdated) {
                    outdated = true;
                    log('a newer version is on the server; the page reloads at the next good moment');
                    addToNotice(pluginName);
                } else if (match && match[1] === JF_PAGE_BUILD && outdated) {
                    // Turned off and back on, settings as they were: this page is up to date after all.
                    outdated = false;
                    log('the server has this page\'s version again; no reload needed');
                    removeFromNotice(pluginName);
                } else if (outdated && turnedOff !== wasOff) {
                    showUpdateToast(); // its wording depends on it
                }
            } catch (err) {
                // offline, or the server is restarting: try again later
            }
            return outdated;
        }

        // Looked for until found while a video plays, and then kept (it's how a new video is told from a new
        // stream of the same one, and how the video is remembered across the reload).
        let manager = null;
        const playbackManager = () => {
            if (!manager) {
                manager = findPlaybackManager('jf-update', true, () => {});
            }
            return manager && manager.getCurrentPlayer() ? manager : null;
        };

        document.addEventListener('visibilitychange', async () => {
            if (document.visibilityState !== 'visible') {
                return;
            }
            const visibleAt = Date.now();
            // A start missed while hidden counts for this return to the tab only.
            const missed = missedItem;
            missedItem = null;
            if (!(await check(false))) {
                return;
            }
            if (!inPlayer()) {
                // A second look a moment later: you may have just tapped Play, or started typing.
                if (nothingToLose()) {
                    const lookedAt = Date.now();
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    const stillFine = () => document.visibilityState === 'visible' && !inPlayer() && nothingToLose()
                        && !userActedSince(lookedAt);
                    // And again after asking the server, which takes a moment of its own.
                    if (stillFine() && await lookAgain() && stillFine()) {
                        reloadPage(log, null);
                    }
                }
                return;
            }
            // The other plugins' own checks for a tab that's back go first: they hold reloads off while they run
            // (Tidy Continue Watching moving a paused player to where another device got to), and for a while
            // after moving it. If they're still holding after that, the reload waits for the next episode.
            await new Promise((resolve) => setTimeout(resolve, 500));
            if (!(await whenNotHeld(5000))) {
                return;
            }
            const video = playingVideo();
            const pm = playbackManager() || findPlaybackManager('jf-update', true, () => {}, true);
            if (document.visibilityState !== 'visible' || !inPlayer() || !video || held() || !pm || !pm.getCurrentPlayer()
                || !canRestore()) {
                return;
            }
            // Paused, or a new video that started while the tab was hidden and is still near its start (a reload
            // costs a few seconds of it, not more).
            const state = pm.getPlayerState(pm.getCurrentPlayer());
            const position = ((state && state.PlayState && state.PlayState.PositionTicks) || 0) / 1e7;
            const missedStart = missed !== null && missed === currentItem() && position < 90;
            // Not near the end: stopping there would mark it played and clear its resume point.
            const runtime = ((state && state.NowPlayingItem && state.NowPlayingItem.RunTimeTicks) || 0) / 1e7;
            const nearEnd = runtime > 0 && position > runtime * 0.9;
            if ((video.paused || missedStart) && !nearEnd && await okToReloadPlayer(pm)
                && !userActedSince(visibleAt) && document.visibilityState === 'visible' && inPlayer()) {
                reloadPage(log, { paused: video.paused, pm });
            }
        });

        // A new video in the player: the next episode, or something else you picked. A new stream address is
        // the first sign, but it also changes with another audio track, quality or subtitle burn-in, so it's
        // the item that tells: the playback manager's, which may only change a moment after the stream starts.
        let lastItem = null;
        let lastSrc = null;
        let missedItem = null; // a new video that started while the tab was hidden
        const currentItem = () => {
            const pm = playbackManager();
            const state = pm && pm.getPlayerState(pm.getCurrentPlayer());
            return state && state.NowPlayingItem ? state.NowPlayingItem.Id : null;
        };
        document.addEventListener('playing', (e) => {
            if (!(e.target instanceof HTMLVideoElement)) {
                return;
            }
            const src = e.target.currentSrc || e.target.src;
            if (!inPlayer()) {
                // Before the player page shows: note what's playing, so it isn't taken for new later.
                lastSrc = src;
                lastItem = currentItem() || lastItem;
                return;
            }
            const newStream = src !== lastSrc;
            const firstStream = lastSrc === null;
            lastSrc = src;
            if (!newStream) {
                lastItem = currentItem() || lastItem; // in case it showed up late when the stream started
                check(false);
                return;
            }
            const before = lastItem;
            const streamAt = Date.now();
            (async () => {
                let itemId = currentItem();
                for (let i = 0; i < 8 && (itemId === null || itemId === before); i++) {
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    itemId = currentItem();
                }
                if (itemId) {
                    lastItem = itemId;
                }
                // The first video since the page loaded counts too (the update may have been found while you browsed).
                // Otherwise, if the previous item was never known, there's no telling a new video from a new
                // stream of the same one: leave it.
                if (itemId === null || itemId === before || (before === null && !firstStream) || !outdated) {
                    check(false);
                    return;
                }
                // The other plugins' checks for a new video go first (Tidy Continue Watching may move on to
                // another episode, and then holds reloads off while its Back is up). Their own listeners for this
                // event may not have run yet, so give them a moment to put their holds in place.
                await new Promise((resolve) => setTimeout(resolve, 300));
                // Not in a tab you're not looking at (sound playing in the background): a reloaded page there
                // usually may not start sound again. Coming back to the tab is the next chance.
                if (document.visibilityState !== 'visible') {
                    missedItem = itemId;
                    return;
                }
                if (await whenNotHeld(5000) && lastItem === itemId && inPlayer() && currentItem() === itemId
                    && document.visibilityState === 'visible') {
                    const video = playingVideo();
                    const pm = playbackManager() || findPlaybackManager('jf-update', true, () => {}, true);
                    // Not while you're using the player (Skip Intro, a menu, a scrub): leave it for later.
                    if (pm && canRestore() && !userActedSince(streamAt) && await okToReloadPlayer(pm)
                        && currentItem() === itemId && !userActedSince(streamAt) && document.visibilityState === 'visible') {
                        reloadPage(log, { paused: video ? video.paused : false, pm });
                    }
                }
            })();
        }, true);
        document.addEventListener('pause', (e) => {
            if (e.target instanceof HTMLVideoElement && inPlayer()) {
                lastItem = currentItem() || lastItem;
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

    /**
     * Whether a reload outside the player would lose anything: only on pages that are just browsing (home,
     * libraries, a show's page), with no dialog open (such as the metadata editor), nothing being typed and
     * no music or other media loaded.
     */
    function nothingToLose() {
        if (held()) {
            return false; // a message with Undo or Back is up
        }
        if (location.hash && !/^#\/(home|details|tv|movies|music|list|livetv|homevideos|favorites)(\.html)?([?&]|$)/i.test(location.hash)) {
            return false;
        }
        if ([...document.querySelectorAll('audio, video')].some((m) => !m.paused
            || (m.currentSrc && m.networkState === HTMLMediaElement.NETWORK_LOADING))
            || document.querySelector('.nowPlayingBar:not(.nowPlayingBar-hidden)')) {
            return false;
        }
        if (document.querySelector('.dialogContainer .dialog')) {
            return false;
        }
        const focused = document.activeElement;
        return !(focused && focused.matches && focused.matches('input, textarea, select, [contenteditable="true"]'));
    }

    const within = (promise, ms) => Promise.race([Promise.resolve(promise), new Promise((resolve) => setTimeout(resolve, ms))]);

    /**
     * Reloads the page. With a video in the player, first remembers what and where (with its audio and
     * subtitle tracks and the rest of its queue) so the reloaded page can start it again, and stops it, so the
     * server saves the exact spot and ends its transcode.
     *
     * @param {(...args: any[]) => void} log Where to log.
     * @param {{ paused: boolean, pm: any } | null} video The video in the player, if any.
     * @param {boolean} [force] You asked for it (the Reload button): don't let holds stop it.
     */
    async function reloadPage(log, video, force) {
        if (force) {
            reloads.forced = true; // remembered, in case an automatic attempt under way gives up
        }
        if (reloads.reloading) {
            return; // another plugin's copy is already on it
        }
        reloads.reloading = true;
        const forced = () => force || reloads.forced;
        try {
            const pm = video && video.pm;
            const player = pm && pm.getCurrentPlayer();
            const state = player && pm.getPlayerState(player);
            const item = state && state.NowPlayingItem;
            if (item && item.Id) {
                const ps = state.PlayState || {};
                // The queue comes back as it was (a show's episodes, a playlist, shuffle, a selection), as much of
                // it as fits.
                let ids = [item.Id];
                let startIndex = 0;
                try {
                    const playlist = (await within(pm.getPlaylist(player), 1000)) || [];
                    // Right as the next item starts, the reported index can still be the previous one's: find
                    // the item itself, from the reported index on first (a queue can hold an item twice).
                    const reported = Math.max(0, pm.getCurrentPlaylistIndex(player) || 0);
                    let index = playlist.findIndex((i, n) => n >= reported && i.Id === item.Id);
                    if (index < 0) {
                        index = playlist.findIndex((i) => i.Id === item.Id);
                    }
                    if (playlist.length > 1 && index >= 0) {
                        // Not the whole of a very long queue: the ids go in the address of the request that fetches
                        // them. 100 ahead is as many as the web client queues for a show by itself. And no item
                        // twice: the server returns each only once, which would shift the start onto another.
                        const ahead = [...new Set(playlist.slice(index, index + 101).map((i) => i.Id))];
                        const behind = [...new Set(playlist.slice(Math.max(0, index - 10), index).map((i) => i.Id))]
                            .filter((id) => !ahead.includes(id));
                        ids = behind.concat(ahead);
                        startIndex = behind.length;
                    }
                } catch (err) {
                    log('could not read the queue; only this item comes back', err);
                }
                // The video may have moved on while the queue was read.
                let latest = ps;
                try {
                    const fresh = pm.getCurrentPlayer() && pm.getPlayerState(pm.getCurrentPlayer());
                    if (fresh && fresh.NowPlayingItem && fresh.NowPlayingItem.Id === item.Id && fresh.PlayState) {
                        latest = fresh.PlayState;
                    }
                } catch (err) {
                    // keep the first reading
                }
                const record = JSON.stringify({
                    at: Date.now(),
                    ids,
                    startIndex,
                    itemId: item.Id,
                    serverId: item.ServerId,
                    ticks: latest.PositionTicks || 0,
                    mediaSourceId: latest.MediaSourceId,
                    audioStreamIndex: latest.AudioStreamIndex,
                    subtitleStreamIndex: latest.SubtitleStreamIndex,
                    paused: video.paused,
                });
                try {
                    sessionStorage.setItem(RESTORE_KEY, record);
                } catch (err) {
                    if (!forced()) {
                        // Reloading now would lose the video: wait for a moment outside the player instead.
                        log('could not remember the video, so not reloading in the player', err);
                        reloads.reloading = false;
                        return;
                    }
                }
                if (held() && !forced()) {
                    // Something started holding reloads off while the queue was read: not now after all.
                    sessionStorage.removeItem(RESTORE_KEY);
                    reloads.reloading = false;
                    return;
                }
                log(`reloading for the update; ${item.Name} comes back at the same spot`
                    + (ids.length > 1 ? `, in its queue of ${ids.length}` : ''));
                try {
                    await within(pm.stop(player), 2000);
                    // The web client sends its stop report to the server after the player is down, without
                    // waiting for it; a reload straight away could cut that request off.
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                } catch (err) {
                    // reload anyway; the server ends the old playback on its own
                }
            } else if (video && !forced()) {
                // In the player, but what's playing can't be read just now: reloading would lose it.
                reloads.reloading = false;
                return;
            } else {
                log('reloading for the update');
            }
        } catch (err) {
            log('could not remember the video before reloading', err);
            if (video && !forced()) {
                reloads.reloading = false; // reloading now would lose it
                return;
            }
        }
        try {
            // Reload onto the home screen: the player's own address doesn't survive a reload.
            if (inPlayer() || sessionStorage.getItem(RESTORE_KEY)) {
                history.replaceState(history.state, '', location.pathname + location.search + '#/home');
            }
        } catch (err) {
            // storage or history blocked: reload where we are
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
        if (!saved || !saved.ids || !saved.ids.length || Date.now() - saved.at > RESTORE_WITHIN_MS) {
            return;
        }
        const started = Date.now();
        let lastForcedScan = 0;
        const tryStart = () => {
            const api = window.ApiClient;
            const ready = api && api.getCurrentUserId && api.getCurrentUserId()
                && document.querySelector('.mainAnimatedPage:not(.hide), .page:not(.hide)');
            // A fresh scan at most every 2 seconds (each reads every module's source).
            const force = Date.now() - lastForcedScan > 2000;
            if (force) {
                lastForcedScan = Date.now();
            }
            const pm = ready && findPlaybackManager('jf-restore', false, log, force);
            if (!pm) {
                if (Date.now() - started < 20000) {
                    setTimeout(tryStart, 300);
                } else {
                    log('could not start the video again after reloading');
                    toast({ key: UPDATE_TOAST, text: "Reloaded for a plugin update, but the video couldn't be started again.", durationMs: 10000 });
                }
                return;
            }
            log('starting the video again after reloading');
            const armPaused = () => {
                // It was paused: pause it again as soon as it starts (an iPad may not start it at all
                // without a tap, which leaves it paused anyway).
                // Only the restart's own attempt to play is paused again: it begins with a 'play' event soon
                // after (the stream may still take a while to start). If the browser refuses it (an iPad), or
                // the first play comes later or from you (a tap, Control Center, a remote), nothing is paused.
                const restoredAt = Date.now();
                const token = {};
                let ownAttempt = false;
                const disarm = () => {
                    document.removeEventListener('play', onPlay, true);
                    document.removeEventListener('playing', onPlaying, true);
                    document.removeEventListener('pause', onPause, true);
                    if (reloads.restoredToken === token) {
                        reloads.restoredPausedAt = 0;
                    }
                };
                const onPlay = (e) => {
                    if (!(e.target instanceof HTMLVideoElement) || e.target !== playingVideo()) {
                        return;
                    }
                    document.removeEventListener('play', onPlay, true);
                    ownAttempt = Date.now() - restoredAt < 20000 && !userActedSince(restoredAt);
                    if (!ownAttempt) {
                        disarm();
                    }
                };
                const onPlaying = (e) => {
                    if (e.target instanceof HTMLVideoElement && e.target === playingVideo()) {
                        if (ownAttempt && !userActedSince(restoredAt)) {
                            e.target.pause();
                        }
                        setTimeout(disarm, 0); // after the other plugins' listeners have asked quietStart
                    }
                };
                const onPause = (e) => {
                    if (e.target instanceof HTMLVideoElement && e.target === playingVideo() && ownAttempt) {
                        disarm(); // refused before it started
                    }
                };
                // Until then, it's still the paused video coming back, not a fresh start (see quietStart).
                reloads.restoredPausedAt = restoredAt;
                reloads.restoredToken = token;
                document.addEventListener('play', onPlay, true);
                document.addEventListener('playing', onPlaying, true);
                document.addEventListener('pause', onPause, true);
                setTimeout(disarm, 3 * 60 * 1000);
            };
            if (saved.paused) {
                armPaused();
            }
            if (!saved.paused) {
                // A browser may refuse to start sound without a tap (iPad Safari does, after a reload): then
                // say so, rather than leave a paused video with no explanation.
                const restartedAt = Date.now();
                let playingSeen = false;
                let playSeen = false;
                const onPlaying = () => {
                    playingSeen = true;
                };
                // A play that was allowed and then paused (from a phone, headphones, a media key) isn't a refusal.
                const onPlayEvent = (e) => {
                    if (e.target === playingVideo()) {
                        playSeen = true;
                    }
                };
                const onPauseEvent = (e) => {
                    if (e.target === playingVideo() && playSeen) {
                        playingSeen = true; // treat as started: no toast
                    }
                };
                document.addEventListener('playing', onPlaying, true);
                document.addEventListener('play', onPlayEvent, true);
                document.addEventListener('pause', onPauseEvent, true);
                const stopLooking = () => {
                    document.removeEventListener('playing', onPlaying, true);
                    document.removeEventListener('play', onPlayEvent, true);
                    document.removeEventListener('pause', onPauseEvent, true);
                };
                const look = () => {
                    const video = playingVideo();
                    if (playingSeen || userActedSince(restartedAt)) {
                        stopLooking();
                    } else if (inPlayer() && video && video.paused && (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
                        || (video.readyState >= HTMLMediaElement.HAVE_METADATA && video.networkState !== HTMLMediaElement.NETWORK_LOADING))) {
                        // Loaded (or done loading what it will without playing), yet not playing: the browser
                        // refused to start it.
                        stopLooking();
                        toast({ key: UPDATE_TOAST, text: 'Reloaded for a plugin update. Tap play to carry on.', durationMs: 8000 });
                    } else if (Date.now() - restartedAt < 30000) {
                        setTimeout(look, 1000); // still loading
                    } else {
                        stopLooking();
                    }
                };
                setTimeout(look, 3000);
            }
            let stopCheckingItem = () => {};
            const failed = (err) => {
                reloads.restoredPausedAt = 0;
                stopCheckingItem();
                log('could not start the video again after reloading', err);
                toast({ key: UPDATE_TOAST, text: "Reloaded for a plugin update, but the video couldn't be started again.", durationMs: 10000 });
            };
            // If the server left an item of the queue out, the start index points at another one: then start
            // just the right one.
            if (saved.itemId) {
                const checkItem = (e) => {
                    if (!(e.target instanceof HTMLVideoElement) || e.target !== playingVideo()) {
                        return;
                    }
                    const player = pm.getCurrentPlayer();
                    if (!player) {
                        return; // not set up yet: look at the next one
                    }
                    document.removeEventListener('playing', checkItem, true);
                    let now = null;
                    try {
                        const state = pm.getPlayerState(player);
                        now = state && state.NowPlayingItem && state.NowPlayingItem.Id;
                    } catch (err) {
                        return;
                    }
                    let index = -1;
                    try {
                        index = pm.getCurrentPlaylistIndex(player);
                    } catch (err) {
                        // unknown: leave it
                    }
                    // Only a shift the restart caused itself: still at the queue position it started at (Next or
                    // Previous, or a pick of your own, move away from it).
                    if (now && now !== saved.itemId && saved.ids.includes(now) && index === (saved.startIndex || 0)) {
                        log('the queue came back shifted; starting the right video on its own');
                        if (saved.paused) {
                            armPaused(); // the right one comes back paused too
                        }
                        // The queue the server returned, from the right item.
                        Promise.resolve(pm.getPlaylist(player)).catch(() => []).then((playlist) => {
                            const ids = (playlist || []).map((i) => i.Id);
                            const at = ids.indexOf(saved.itemId);
                            pm.play({
                                ids: at >= 0 ? ids : [saved.itemId],
                                startIndex: at >= 0 ? at : 0,
                                serverId: saved.serverId || api.serverId(),
                                startPositionTicks: Math.round(saved.ticks),
                                mediaSourceId: saved.mediaSourceId,
                                audioStreamIndex: saved.audioStreamIndex,
                                subtitleStreamIndex: saved.subtitleStreamIndex,
                            });
                        });
                    }
                };
                stopCheckingItem = () => document.removeEventListener('playing', checkItem, true);
                document.addEventListener('playing', checkItem, true);
                setTimeout(stopCheckingItem, 3 * 60 * 1000);
            }
            try {
                Promise.resolve(pm.play({
                    ids: saved.ids,
                    startIndex: saved.startIndex || 0,
                    serverId: saved.serverId || api.serverId(),
                    startPositionTicks: Math.round(saved.ticks),
                    mediaSourceId: saved.mediaSourceId,
                    audioStreamIndex: saved.audioStreamIndex,
                    subtitleStreamIndex: saved.subtitleStreamIndex,
                })).catch(failed);
            } catch (err) {
                failed(err);
            }
        };
        setTimeout(tryStart, 300);
    }

    function inPlayer() {
        return /^#\/video/.test(location.hash) || !!document.querySelector('#videoOsdPage:not(.hide)');
    }

    /** Whether some plugin's copy on this page is still on, and so will start the video again after a reload. */
    function anyCopyRestores() {
        return shared.copies.some((n) => !shared.noRestore.includes(n));
    }

    /** Whether some out-of-date plugin's copy will reload the player by itself. */
    function anOutdatedCopyReloads() {
        return shared.updated.some((n) => !shared.noRestore.includes(n));
    }

    /** Notes that a plugin's copy won't reload the player by itself (turned off or removed). */
    function setNoRestore(pluginName, on) {
        shared.noRestore = shared.noRestore.filter((n) => n !== pluginName).concat(on ? [pluginName] : []);
    }

    function removeFromNotice(pluginName) {
        shared.updated = shared.updated.filter((n) => n !== pluginName);
        if (shared.updated.length) {
            showUpdateToast();
        } else {
            hideToast(UPDATE_TOAST);
        }
    }

    function addToNotice(pluginName) {
        if (!shared.updated.includes(pluginName)) {
            shared.updated.push(pluginName);
        }
        shared.updateDismissed = false;
        showUpdateToast();
        if (!shared.updateHooked) {
            // Over a video it only shows for a moment, so it's shown again on every change of page: briefly when
            // a video opens (rather than staying over it), and for good when you leave the player.
            shared.updateHooked = true;
            // The web client may change pages with pushState, which fires no event: watch the address.
            let lastHash = location.hash;
            const onPageChange = () => {
                if (location.hash !== lastHash) {
                    lastHash = location.hash;
                    setTimeout(showUpdateToast, 500);
                }
            };
            window.addEventListener('hashchange', onPageChange);
            window.addEventListener('popstate', onPageChange);
            setInterval(onPageChange, 1000);
        }
    }

    function showUpdateToast() {
        if (shared.updateDismissed || !shared.updated.length) {
            return;
        }
        const names = shared.updated;
        const list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0];
        const player = inPlayer();
        toast({
            key: UPDATE_TOAST,
            text: `${list} changed on the server (a new version, new settings, or turned off). `
                + (player && anOutdatedCopyReloads()
                    ? 'The page may reload by itself at a good moment, such as the next video, or reload now.'
                    : 'Reload to use the new version.'),
            actionLabel: 'Reload',
            action: () => {
                const video = playingVideo();
                // Remember and stop the video only if something will start it again on the reloaded page.
                const pm = inPlayer() && anyCopyRestores() && findPlaybackManager('jf-reload', true, () => {}, true);
                reloadPage(() => {}, pm ? { paused: !video || video.paused, pm } : null, true);
            },
            durationMs: player ? IN_PLAYER_MS : 0,
            onClose: () => {
                shared.updateDismissed = true;
            },
        });
    }

    // ---- toasts -----------------------------------------------------------------------------------------
    //
    // Every plugin's messages go in one stack at the top of the page, so they never cover each other: each
    // shows straight away below the ones already there (so an Undo or Back never waits behind another
    // message), a message with the same key replaces the earlier one, and only the newest few are kept.

    const MAX_TOASTS = 3;

    /**
     * Shows a toast.
     *
     * @param {object} t What to show.
     * @param {string} [t.key] Replaces the toast with the same key, if one is showing.
     * @param {string} t.text The message.
     * @param {string} [t.actionLabel] A button, such as "Undo".
     * @param {() => any} [t.action] What the button does; the toast closes first.
     * @param {number} [t.durationMs] How long it stays; 0 keeps it until it's closed. Default 10 seconds.
     * @param {() => void} [t.onClose] Called when it's closed with its ✕.
     * @param {boolean} [t.holdsReload] Keep the page from reloading for an update while it's up (it has an Undo
     *     or Back that a reload would take away).
     * @returns {string} Its key.
     */
    function toast(t) {
        return toastStack().show(t);
    }

    /** Closes a toast, if it's showing. @param {string} key Its key. */
    function hideToast(key) {
        toastStack().hide(key);
    }

    function toastStack() {
        if (shared.toasts) {
            return shared.toasts;
        }
        const style = document.createElement('style');
        style.textContent = `
.jfp-toasts { position: fixed; top: max(4.5em, calc(env(safe-area-inset-top) + 3.5em)); left: 50%; z-index: 2147483002;
  transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: .5em;
  width: max-content; max-width: min(92vw, 40em); pointer-events: none; }
.jfp-toast { display: flex; align-items: center; gap: .9em; padding: .65em .7em .65em 1.1em;
  border-radius: 14px; background: rgba(20,20,20,.86); color: #fff; box-shadow: 0 4px 18px rgba(0,0,0,.45);
  -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
  font: 500 15px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  opacity: 0; transform: translateY(-12px); transition: opacity .25s, transform .25s; pointer-events: none; }
.jfp-toast.jfp-show { opacity: 1; transform: none; pointer-events: auto; }
.jfp-toast button { flex: none; border: 0; border-radius: 9px; padding: .45em .95em; cursor: pointer;
  font: 600 14px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.jfp-toast .jfp-action { background: #00a4dc; color: #fff; }
.jfp-toast .jfp-close { background: transparent; color: rgba(255,255,255,.7); padding: .45em .5em; font-size: 18px; }`;
        document.head.appendChild(style);
        // A copy with another shared-code version may have made the container already: use the same one, so
        // the two never sit on top of each other.
        const box = document.querySelector('.jfp-toasts') || document.createElement('div');
        box.className = 'jfp-toasts';
        const items = new Map(); // key -> { el, timer }, oldest first
        let count = 0;

        function remove(key) {
            const entry = items.get(key);
            if (!entry) {
                return;
            }
            items.delete(key);
            clearTimeout(entry.timer);
            if (entry.release) {
                entry.release();
            }
            entry.el.classList.remove('jfp-show');
            setTimeout(() => entry.el.remove(), 300);
        }

        function show(t) {
            const key = t.key || 'toast-' + ++count;
            let entry = items.get(key);
            if (entry) {
                // Shown again: it's the newest now, last to be dropped.
                items.delete(key);
                items.set(key, entry);
                box.appendChild(entry.el);
            } else {
                const el = document.createElement('div');
                el.className = 'jfp-toast';
                el.setAttribute('role', 'status');
                el.innerHTML = '<span class="jfp-text"></span><button type="button" class="jfp-action"></button>'
                    + '<button type="button" class="jfp-close" aria-label="Close">✕</button>';
                entry = { el, timer: 0 };
                items.set(key, entry);
                box.appendChild(el);
                while (items.size > MAX_TOASTS) {
                    remove(items.keys().next().value);
                }
            }
            // In fullscreen, only the fullscreen element and what's inside it is drawn.
            const fs = document.fullscreenElement || document.webkitFullscreenElement;
            const parent = fs && fs !== document.documentElement ? fs : document.body;
            if (box.parentNode !== parent) {
                parent.appendChild(box);
            }
            const el = entry.el;
            el.querySelector('.jfp-text').textContent = t.text;
            const button = el.querySelector('.jfp-action');
            button.hidden = !t.actionLabel;
            button.textContent = t.actionLabel || '';
            button.onclick = (e) => {
                e.stopPropagation();
                remove(key);
                Promise.resolve().then(t.action).catch((err) => console.warn('[jf-plugins] toast action failed', err));
            };
            el.querySelector('.jfp-close').onclick = (e) => {
                e.stopPropagation();
                remove(key);
                if (t.onClose) {
                    t.onClose();
                }
            };
            void el.offsetWidth; // a new toast starts hidden, so it slides in
            el.classList.add('jfp-show');
            clearTimeout(entry.timer);
            const duration = t.durationMs === undefined ? 10000 : t.durationMs;
            if (duration > 0) {
                entry.timer = setTimeout(() => remove(key), duration);
            }
            if (entry.release) {
                entry.release();
            }
            entry.release = t.holdsReload ? holdReload(duration > 0 ? duration + 2000 : 24 * 3600 * 1000) : null;
            return key;
        }

        // Entering or leaving fullscreen: take the stack along (only the fullscreen element is drawn).
        const follow = () => {
            const fs = document.fullscreenElement || document.webkitFullscreenElement;
            const parent = fs && fs !== document.documentElement ? fs : document.body;
            if (box.parentNode && box.parentNode !== parent) {
                parent.appendChild(box);
            }
        };
        document.addEventListener('fullscreenchange', follow);
        document.addEventListener('webkitfullscreenchange', follow);

        shared.toasts = { show, hide: remove };
        return shared.toasts;
    }

    return { playbackManagerLookup, watchForUpdates, toast, hideToast, holdReload, quietStart };
})();
