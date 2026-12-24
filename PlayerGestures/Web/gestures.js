// Player Gestures: touch gestures for the Jellyfin web client's video player.
//
// Served by the plugin with PLAYER_GESTURES_CONFIG defined in front of it. Only input on the bare video
// area is handled: touch, the left mouse button and sideways trackpad swipes. Pen, other buttons, up-and-
// down scrolling (volume), the control bar, menus and dialogs are left to Jellyfin.
//
// How it fits with jellyfin-web (checked against its source, 2026-12):
// - Mouse presses are stopped the same way and, if they turn out to be plain clicks, replayed on release,
//   so Jellyfin's click (play/pause) and double-click (fullscreen) behave as before.
// - The player page (#videoOsdPage) toggles its controls on every touch pointerdown. Touches on the video
//   are stopped in the capture phase so that handler never sees them; a single tap is replayed to it as
//   a synthetic pointerdown/pointerup pair once it's clear the tap isn't the start of a double-tap.
// - Seeks go through the position slider's change event, which calls playbackManager.seekPercent, so
//   transcodes are handled by Jellyfin exactly as when you drag the slider.
// - Play/pause and fullscreen click the player's own buttons. Speed is set on the <video> element, the
//   same as the player's setPlaybackRate.
// - The scrub preview uses the item's trickplay images, the same tiles the slider's own bubble shows.
// - The autoplay row in the player's settings menu edits the user's "Play next episode automatically"
//   (user.Configuration.EnableNextEpisodeAutoPlay) on the cached user object the player reads it from.
// If anything here throws, the touch is handed back to Jellyfin as if this script weren't loaded.
JF_WEB.start('Player Gestures', PLAYER_GESTURES_CONFIG.version, function (life) {
    'use strict';

    // Started through Shared/jf-web.js, which can swap in a newer version while the page is open: what this
    // leaves in the page goes through `life`, or is undone at the end of this file.
    const config = PLAYER_GESTURES_CONFIG;
    if (!config.enabled) {
        return;
    }

    const TAP_MOVE_PX = 12;        // a finger may drift this far and still count as a tap
    const DOUBLE_TAP_MS = 300;     // longest gap between the taps of a double-tap
    const SKIP_COMMIT_MS = 700;    // after the last skip tap, wait this long and then seek once
    const HOLD_MS = 500;           // press this long without moving to speed up
    const SWIPE_START_PX = 14;     // sideways movement that starts a scrub (more than it moved up or down)
    const VERTICAL_PX = 40;        // clearly up or down: not a scrub
    const PINCH_OUT = 1.25;        // fingers this much further apart: fullscreen
    const PINCH_IN = 0.8;          // this much closer: leave fullscreen
    const PREVIEW_WIDTH = 240;     // CSS pixels
    const WHEEL_END_MS = 350;      // a trackpad swipe is over when no scroll event came for this long
    const BAR_LINGER_MS = 2500;    // after a touch swipe, the timeline stays up this long to be tapped or dragged
    const NOT_VIDEO_AREA = [
        '.videoOsdBottom', '.upNextContainer', '.osdControls', '.skinHeader', '.syncPlayContainer',
        'button', 'input', 'select', 'textarea', 'a', '[role="button"]', '.dialogContainer', '.actionSheet',
        '.pg-overlay',
    ].join(',');
    const SETTINGS_MENU_IDS = ['aspectratio', 'playbackrate', 'quality', 'repeatmode', 'suboffset', 'stats'];

    // Anywhere in the address: Jellyfin's addresses end in #/page?…, so people add it after the #, and
    // changing only that part doesn't reload the page, hence the hashchange check too.
    let debugOn = false;
    function readDebugFlag() {
        const flag = /[?&#]pgdebug=([01])/.exec(location.href);
        if (flag && flag[1] === '1') {
            localStorage.setItem('playerGesturesDebug', '1');
        } else if (flag) {
            localStorage.removeItem('playerGesturesDebug');
            if (debugPanel) {
                debugPanel.remove();
            }
        }
        const was = debugOn;
        debugOn = localStorage.getItem('playerGesturesDebug') === '1';
        if (debugOn && !was) {
            debug('debug panel on');
        }
    }
    life.on(window, 'hashchange', readDebugFlag);
    const log = (...args) => {
        console.info('[Player Gestures]', ...args);
        debug(args.map(String).join(' '));
    };
    const doubleTapOn = config.skipSeconds > 0 || config.doubleTapMiddlePlayPause;

    let touch = null;       // the finger currently down: { id, x0, y0, view, mode, holdTimer, ... }
    let pinch = null;       // two fingers down: { d0, d, view }
    let pendingTap = null;  // a first tap waiting to see if a second follows: { time, zone, timer }
    let skip = null;        // skip taps being added up: { side, steps, view, timer }
    let playing = { key: null, info: null, promise: null };

    // ---- the player page --------------------------------------------------------------------------

    function playerView() {
        return document.querySelector('#videoOsdPage:not(.hide)');
    }

    /** The player page, if this touch started on the bare video area; otherwise null. */
    function videoAreaView(target) {
        if (!(target instanceof Element) || target.closest(NOT_VIDEO_AREA)) {
            return null;
        }
        if (!target.closest('#videoOsdPage') && !target.closest('.videoPlayerContainer')) {
            return null;
        }
        return playerView();
    }

    function videoElement() {
        return document.querySelector('.videoPlayerContainer video') || document.querySelector('video.htmlvideoplayer');
    }

    function positionSlider(view) {
        const slider = view && view.querySelector('.osdPositionSlider');
        return slider && !slider.disabled ? slider : null;
    }

    /** Lets Jellyfin show or hide its controls, as it would have on the tap itself. */
    function toggleControls(view) {
        const opts = { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true };
        // The pointerup matters: the player treats the finger as down until it sees one, and keeps
        // its controls up while a finger is down.
        view.dispatchEvent(new PointerEvent('pointerdown', opts));
        view.dispatchEvent(new PointerEvent('pointerup', opts));
    }

    /**
     * Lets Jellyfin handle a mouse click it didn't see: it plays or pauses after a short wait, or, if
     * a second click follows, leaves that to the double-click (fullscreen).
     */
    function replayClick(view) {
        const opts = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, buttons: 0, isPrimary: true };
        view.dispatchEvent(new PointerEvent('pointerdown', opts));
        view.dispatchEvent(new PointerEvent('pointerup', opts));
    }

    function playPause(view) {
        const button = view.querySelector('.btnPause');
        if (!button) {
            return;
        }
        button.click();
        const video = videoElement();
        flashCenter(video && video.paused ? 'play' : 'pause');
    }

    function isFullscreen() {
        return !!(document.fullscreenElement || document.webkitFullscreenElement);
    }

    /** Must run inside a touchend handler: browsers only allow fullscreen in response to the user. */
    function setFullscreen(view, on) {
        const button = view.querySelector('.btnFullscreen');
        if (!button || button.classList.contains('hide') || isFullscreen() === on) {
            return;
        }
        button.click();
    }

    // ---- Jellyfin's playback manager (optional) ------------------------------------------------------
    //
    // With it, positions are read and seeks made in exact times. It isn't public: it's found by what its
    // code contains and only used if it has the player that's playing right now. Without it, everything
    // goes through the position slider (accurate to 0.01% of the video) and the server's session info.
    // It's looked up by Shared/jf-web.js, which is served in front of this script.
    const playbackManager = JF_WEB.playbackManagerLookup('player-gestures', log);

    /** The playback manager's state for what's playing, or null. */
    function playerState() {
        const pm = playbackManager();
        if (!pm) {
            return null;
        }
        try {
            const state = pm.getPlayerState(pm.getCurrentPlayer());
            return state && state.NowPlayingItem && state.PlayState ? state : null;
        } catch (err) {
            return null;
        }
    }

    // ---- what's playing -----------------------------------------------------------------------------

    /**
     * Length, item, media source, trickplay tiles and chapters of what's playing, looked up once per
     * video. The length is Jellyfin's, because a transcode's <video> may not know it.
     */
    function nowPlaying() {
        const video = videoElement();
        const key = video ? video.currentSrc || video.src : null;
        if (key && playing.key === key && (playing.info || playing.promise)) {
            return playing.promise || Promise.resolve(playing.info);
        }

        const fromVideo = video && isFinite(video.duration) && video.duration > 0 ? video.duration : null;
        const state = { key, info: null, promise: null };
        playing = state;

        // With the playback manager, length and item are known straight away; only the preview images
        // and chapters need the server, and they're filled in when they arrive.
        const ps = playerState();
        if (ps) {
            const item = ps.NowPlayingItem;
            const mediaSourceId = (ps.MediaSource && ps.MediaSource.Id) || ps.PlayState.MediaSourceId;
            const info = { runtime: item.RunTimeTicks ? item.RunTimeTicks / 1e7 : fromVideo, itemId: item.Id, mediaSourceId };
            state.info = info;
            fetchPreviews(info).catch((err) => log('no preview images: could not load the item', err));
            return Promise.resolve(info);
        }

        state.promise = fetchNowPlaying()
            .catch((err) => {
                log('could not look up what is playing', err);
                return null;
            })
            .then((info) => {
                info = info || {};
                info.runtime = info.runtime || fromVideo;
                state.info = info;
                state.promise = null;
                return info;
            });
        return state.promise;
    }

    async function fetchNowPlaying() {
        const api = window.ApiClient;
        if (!api || !api.getJSON || !api.deviceId) {
            return null;
        }
        const sessions = await api.getJSON(api.getUrl('Sessions', { deviceId: api.deviceId() }));
        const session = (sessions || []).find((s) => s.NowPlayingItem);
        if (!session) {
            return null;
        }
        const nowItem = session.NowPlayingItem;
        const mediaSourceId = session.PlayState && session.PlayState.MediaSourceId;
        const info = { runtime: nowItem.RunTimeTicks ? nowItem.RunTimeTicks / 1e7 : null, itemId: nowItem.Id, mediaSourceId };
        try {
            const item = await api.getItem(api.getCurrentUserId(), nowItem.Id);
            info.runtime = item.RunTimeTicks ? item.RunTimeTicks / 1e7 : info.runtime;
            info.trickplay = pickTrickplay(item, mediaSourceId);
            info.chapters = (item.Chapters || []).slice().sort((a, b) => a.StartPositionTicks - b.StartPositionTicks);
        } catch (err) {
            log('no preview images: could not load the item', err);
        }
        return info;
    }

    async function fetchPreviews(info) {
        const api = window.ApiClient;
        const item = await api.getItem(api.getCurrentUserId(), info.itemId);
        info.trickplay = pickTrickplay(item, info.mediaSourceId);
        info.chapters = (item.Chapters || []).slice().sort((a, b) => a.StartPositionTicks - b.StartPositionTicks);
    }

    /** The trickplay resolution closest to the preview's size, as the slider's own bubble picks it. */
    function pickTrickplay(item, mediaSourceId) {
        const all = item.Trickplay || {};
        const resolutions = all[mediaSourceId] || Object.values(all)[0];
        if (!resolutions) {
            return null;
        }
        const wanted = PREVIEW_WIDTH * (window.devicePixelRatio || 1);
        let best = null;
        Object.values(resolutions).forEach((info) => {
            if (!best
                || (best.Width > wanted && info.Width < best.Width)
                || (info.Width > best.Width && info.Width <= wanted)) {
                best = info;
            }
        });
        return best;
    }

    function getRuntime() {
        return nowPlaying().then((info) => info.runtime);
    }

    /** Where playback is, in seconds: exact from the playback manager, or read off the position slider. */
    function currentSeconds(view, length) {
        const ps = playerState();
        if (ps && typeof ps.PlayState.PositionTicks === 'number') {
            return ps.PlayState.PositionTicks / 1e7;
        }
        const slider = positionSlider(view);
        const percent = slider ? parseFloat(slider.value) : NaN;
        return isFinite(percent) && length ? percent / 100 * length : null;
    }

    function seekTo(view, seconds, length) {
        const slider = positionSlider(view);
        if (!slider || !length) {
            return false;
        }
        const target = Math.min(Math.max(seconds, 0), Math.max(length - 1, 0));
        const pm = playbackManager();
        if (pm) {
            pm.seek(Math.round(target * 1e7), pm.getCurrentPlayer());
            return true;
        }
        slider.value = String(target / length * 100);
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    // Look it up when a video starts, so a gesture doesn't have to wait for it.
    ['loadedmetadata', 'playing'].forEach((type) => {
        life.on(document, type, (e) => {
            if (e.target instanceof HTMLVideoElement && playerView()) {
                setTimeout(nowPlaying, 1500); // give the server a moment to register what's playing
            }
        }, true);
    });

    // ---- skipping -----------------------------------------------------------------------------------

    function zoneAt(x) {
        const w = window.innerWidth || 1;
        if (!config.doubleTapMiddlePlayPause) {
            return x < w / 2 ? 'left' : 'right';
        }
        return x < w * 0.35 ? 'left' : x > w * 0.65 ? 'right' : 'middle';
    }

    function addSkipStep(side, view) {
        if (skip && skip.side !== side) {
            commitSkip();
        }
        if (!skip) {
            skip = { side, steps: 0, view, timer: 0 };
        }
        skip.steps += 1;
        showSkipBubble(side, skip.steps * config.skipSeconds);
        clearTimeout(skip.timer);
        skip.timer = setTimeout(commitSkip, SKIP_COMMIT_MS);
    }

    function commitSkip() {
        const s = skip;
        skip = null;
        if (!s) {
            return;
        }
        clearTimeout(s.timer);
        const offset = (s.side === 'left' ? -1 : 1) * s.steps * config.skipSeconds;
        getRuntime().then((length) => {
            const now = currentSeconds(s.view, length);
            if (now === null || !seekTo(s.view, now + offset, length)) {
                log('could not skip: the position or length is not known');
            }
        });
        hideSkipBubble(SKIP_COMMIT_MS);
    }

    // ---- taps ---------------------------------------------------------------------------------------

    function onTap(x, view) {
        const zone = zoneAt(x);
        const now = performance.now();

        // While skip taps are being added up, each further tap on the same side adds another step.
        if (skip && zone === skip.side) {
            addSkipStep(zone, view);
            return;
        }
        if (skip) {
            commitSkip();
        }

        if (!doubleTapOn) {
            toggleControls(view);
            return;
        }

        if (pendingTap && now - pendingTap.time <= DOUBLE_TAP_MS && pendingTap.zone === zone) {
            clearTimeout(pendingTap.timer);
            pendingTap = null;
            if (zone === 'middle') {
                playPause(view);
            } else if (config.skipSeconds > 0 && positionSlider(view)) {
                addSkipStep(zone, view);
            } else {
                toggleControls(view);
            }
            return;
        }

        if (pendingTap) {
            // A tap somewhere else: the earlier one was a single tap after all.
            clearTimeout(pendingTap.timer);
            pendingTap = null;
            toggleControls(view);
        }
        pendingTap = {
            time: now,
            zone,
            timer: setTimeout(() => {
                pendingTap = null;
                toggleControls(view);
            }, DOUBLE_TAP_MS),
        };
    }

    // ---- holding and scrubbing ------------------------------------------------------------------------

    function startHold() {
        const video = videoElement();
        if (!touch || touch.mode !== 'pending' || !video || video.paused) {
            return;
        }
        touch.mode = 'hold';
        touch.video = video;
        touch.previousRate = video.playbackRate;
        video.playbackRate = config.holdSpeed;
        showPill(`${config.holdSpeed}× ▸▸`);
    }

    function endHold(t) {
        if (t.video) {
            t.video.playbackRate = t.previousRate || 1;
        }
        hidePill(0);
    }

    function startScrub(t) {
        t.mode = 'scrub';
        debug(`scrub starts after ${t.moves} moves`);
        t.info = null;
        t.startSeconds = null;
        nowPlaying().then((info) => {
            if (touch === t && t.startSeconds === null) {
                t.info = info;
                t.startSeconds = currentSeconds(t.view, info.runtime);
                updateScrub(t);
            }
        });
        updateScrub(t);
    }

    function scrubTarget(t) {
        const length = t.info && t.info.runtime;
        if (t.startSeconds === null || !length) {
            return null;
        }
        return Math.min(Math.max(t.startSeconds + t.delta, 0), Math.max(length - 1, 0));
    }

    function updateScrub(t) {
        t.delta = t.dx / (window.innerWidth || 1) * config.scrubSecondsPerScreen;
        showScrub(t.info, t.startSeconds, scrubTarget(t), t.delta);
    }

    function endScrub(t) {
        const target = scrubTarget(t);
        const moved = target !== null && Math.abs(t.delta) >= 1;
        if (moved) {
            seekTo(t.view, target, t.info.runtime);
        }
        if (!t.mouse && target !== null && offerBar(t.info)) {
            hideScrub(BAR_LINGER_MS);
        } else {
            hideScrub(moved ? 500 : 0);
        }
    }

    function endTouch(t, lifted) {
        clearTimeout(t.holdTimer);
        debug(`${lifted ? 'up' : 'CANCEL'} mode=${t.mode} dx=${Math.round(t.dx || 0)} dy=${Math.round(t.dy || 0)} moves=${t.moves || 0}`);
        if (t.mode === 'hold') {
            endHold(t);
        } else if (t.mode === 'scrub') {
            // Even if the browser cancelled the touch, go where the timeline showed.
            endScrub(t);
        } else if (t.mode === 'pending' && t.moved) {
            // Moved too far for a tap without becoming a swipe: nothing, except that a slightly
            // sloppy mouse click is still a click.
            if (lifted && t.mouse && Math.hypot(t.dx, t.dy) < 40) {
                replayClick(t.view);
            }
        } else if (t.mode === 'pending' && lifted) {
            if (t.mouse) {
                replayClick(t.view);
            } else {
                onTap(t.x, t.view);
            }
        }
    }

    // ---- input: one finger (pointer events) ---------------------------------------------------------------

    life.on(document, 'pointerdown', (e) => {
        const mouse = e.pointerType === 'mouse';
        if (bar && e.isTrusted && !(e.target instanceof Element && e.target.closest('.pg-hit'))) {
            hideScrub(0); // touched somewhere else: put the lingering timeline away
        }
        if (!e.isTrusted || !(e.pointerType === 'touch' || (mouse && config.mouseGestures && e.button === 0))) {
            return; // Pen and other buttons as before; our own replayed taps and clicks go through to Jellyfin.
        }
        try {
            const view = videoAreaView(e.target);
            if (!view) {
                return;
            }
            e.stopPropagation();
            if (mouse) {
                // Keep getting this press's events if the mouse leaves the window mid-drag.
                try {
                    e.target.setPointerCapture(e.pointerId);
                } catch (err) {
                    // not essential
                }
            }
            if (touch) {
                // A second finger: that's a pinch (handled with touch events below), not a one-finger
                // gesture. End whatever the first finger was doing.
                endTouch(touch, false);
                touch = { id: e.pointerId, mode: 'ignored' };
                return;
            }
            touch = { id: e.pointerId, mouse, x0: e.clientX, y0: e.clientY, x: e.clientX, dx: 0, dy: 0, view, mode: 'pending', moved: false, moves: 0, holdTimer: 0 };
            debug(`down ${e.pointerType} on ${describe(e.target)}`);
            if (config.holdToSpeedUp) {
                touch.holdTimer = setTimeout(startHold, HOLD_MS);
            }
        } catch (err) {
            touch = null;
            log('error, leaving this touch to Jellyfin', err);
        }
    }, true);

    life.on(document, 'pointermove', (e) => {
        const t = touch;
        if (!t || e.pointerId !== t.id || t.mode === 'ignored') {
            return;
        }
        try {
            const dx = e.clientX - t.x0;
            const dy = e.clientY - t.y0;
            t.x = e.clientX;
            t.dx = dx;
            t.dy = dy;
            t.moves += 1;
            const canScrub = config.swipeToScrub && positionSlider(t.view);
            // Sideways means it went further sideways than up or down (within 45°), checked on every
            // move until the finger is clearly going up or down, so speed and a slightly crooked
            // start don't matter.
            const sideways = Math.abs(dx) >= SWIPE_START_PX && Math.abs(dx) > Math.abs(dy);
            if (t.mode === 'pending') {
                if (Math.hypot(dx, dy) > TAP_MOVE_PX) {
                    t.moved = true;
                    clearTimeout(t.holdTimer);
                }
                if (canScrub && sideways) {
                    startScrub(t);
                } else if (Math.abs(dy) > VERTICAL_PX && Math.abs(dy) > Math.abs(dx) * 2) {
                    t.mode = 'moved';
                }
            } else if (t.mode === 'hold' && canScrub && Math.abs(dx) >= 2 * SWIPE_START_PX && Math.abs(dx) > Math.abs(dy)) {
                // Rested a moment, then swiped: that's a scrub after all.
                endHold(t);
                t.x0 = e.clientX; // count from here, not from where the finger rested
                t.dx = 0;
                startScrub(t);
            } else if (t.mode === 'scrub') {
                updateScrub(t);
            }
        } catch (err) {
            log('error during a swipe', err);
        }
    }, true);

    function onPointerEnd(e) {
        const t = touch;
        if (!t || e.pointerId !== t.id) {
            return;
        }
        touch = null;
        try {
            endTouch(t, e.type === 'pointerup');
        } catch (err) {
            log('error ending a touch', err);
        }
    }
    life.on(document, 'pointerup', onPointerEnd, true);
    life.on(document, 'pointercancel', onPointerEnd, true);

    // ---- input: mouse and trackpad --------------------------------------------------------------------------

    if (config.mouseGestures) {
        // A press on the video shouldn't start selecting text or dragging the picture.
        ['mousedown', 'dragstart'].forEach((type) => {
            life.on(document, type, (e) => {
                if ((type === 'dragstart' || e.button === 0) && videoAreaView(e.target)) {
                    e.preventDefault();
                }
            }, true);
        });
    }

    let wheel = null; // a sideways trackpad swipe being added up: { view, px, info, startSeconds, timer }

    if (config.mouseGestures && config.swipeToScrub) {
        // Sideways two-finger swipes scrub; up and down are left to Jellyfin (volume).
        life.on(document, 'wheel', (e) => {
            try {
                const view = videoAreaView(e.target);
                if (!view || e.ctrlKey) {
                    return; // ctrlKey: a trackpad pinch in Chrome
                }
                const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
                if (!wheel && (!sideways || !positionSlider(view))) {
                    return;
                }
                // Also stops the browser's swipe-to-go-back.
                e.preventDefault();
                e.stopPropagation();
                const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
                // Move with the fingers, as with a touch swipe: fingers to the right go forward. With
                // natural scrolling (the macOS default) that's a negative deltaX; Safari says which is on.
                const natural = e.webkitDirectionInvertedFromDevice !== false;
                const fingers = (natural ? -e.deltaX : e.deltaX) * unit;
                if (!wheel) {
                    wheel = { view, px: 0, info: null, startSeconds: null, timer: 0, started: false };
                    const w = wheel;
                    nowPlaying().then((info) => {
                        if (wheel === w) {
                            w.info = info;
                            w.startSeconds = currentSeconds(w.view, info.runtime);
                            if (w.started) {
                                showWheelScrub(w);
                            }
                        }
                    });
                }
                wheel.px += fingers;
                if (!wheel.started && Math.abs(wheel.px) < SWIPE_START_PX) {
                    clearTimeout(wheel.timer);
                    wheel.timer = setTimeout(() => {
                        wheel = null;
                    }, WHEEL_END_MS);
                    return;
                }
                wheel.started = true;
                showWheelScrub(wheel);
                clearTimeout(wheel.timer);
                wheel.timer = setTimeout(endWheelScrub, WHEEL_END_MS);
            } catch (err) {
                wheel = null;
                log('error during a trackpad swipe', err);
            }
        }, { capture: true, passive: false });
    }

    function wheelTarget(w) {
        const length = w.info && w.info.runtime;
        if (w.startSeconds === null || !length) {
            return null;
        }
        return Math.min(Math.max(w.startSeconds + wheelDelta(w), 0), Math.max(length - 1, 0));
    }

    function wheelDelta(w) {
        return w.px / (window.innerWidth || 1) * config.scrubSecondsPerScreen;
    }

    function showWheelScrub(w) {
        showScrub(w.info, w.startSeconds, wheelTarget(w), wheelDelta(w));
    }

    function endWheelScrub() {
        const w = wheel;
        wheel = null;
        if (!w) {
            return;
        }
        const target = wheelTarget(w);
        if (target !== null && Math.abs(wheelDelta(w)) >= 1) {
            seekTo(w.view, target, w.info.runtime);
            hideScrub(500);
        } else {
            hideScrub(0);
        }
    }

    // ---- input: browser defaults and two fingers (touch events) -------------------------------------------

    function fingerDistance(touches) {
        return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
    }

    // Stop the browser turning touches on the video into scrolling, zooming, clicks or a double-click
    // (which would toggle fullscreen), and follow two-finger pinches.
    life.on(document, 'touchstart', (e) => {
        try {
            const view = videoAreaView(e.target);
            if (!view) {
                return;
            }
            e.preventDefault();
            videoTouches = true;
            if (e.touches.length === 2 && config.pinchForFullscreen) {
                const d = fingerDistance(e.touches);
                pinch = { d0: d, d, view };
            } else if (e.touches.length > 2) {
                pinch = null;
            }
        } catch (err) {
            log('error', err);
        }
    }, { capture: true, passive: false });

    let videoTouches = false; // a touch that started on the video is still down

    life.on(document, 'touchmove', (e) => {
        if (pinch && e.touches.length >= 2) {
            pinch.d = fingerDistance(e.touches);
        }
        if (videoTouches) {
            e.preventDefault(); // don't let the browser take the touch over as a scroll
        }
    }, { capture: true, passive: false });

    function onTouchEnd(e) {
        if (e.touches.length === 0) {
            videoTouches = false;
        }
        const p = pinch;
        if (!p || e.touches.length >= 2) {
            return;
        }
        pinch = null;
        try {
            const ratio = p.d / (p.d0 || 1);
            if (e.type === 'touchend' && ratio >= PINCH_OUT) {
                setFullscreen(p.view, true);
            } else if (e.type === 'touchend' && ratio <= PINCH_IN) {
                setFullscreen(p.view, false);
            }
        } catch (err) {
            log('error ending a pinch', err);
        }
    }
    life.on(document, 'touchend', onTouchEnd, true);
    life.on(document, 'touchcancel', onTouchEnd, true);

    // Safari's own pinch-zoom of the page.
    ['gesturestart', 'gesturechange'].forEach((type) => {
        life.on(document, type, (e) => {
            if (videoAreaView(e.target)) {
                e.preventDefault();
            }
        }, { capture: true, passive: false });
    });

    // ---- touch layer -----------------------------------------------------------------------------------
    //
    // iPad Safari takes a moving finger over as a scroll (and cancels its pointer events) unless the
    // element under it has touch-action: none; preventDefault alone doesn't reliably stop that. A finger
    // on the video lands on the player page itself, which also holds the control bar, so the page can't
    // get touch-action: none. Instead a transparent layer goes in as the page's first child: it covers
    // the bare video area, and the control bar, Up Next and SyncPlay icon (all positioned, and later in
    // the page) stay above it.

    function addTouchLayer() {
        const view = document.querySelector('#videoOsdPage');
        if (view && !view.querySelector(':scope > .pg-layer')) {
            const layer = document.createElement('div');
            layer.className = 'pg-layer';
            layer.style.cssText = 'position:absolute;inset:0;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;';
            view.insertBefore(layer, view.firstChild);
        }
        // The video itself has no controls in it, so it can have touch-action: none directly.
        const container = document.querySelector('.videoPlayerContainer');
        if (container && container.style.touchAction !== 'none') {
            container.style.touchAction = 'none';
        }
    }

    life.observe(document.body, { childList: true, subtree: true }, () => {
        try {
            addTouchLayer();
        } catch (err) {
            // not essential
        }
    });
    addTouchLayer();

    // Jellyfin only toggles fullscreen on a double-click aimed at the page itself, so pass the layer's on.
    life.on(document, 'dblclick', (e) => {
        if (e.isTrusted && e.target instanceof Element && e.target.classList.contains('pg-layer')) {
            e.stopPropagation();
            const view = e.target.parentElement;
            view.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
        }
    }, true);

    // ---- debug panel (?pgdebug=1 in the address turns it on, ?pgdebug=0 off) ----------------------------

    let debugPanel = null;
    const debugLines = [];

    function describe(el) {
        return el instanceof Element ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList[0] ? '.' + el.classList[0] : '') : String(el);
    }

    function debug(text) {
        if (!debugOn || !document.body) {
            return;
        }
        if (!debugPanel) {
            debugPanel = document.createElement('div');
            debugPanel.style.cssText = 'position:fixed;left:8px;top:72px;z-index:2147483001;pointer-events:none;'
                + 'background:rgba(0,0,0,.7);color:#7f7;font:11px/1.35 ui-monospace,Menlo,monospace;padding:6px 8px;'
                + 'border-radius:6px;max-width:60vw;white-space:pre;';
        }
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        const parent = fs && fs !== document.documentElement ? fs : document.body;
        if (debugPanel.parentNode !== parent) {
            parent.appendChild(debugPanel);
        }
        debugLines.push(`${(performance.now() / 1000).toFixed(1)} ${text}`);
        while (debugLines.length > 12) {
            debugLines.shift();
        }
        debugPanel.textContent = 'Player Gestures ' + config.version + '\n' + debugLines.join('\n');
    }

    // ---- autoplay row in the player's settings menu -----------------------------------------------------

    let settingsOpenedAt = 0;

    life.on(document, 'click', (e) => {
        if (e.target instanceof Element && e.target.closest('#videoOsdPage .btnVideoOsdSettings')) {
            settingsOpenedAt = performance.now();
        }
    }, true);

    if (config.autoplayToggle) {
        life.observe(document.body, { childList: true, subtree: true }, (mutations) => {
            if (!settingsOpenedAt || performance.now() - settingsOpenedAt > 3000) {
                return;
            }
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    const sheet = node instanceof Element && (node.matches('.actionSheet') ? node : node.querySelector('.actionSheet'));
                    if (sheet) {
                        try {
                            addAutoplayRow(sheet);
                        } catch (err) {
                            log('could not add the autoplay row', err);
                        }
                    }
                }
            }
        });
    }

    function addAutoplayRow(sheet) {
        const items = Array.from(sheet.querySelectorAll('.actionSheetMenuItem'));
        const isSettingsMenu = items.some((i) => SETTINGS_MENU_IDS.includes(i.getAttribute('data-id')));
        if (!isSettingsMenu || sheet.querySelector('[data-id="pg-autoplay"]') || !window.ApiClient) {
            return;
        }
        settingsOpenedAt = 0;

        // A copy of one of the menu's own rows, so it looks the same.
        const model = items.find((i) => i.querySelector('.actionSheetItemAsideText')) || items[0];
        const row = model.cloneNode(true);
        row.setAttribute('data-id', 'pg-autoplay');
        row.querySelector('.actionSheetItemText').textContent = 'Autoplay next episode';
        row.querySelectorAll('.listItemBodyText.secondary').forEach((el) => el.remove());
        let aside = row.querySelector('.actionSheetItemAsideText');
        if (!aside) {
            aside = document.createElement('div');
            aside.className = 'listItemAside actionSheetItemAsideText';
            row.appendChild(aside);
        }
        aside.textContent = '…';
        model.parentNode.appendChild(row);
        keepOnScreen(sheet);

        ApiClient.getCurrentUser().then((user) => {
            aside.textContent = user.Configuration.EnableNextEpisodeAutoPlay ? 'On' : 'Off';
        });

        row.addEventListener('click', (e) => {
            // Switch in place and keep the menu open, rather than letting it close as for other rows.
            e.stopPropagation();
            ApiClient.getCurrentUser().then((user) => {
                // The player reads this same cached object, so the change applies straight away.
                const on = !user.Configuration.EnableNextEpisodeAutoPlay;
                user.Configuration.EnableNextEpisodeAutoPlay = on;
                aside.textContent = on ? 'On' : 'Off';
                return ApiClient.updateUserConfiguration(user.Id, user.Configuration).then(() => {
                    log(`autoplay next episode turned ${on ? 'on' : 'off'}`);
                }, (err) => {
                    user.Configuration.EnableNextEpisodeAutoPlay = !on;
                    aside.textContent = !on ? 'On' : 'Off';
                    log('could not save the autoplay setting', err);
                });
            });
        });
    }

    /**
     * The menu was placed before the extra row was added (which can make it taller and wider); move it
     * back on screen. Uses offset sizes, which the menu's opening animation doesn't scale, and checks
     * again once that animation is over.
     */
    function keepOnScreen(sheet) {
        const fit = () => {
            const top = parseFloat(sheet.style.top);
            const left = parseFloat(sheet.style.left);
            if (isFinite(top)) {
                const overflowY = top + sheet.offsetHeight - (window.innerHeight - 20);
                if (overflowY > 0) {
                    sheet.style.top = Math.max(10, top - overflowY) + 'px';
                }
            }
            if (isFinite(left)) {
                const overflowX = left + sheet.offsetWidth - (window.innerWidth - 20);
                if (overflowX > 0) {
                    sheet.style.left = Math.max(10, left - overflowX) + 'px';
                }
            }
        };
        fit();
        setTimeout(fit, 250);
    }

    // ---- what you see ---------------------------------------------------------------------------------

    let overlay = null;
    let overlayStyle = null;

    function ensureOverlay() {
        if (!overlay) {
            const style = document.createElement('style');
            style.textContent = `
.pg-overlay { position: fixed; inset: 0; pointer-events: none; z-index: 2147483000;
  font: 600 15px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #fff; }
.pg-bubble { position: absolute; top: 0; bottom: 0; width: 38%; display: flex; align-items: center;
  justify-content: center; opacity: 0; transition: opacity .25s; }
.pg-bubble.pg-left { left: 0; border-radius: 0 50% 50% 0 / 0 50% 50% 0;
  background: radial-gradient(ellipse at left, rgba(255,255,255,.18), rgba(255,255,255,0) 70%); }
.pg-bubble.pg-right { right: 0; border-radius: 50% 0 0 50% / 50% 0 0 50%;
  background: radial-gradient(ellipse at right, rgba(255,255,255,.18), rgba(255,255,255,0) 70%); }
.pg-bubble span, .pg-pill { background: rgba(0,0,0,.55); padding: .55em 1em; border-radius: 999px;
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); white-space: nowrap; }
.pg-pill { position: absolute; top: max(1.5em, env(safe-area-inset-top)); left: 50%;
  transform: translateX(-50%); opacity: 0; transition: opacity .2s; font-variant-numeric: tabular-nums; }
.pg-center { position: absolute; top: 50%; left: 50%; width: 4.5em; height: 4.5em; margin: -2.25em 0 0 -2.25em;
  border-radius: 50%; background: rgba(0,0,0,.5); display: flex; align-items: center; justify-content: center;
  opacity: 0; transform: scale(.8); transition: opacity .3s, transform .3s; }
.pg-center svg { width: 2em; height: 2em; fill: #fff; }
.pg-scrub { position: absolute; left: 6%; right: 6%; bottom: max(9%, calc(env(safe-area-inset-bottom) + 2em));
  opacity: 0; transition: opacity .2s; font-variant-numeric: tabular-nums; }
.pg-track { position: relative; height: 5px; border-radius: 3px; background: rgba(255,255,255,.3);
  box-shadow: 0 0 6px rgba(0,0,0,.5); transition: height .15s; }
.pg-hit { position: absolute; left: -14px; right: -14px; top: -24px; bottom: -24px; touch-action: none;
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.pg-scrub.pg-live.pg-show .pg-hit { pointer-events: auto; }
.pg-scrub.pg-live .pg-track { height: 7px; }
.pg-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 3px; background: #00a4dc; }
.pg-origin { position: absolute; top: -4px; width: 2px; height: 13px; margin-left: -1px; background: rgba(255,255,255,.8); }
.pg-knob { position: absolute; top: 50%; width: 15px; height: 15px; margin: -7.5px 0 0 -7.5px; border-radius: 50%;
  background: #fff; box-shadow: 0 0 4px rgba(0,0,0,.6); }
.pg-preview { position: absolute; bottom: 22px; transform: translateX(-50%); display: flex; flex-direction: column;
  align-items: center; gap: 6px; }
.pg-thumb { border-radius: 6px; background-color: #000; background-repeat: no-repeat;
  box-shadow: 0 2px 10px rgba(0,0,0,.6); border: 2px solid rgba(255,255,255,.85); }
.pg-label { background: rgba(0,0,0,.6); padding: .35em .8em; border-radius: 999px; white-space: nowrap; text-align: center;
  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.pg-label small { font-weight: 500; opacity: .75; margin-left: .5em; }
.pg-chapter { font-size: 13px; font-weight: 500; max-width: 18em; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; text-shadow: 0 1px 3px rgba(0,0,0,.9); }
.pg-show { opacity: 1; }
.pg-center.pg-show { transform: scale(1); }`;
            document.head.appendChild(style);
            overlayStyle = style;
            overlay = document.createElement('div');
            overlay.className = 'pg-overlay';
            overlay.innerHTML = '<div class="pg-bubble pg-left"><span></span></div>'
                + '<div class="pg-bubble pg-right"><span></span></div>'
                + '<div class="pg-pill"></div><div class="pg-center"></div>'
                + '<div class="pg-scrub"><div class="pg-preview"><div class="pg-thumb"></div>'
                + '<div class="pg-chapter"></div><div class="pg-label"></div></div>'
                + '<div class="pg-track"><div class="pg-fill"></div><div class="pg-origin"></div><div class="pg-knob"></div>'
                + '<div class="pg-hit"></div></div></div>';
            addBarInput(overlay.querySelector('.pg-hit'));
        }
        // In fullscreen, only the fullscreen element and what's inside it is drawn.
        const fs = document.fullscreenElement || document.webkitFullscreenElement;
        const parent = fs && fs !== document.documentElement ? fs : document.body;
        if (overlay.parentNode !== parent) {
            parent.appendChild(overlay);
        }
        return overlay;
    }

    const timers = {};
    function later(name, ms, fn) {
        clearTimeout(timers[name]);
        timers[name] = ms > 0 ? setTimeout(fn, ms) : (fn(), 0);
    }

    function showSkipBubble(side, seconds) {
        const o = ensureOverlay();
        const other = o.querySelector(side === 'left' ? '.pg-right' : '.pg-left');
        other.classList.remove('pg-show');
        const bubble = o.querySelector(side === 'left' ? '.pg-left' : '.pg-right');
        bubble.querySelector('span').textContent = side === 'left' ? `« ${seconds} s` : `${seconds} s »`;
        bubble.classList.add('pg-show');
        clearTimeout(timers.bubble);
    }

    function hideSkipBubble(ms) {
        later('bubble', ms, () => overlay && overlay.querySelectorAll('.pg-bubble').forEach((b) => b.classList.remove('pg-show')));
    }

    function showPill(text) {
        const pill = ensureOverlay().querySelector('.pg-pill');
        pill.textContent = text;
        pill.classList.add('pg-show');
        clearTimeout(timers.pill);
    }

    function hidePill(ms) {
        later('pill', ms, () => overlay && overlay.querySelector('.pg-pill').classList.remove('pg-show'));
    }

    /** The scrub timeline: where you'll land, where you started, and a preview frame if there is one. */
    function showScrub(info, startSeconds, target, delta) {
        const o = ensureOverlay();
        const scrub = o.querySelector('.pg-scrub');
        // With a mouse, Jellyfin's control bar is often up. Then use its position slider as the timeline
        // (ours would be a second one) and float the preview above it.
        const bar = document.querySelector('#videoOsdPage:not(.hide) .videoOsdBottom');
        const slider = bar && bar.querySelector('.osdPositionSlider');
        const sliderRect = slider && !bar.classList.contains('videoOsdBottom-hidden') && slider.getBoundingClientRect();
        const onSlider = !!(sliderRect && sliderRect.width > 0);
        scrubOnSlider = onSlider;
        o.querySelector('.pg-track').style.visibility = onSlider ? 'hidden' : '';
        scrub.style.left = onSlider ? sliderRect.left + 'px' : '';
        scrub.style.right = onSlider ? (window.innerWidth - sliderRect.right) + 'px' : '';
        scrub.style.bottom = onSlider ? (window.innerHeight - sliderRect.top - 4) + 'px' : '';
        const length = info && info.runtime;
        const sign = delta < 0 ? '−' : '+';
        const label = o.querySelector('.pg-label');
        const thumb = o.querySelector('.pg-thumb');
        const chapter = o.querySelector('.pg-chapter');
        const preview = o.querySelector('.pg-preview');

        if (target === null) {
            // Length not known yet: only the amount.
            label.textContent = `${sign}${formatTime(Math.abs(delta))}`;
            thumb.style.display = 'none';
            chapter.textContent = '';
            o.querySelector('.pg-fill').style.width = '0';
            o.querySelector('.pg-origin').style.display = 'none';
            o.querySelector('.pg-knob').style.display = 'none';
            preview.style.left = '50%';
            scrub.classList.add('pg-show');
            clearTimeout(timers.scrub);
            return;
        }

        const pct = target / length * 100;
        o.querySelector('.pg-fill').style.width = pct + '%';
        const origin = o.querySelector('.pg-origin');
        origin.style.display = '';
        origin.style.left = (startSeconds / length * 100) + '%';
        const knob = o.querySelector('.pg-knob');
        knob.style.display = '';
        knob.style.left = pct + '%';

        label.innerHTML = '';
        label.append(formatTime(target));
        const small = document.createElement('small');
        small.textContent = `${sign}${formatTime(Math.abs(delta))}`;
        label.append(small);

        const ticks = target * 1e7;
        let chapterName = '';
        (info.chapters || []).forEach((c) => {
            if (c.StartPositionTicks <= ticks) {
                chapterName = c.Name || '';
            }
        });
        chapter.textContent = chapterName;

        const tp = info.trickplay;
        if (tp && info.itemId && window.ApiClient) {
            const scale = Math.min(PREVIEW_WIDTH, window.innerWidth * 0.4) / tp.Width;
            const n = Math.floor(target * 1000 / tp.Interval);
            const perTile = tp.TileWidth * tp.TileHeight;
            const index = Math.floor(n / perTile);
            const offset = n % perTile;
            const x = offset % tp.TileWidth;
            const y = Math.floor(offset / tp.TileWidth);
            const url = ApiClient.getUrl(`Videos/${info.itemId}/Trickplay/${tp.Width}/${index}.jpg`, {
                ApiKey: ApiClient.accessToken(),
                MediaSourceId: info.mediaSourceId,
            });
            thumb.style.display = '';
            thumb.style.width = Math.round(tp.Width * scale) + 'px';
            thumb.style.height = Math.round(tp.Height * scale) + 'px';
            thumb.style.backgroundImage = `url("${url}")`;
            thumb.style.backgroundSize = `${tp.TileWidth * tp.Width * scale}px auto`;
            thumb.style.backgroundPosition = `${-x * tp.Width * scale}px ${-y * tp.Height * scale}px`;
        } else {
            thumb.style.display = 'none';
        }

        // Keep the preview over the knob, but on screen.
        const trackWidth = scrub.getBoundingClientRect().width || window.innerWidth * 0.88;
        const half = (preview.getBoundingClientRect().width || 0) / 2;
        const px = Math.min(Math.max(pct / 100 * trackWidth, half), trackWidth - half);
        preview.style.left = px + 'px';

        scrub.classList.add('pg-show');
        clearTimeout(timers.scrub);
    }

    function hideScrub(ms) {
        later('scrub', ms, () => {
            if (barDrag) {
                return; // a finger is on it; it's hidden after that finger lifts
            }
            bar = null;
            if (overlay) {
                overlay.querySelector('.pg-scrub').classList.remove('pg-show', 'pg-live');
            }
        });
    }

    // ---- the timeline, once a swipe is over ---------------------------------------------------------------
    //
    // After a touch swipe the timeline stays up for a moment and works like a slider: tap it to go there, or
    // put a finger on it and drag, with the same preview. It sits outside the player page, so Jellyfin never
    // sees these touches. Not after a mouse drag: with a mouse, Jellyfin's control bar comes up as soon as
    // the mouse moves, and its own slider is right there.

    let scrubOnSlider = false; // the last showScrub floated over Jellyfin's slider instead of drawing ours
    let bar = null;            // the lingering timeline: { info }
    let barDrag = null;        // a finger on it: { id, startSeconds, target }

    /** Makes the timeline that's showing grabbable, if it's ours (not Jellyfin's slider) and the length is known. */
    function offerBar(info) {
        if (scrubOnSlider || !info || !info.runtime || !overlay) {
            return false;
        }
        bar = { info };
        overlay.querySelector('.pg-scrub').classList.add('pg-live');
        return true;
    }

    function barSeconds(e) {
        const rect = overlay.querySelector('.pg-track').getBoundingClientRect();
        const fraction = Math.min(Math.max((e.clientX - rect.left) / (rect.width || 1), 0), 1);
        const length = bar.info.runtime;
        return Math.min(fraction * length, Math.max(length - 1, 0));
    }

    function showBarDrag(e) {
        const d = barDrag;
        d.target = barSeconds(e);
        showScrub(bar.info, d.startSeconds, d.target, d.target - d.startSeconds);
    }

    function addBarInput(hit) {
        // No scrolling, zooming or synthetic clicks from a finger on it.
        hit.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
        hit.addEventListener('pointerdown', (e) => {
            const view = playerView();
            if (!bar || barDrag || !view || !e.isTrusted) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            try {
                hit.setPointerCapture(e.pointerId);
            } catch (err) {
                // not essential
            }
            const now = currentSeconds(view, bar.info.runtime);
            barDrag = { id: e.pointerId, startSeconds: now === null ? barSeconds(e) : now, target: null };
            debug('timeline grabbed');
            showBarDrag(e);
        });
        hit.addEventListener('pointermove', (e) => {
            if (barDrag && e.pointerId === barDrag.id) {
                showBarDrag(e);
            }
        });
        const end = (e) => {
            const d = barDrag;
            if (!d || e.pointerId !== d.id) {
                return;
            }
            barDrag = null;
            // Like a swipe, a cancelled touch still goes where the timeline showed.
            const view = playerView();
            if (bar && view && d.target !== null && Math.abs(d.target - d.startSeconds) >= 1) {
                seekTo(view, d.target, bar.info.runtime);
            }
            debug(`timeline let go at ${d.target === null ? '?' : formatTime(d.target)}`);
            hideScrub(view ? BAR_LINGER_MS : 0);
        };
        hit.addEventListener('pointerup', end);
        hit.addEventListener('pointercancel', end);
    }

    function flashCenter(icon) {
        const center = ensureOverlay().querySelector('.pg-center');
        center.innerHTML = icon === 'play'
            ? '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>'
            : '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
        center.classList.add('pg-show');
        later('center', 500, () => center.classList.remove('pg-show'));
    }

    function formatTime(seconds) {
        const s = Math.round(seconds);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const ss = String(s % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
    }

    // ---- being replaced by a newer version (see JF_WEB.start) -------------------------------------------

    // Not in the middle of a gesture, or while its timeline can still be grabbed.
    life.busy(() => !!(touch || pinch || pendingTap || skip || wheel || bar || barDrag || videoTouches));
    life.onStop(() => {
        document.querySelectorAll('.pg-layer').forEach((el) => el.remove());
        const container = document.querySelector('.videoPlayerContainer');
        if (container) {
            container.style.touchAction = '';
        }
        [overlay, overlayStyle, debugPanel].forEach((el) => el && el.remove());
    });

    readDebugFlag();
    log(`${config.version} loaded`);
});
