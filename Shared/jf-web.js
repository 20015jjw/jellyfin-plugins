// Shared helpers for the plugins' page scripts in the Jellyfin web client.
//
// Shared source: each plugin embeds this file and serves it in the same block as its own script, after its
// settings and before the script itself (see Shared/PageScript.cs). So each plugin has its own copy at
// runtime and JF_WEB stays inside that block, out of the page's global scope.
const JF_WEB = (function () {
    'use strict';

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

    return { playbackManagerLookup };
})();
