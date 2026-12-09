// Player Gestures: touch gestures for the Jellyfin web client's video player.
//
// Served by the plugin with PLAYER_GESTURES_CONFIG defined in front of it. Only touch input on the bare
// video area is handled; mouse, pen, the control bar, menus and dialogs are left to Jellyfin.
//
// How it fits with jellyfin-web (checked against its source, 2026-12):
// - The player page (#videoOsdPage) toggles its controls on every touch pointerdown. Touches on the video
//   are stopped in the capture phase so that handler never sees them; a single tap is replayed to it as
//   a synthetic pointerdown/pointerup pair once it's clear the tap isn't the start of a double-tap.
// - Seeks go through the position slider's change event, which calls playbackManager.seekPercent, so
//   transcodes are handled by Jellyfin exactly as when you drag the slider.
// - Play/pause clicks the player's own pause button. Speed is set on the <video> element, the same as
//   the player's setPlaybackRate.
// If anything here throws, the touch is handed back to Jellyfin as if this script weren't loaded.
(function () {
    'use strict';

    const config = PLAYER_GESTURES_CONFIG;
    if (window.__playerGestures) {
        return; // Already loaded (a second copy of the tag); one set of listeners is enough.
    }
    window.__playerGestures = config.version;
    if (!config.enabled) {
        return;
    }

    const TAP_MOVE_PX = 12;        // a finger may drift this far and still count as a tap
    const DOUBLE_TAP_MS = 300;     // longest gap between the taps of a double-tap
    const SKIP_COMMIT_MS = 700;    // after the last skip tap, wait this long and then seek once
    const HOLD_MS = 450;           // press this long without moving to speed up
    const SWIPE_START_PX = 18;     // sideways movement that starts a scrub
    const NOT_VIDEO_AREA = [
        '.videoOsdBottom', '.upNextContainer', '.osdControls', '.skinHeader', '.syncPlayContainer',
        'button', 'input', 'select', 'textarea', 'a', '[role="button"]', '.dialogContainer', '.actionSheet',
    ].join(',');

    const log = (...args) => console.info('[Player Gestures]', ...args);
    const doubleTapOn = config.skipSeconds > 0 || config.doubleTapMiddlePlayPause;

    let touch = null;       // the finger currently down: { id, x0, y0, view, mode, holdTimer, ... }
    let pendingTap = null;  // a first tap waiting to see if a second follows: { time, zone, timer }
    let skip = null;        // skip taps being added up: { side, steps, view, timer }
    let runtime = { key: null, seconds: null, promise: null };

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

    function playPause(view) {
        const button = view.querySelector('.btnPause');
        if (!button) {
            return;
        }
        button.click();
        const video = videoElement();
        flashCenter(video && video.paused ? 'play' : 'pause');
    }

    // ---- position and length ------------------------------------------------------------------------

    /** The video's full length in seconds, as Jellyfin knows it (a transcode's <video> may not). */
    function getRuntime() {
        const video = videoElement();
        const key = video ? video.currentSrc || video.src : null;
        if (key && runtime.key === key && (runtime.seconds || runtime.promise)) {
            return runtime.promise || Promise.resolve(runtime.seconds);
        }

        const fromVideo = video && isFinite(video.duration) && video.duration > 0 ? video.duration : null;
        const state = { key, seconds: null, promise: null };
        runtime = state;
        state.promise = fetchRuntime()
            .catch(() => null)
            .then((seconds) => {
                state.seconds = seconds || fromVideo;
                state.promise = null;
                return state.seconds;
            });
        return state.promise;
    }

    async function fetchRuntime() {
        const api = window.ApiClient;
        if (!api || !api.getJSON || !api.deviceId) {
            return null;
        }
        const sessions = await api.getJSON(api.getUrl('Sessions', { deviceId: api.deviceId() }));
        const playing = (sessions || []).find((s) => s.NowPlayingItem && s.NowPlayingItem.RunTimeTicks);
        return playing ? playing.NowPlayingItem.RunTimeTicks / 1e7 : null;
    }

    /** Where playback is, in seconds, read off Jellyfin's own position slider. */
    function currentSeconds(view, length) {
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
        slider.value = String(target / length * 100);
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }

    // Look the length up when a video starts, so a gesture doesn't have to wait for it.
    ['loadedmetadata', 'playing'].forEach((type) => {
        document.addEventListener(type, (e) => {
            if (e.target instanceof HTMLVideoElement && playerView()) {
                setTimeout(getRuntime, 1500); // give the server a moment to register what's playing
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
        t.length = null;
        t.startSeconds = null;
        getRuntime().then((length) => {
            if (touch === t && t.startSeconds === null) {
                t.length = length;
                t.startSeconds = currentSeconds(t.view, length);
                updateScrub(t);
            }
        });
        updateScrub(t);
    }

    function updateScrub(t) {
        const delta = t.dx / (window.innerWidth || 1) * config.scrubSecondsPerScreen;
        t.delta = delta;
        let text = `${delta < 0 ? '−' : '+'}${formatTime(Math.abs(delta))}`;
        if (t.startSeconds !== null && t.length) {
            const target = Math.min(Math.max(t.startSeconds + delta, 0), t.length);
            text += `  ·  ${formatTime(target)} / ${formatTime(t.length)}`;
        }
        showPill(text);
    }

    function endScrub(t) {
        if (t.startSeconds !== null && t.length && Math.abs(t.delta) >= 1) {
            seekTo(t.view, t.startSeconds + t.delta, t.length);
            hidePill(600);
        } else {
            hidePill(0);
        }
    }

    function endTouch(t, lifted) {
        clearTimeout(t.holdTimer);
        if (t.mode === 'hold') {
            endHold(t);
        } else if (t.mode === 'scrub') {
            if (lifted) {
                endScrub(t);
            } else {
                hidePill(0);
            }
        } else if (t.mode === 'pending' && lifted) {
            onTap(t.x, t.view);
        }
    }

    // ---- input ----------------------------------------------------------------------------------------

    document.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'touch' || !e.isTrusted) {
            return; // Mouse and pen as before; our own replayed taps go through to Jellyfin.
        }
        try {
            const view = videoAreaView(e.target);
            if (!view) {
                return;
            }
            e.stopPropagation();
            if (touch) {
                // A second finger: not a gesture we handle; end whatever the first one was doing.
                endTouch(touch, false);
                touch = { id: e.pointerId, mode: 'ignored' };
                return;
            }
            touch = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, dx: 0, view, mode: 'pending', holdTimer: 0 };
            if (config.holdToSpeedUp) {
                touch.holdTimer = setTimeout(startHold, HOLD_MS);
            }
        } catch (err) {
            touch = null;
            log('error, leaving this touch to Jellyfin', err);
        }
    }, true);

    document.addEventListener('pointermove', (e) => {
        const t = touch;
        if (!t || e.pointerId !== t.id || t.mode === 'ignored') {
            return;
        }
        try {
            const dx = e.clientX - t.x0;
            const dy = e.clientY - t.y0;
            t.x = e.clientX;
            t.dx = dx;
            if (t.mode === 'pending' && Math.hypot(dx, dy) > TAP_MOVE_PX) {
                clearTimeout(t.holdTimer);
                const sideways = Math.abs(dx) > SWIPE_START_PX && Math.abs(dx) > Math.abs(dy) * 1.5;
                if (config.swipeToScrub && sideways && positionSlider(t.view)) {
                    startScrub(t);
                } else {
                    t.mode = 'moved';
                }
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
    document.addEventListener('pointerup', onPointerEnd, true);
    document.addEventListener('pointercancel', onPointerEnd, true);

    // Stop the browser turning touches on the video into scrolling, zooming, clicks or a double-click
    // (which would toggle fullscreen). Only for one finger on the bare video area.
    document.addEventListener('touchstart', (e) => {
        try {
            if (e.touches.length === 1 && videoAreaView(e.target)) {
                e.preventDefault();
            }
        } catch (err) {
            log('error', err);
        }
    }, { capture: true, passive: false });

    // ---- what you see ---------------------------------------------------------------------------------

    let overlay = null;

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
.pg-show { opacity: 1; }
.pg-center.pg-show { transform: scale(1); }`;
            document.head.appendChild(style);
            overlay = document.createElement('div');
            overlay.className = 'pg-overlay';
            overlay.innerHTML = '<div class="pg-bubble pg-left"><span></span></div>'
                + '<div class="pg-bubble pg-right"><span></span></div>'
                + '<div class="pg-pill"></div><div class="pg-center"></div>';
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

    log(`${config.version} loaded`);
})();
