window.__ModuleLoader__.load({ id: "dsh-understudy", factory: (require) => {
        var React = require("react");
        // The host's own UI kit, declared in package.json's `dsh.client.external`.
        // Reusing it is what keeps this plugin's page looking like the Host's own
        // pages instead of a lookalike: Switch, Menu, Button, Input, Tag,
        // SegmentedControl and the icon set are the SAME components the Host's own
        // pages render, with the same measurements and the same theme tokens.
        //
        // Resolved defensively: a host that does not serve the module gets a
        // degraded page (plain controls) rather than a plugin that fails to load.
        var primitives = null;
        try {
            primitives = require("@deepseek-ai/dsh-client-ui-primitives");
        }
        catch (e) {
            primitives = null;
            // A silent swallow here cost a live debugging session: the require is
            // seed-first in the Host's module table, so a throw means the table
            // itself changed shape — always say what it was.
            try {
                console.info("[dsh-understudy] host UI kit require failed: " + String((e && e.message) || e));
            }
            catch (_) { }
        }
        // Only the faces the page actually touches: a declared-but-missing
        // service keeps the whole plugin from activating (cordis fiber gate), so the
        // list stays as short as the page allows.
        var inject = ["slots", "remote", "remote.settings"];
        /* faces beyond this list are read through the optional ctx.get() lookup —
           never declared in `inject` and never touched as bare properties: a
           declared-but-missing service keeps the whole plugin from activating
           (cordis fiber gate), and direct property access on an undeclared name
           throws. */
        // Identity shared with the host half: the bundle-config key and the route
        // prefix both derive from the package name, so the two halves can only
        // ever name this plugin in one way.
        var PLUGIN_ID = "dsh-understudy";
        var ROUTE_PREFIX = "/plugins/" + PLUGIN_ID;
        // The build this bundle is: the package version, which scripts/check_sources.ts
        // (rule 8) refuses to let drift.
        var BUILD = "0.2.4";
        // ---- shared engine-state mirror (the page AND the model-menu row) --------
        //
        // Both surfaces read the same GET /conversation-mode/state answer: the page
        // paints the restore table from it, the model-menu row reads only whether
        // THIS session is demoted. Two independent pollers for one answer is one
        // more heartbeat per page and two clocks that drift apart, so the mirror is
        // ONE: single-flight, persisted listeners, and a backoff tail that also
        // covers failures. Any surface that needs fresh values calls
        // cmLoadEngineState() and subscribes with cmSubscribeEngineState().
        var cmEngineState = null;
        var cmStateListeners = [];
        var cmStateBusy = false;
        var cmStateFails = 0;
        /** The pending self-reschedule handle, so a host dispose can cancel it. */
        var cmStateTimer = null;
        /** Whether the shared poll tail is stopped (host disposed the plugin). */
        var cmStateStopped = false;
        /** Cadence of the shared state poll while the page is open. */
        var CM_STATE_MS = 5000;
        /** Cadence while the tab is hidden: a hidden page costs the Host nothing. */
        var CM_STATE_HIDDEN_MS = 30000;
        /** Backoff ceiling for a failing poll. */
        var CM_STATE_MAX_MS = 60000;
        /**
         * Fetch the engine snapshot once. Concurrent callers share the flight; a
         * failure backs off instead of hammering a reconnecting transport.
         */
        function cmLoadEngineState() {
            if (cmStateBusy)
                return Promise.resolve(cmEngineState);
            cmStateBusy = true;
            var request;
            try {
                request = fetch(ROUTE_PREFIX + "/conversation-mode/state", {
                    cache: "no-store", credentials: "same-origin",
                });
            }
            catch (e) {
                cmStateBusy = false;
                cmStateFails += 1;
                return Promise.resolve(cmEngineState);
            }
            if (!request || typeof request.then !== "function") {
                cmStateBusy = false;
                return Promise.resolve(cmEngineState);
            }
            return request.then(function (res) {
                return res && res.ok ? res.json() : null;
            }).then(function (body) {
                cmStateBusy = false;
                if (body) {
                    cmEngineState = body;
                    cmStateFails = 0;
                    cmStateListeners.forEach(function (fn) {
                        try {
                            fn();
                        }
                        catch (e) { }
                    });
                }
                return cmEngineState;
            }, function () {
                cmStateBusy = false;
                cmStateFails += 1;
                return cmEngineState;
            });
        }
        /** Repaint hook: called on every newer snapshot, survives every refresh. */
        function cmSubscribeEngineState(fn) {
            cmStateListeners.push(fn);
            return function () {
                var at = cmStateListeners.indexOf(fn);
                if (at >= 0)
                    cmStateListeners.splice(at, 1);
            };
        }
        /**
         * Stop the shared poll for good: the Host disposed this plugin's fiber, so
         * nothing may keep talking to it. Cancels the pending self-reschedule and
         * drops every repaint listener; the mirror cannot be restarted afterwards
         * (a disposed plugin's face is never re-applied — a re-install builds a
         * fresh face).
         */
        function cmStopEngineState() {
            cmStateStopped = true;
            if (cmStateTimer !== null) {
                try {
                    clearTimeout(cmStateTimer);
                }
                catch (e) { /* a stub handle has no clear */ }
                cmStateTimer = null;
            }
            cmStateListeners.splice(0, cmStateListeners.length);
        }
        /**
         * The shared poll's tail. A hidden tab schedules the next wake but does not
         * talk to the Host at all, and a visible one resumes immediately; a failing
         * poll backs off instead of hammering a reconnecting transport.
         */
        function cmStateTick() {
            // A stopped mirror (host disposed this plugin's fiber) never re-arms:
            // a self-rescheduling loop left behind would keep polling a Host that
            // no longer serves this plugin, and in a test harness it is exactly
            // what keeps the process alive past its last assertion.
            if (cmStateStopped)
                return;
            var hidden = false;
            try {
                hidden = document.hidden === true;
            }
            catch (e) {
                hidden = false;
            }
            var delay = hidden ? CM_STATE_HIDDEN_MS
                : (cmStateFails === 0 ? CM_STATE_MS : Math.min(CM_STATE_MS * Math.pow(2, cmStateFails), CM_STATE_MAX_MS));
            cmStateTimer = setTimeout(function () {
                cmStateTimer = null;
                var visibleNow = false;
                try {
                    visibleNow = document.hidden !== true;
                }
                catch (e) {
                    visibleNow = true;
                }
                if (visibleNow)
                    void cmLoadEngineState();
                cmStateTick();
            }, delay);
        }
        // A hidden tab idles the mirror (it does not talk to the Host at all);
        // coming back visible must refresh AT ONCE, not wait out the 30 s hidden
        // interval. One document-level listener serves every surface that reads
        // the mirror; it is installed with the poll tail and never removed (the
        // mirror lives as long as the bundle does).
        try {
            document.addEventListener("visibilitychange", function () {
                if (cmStateStopped)
                    return;
                var visible = false;
                try {
                    visible = document.hidden !== true;
                }
                catch (e) {
                    visible = true;
                }
                if (visible) {
                    // Cancel the pending hidden-interval wake: the immediate fetch
                    // supersedes it, and letting it fire too would double-poll.
                    if (cmStateTimer !== null) {
                        try {
                            clearTimeout(cmStateTimer);
                        }
                        catch (e) { /* a stub handle has no clear */ }
                        cmStateTimer = null;
                    }
                    void cmLoadEngineState();
                    cmStateTick();
                }
            });
        }
        catch (e) { /* no document face in this environment */ }
        /** Whether one session id sits in an open demotion episode right now. */
        function cmDemotedOf(state, sessionId) {
            if (!state || !sessionId)
                return false;
            if (Array.isArray(state.demoted)) {
                for (var i = 0; i < state.demoted.length; i += 1) {
                    if (state.demoted[i] && state.demoted[i].sessionId === sessionId)
                        return true;
                }
            }
            // A parked waiter is the wake loop's, but its episode is open all the same.
            if (Array.isArray(state.waiting)) {
                for (var j = 0; j < state.waiting.length; j += 1) {
                    if (state.waiting[j] && state.waiting[j].sessionId === sessionId)
                        return true;
                }
            }
            return false;
        }
        /** The original route recorded for one session's open episode, or null. */
        function cmOriginalOf(state, sessionId) {
            if (!state || !sessionId)
                return null;
            if (Array.isArray(state.demoted)) {
                for (var i = 0; i < state.demoted.length; i += 1) {
                    var row = state.demoted[i];
                    if (row && row.sessionId === sessionId && row.original)
                        return row.original;
                }
            }
            if (Array.isArray(state.waiting)) {
                for (var j = 0; j < state.waiting.length; j += 1) {
                    var parkedRow = state.waiting[j];
                    if (parkedRow && parkedRow.sessionId === sessionId && parkedRow.original)
                        return parkedRow.original;
                }
            }
            return null;
        }
        /** Whether one session sits in the parked waiter set (plan reset / backoff). */
        function cmWaitingOf(state, sessionId) {
            if (!state || !sessionId || !Array.isArray(state.waiting))
                return null;
            for (var i = 0; i < state.waiting.length; i += 1) {
                var row = state.waiting[i];
                if (row && row.sessionId === sessionId)
                    return row;
            }
            return null;
        }
        /**
         * The fallback TARGET projected for one session — what the row's value
         * shows while nothing is demoted: the per-session override when the
         * engine carries one, the resolved lane's head otherwise, null when the
         * lane is empty (the picker is still usable; it writes an override).
         */
        function cmFallbackOf(state, sessionId) {
            if (!state || !sessionId || !Array.isArray(state.fallbacks))
                return null;
            for (var i = 0; i < state.fallbacks.length; i += 1) {
                var row = state.fallbacks[i];
                if (row && row.sessionId === sessionId) {
                    var route = row.route;
                    if (route && typeof route.provider === "string") {
                        return typeof route.model === "string" ? route.provider + "/" + route.model : null;
                    }
                    return null;
                }
            }
            return null;
        }
        /** POST /conversation-mode/manual — the row's one write path. */
        function cmManual(sessionId, payload) {
            var request;
            try {
                request = fetch(ROUTE_PREFIX + "/conversation-mode/manual", {
                    method: "POST", credentials: "same-origin", cache: "no-store",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(Object.assign({ sessionId: sessionId }, payload)),
                });
            }
            catch (e) {
                request = null;
            }
            if (!request || typeof request.then !== "function") {
                return Promise.resolve({ ok: false, reason: "offline" });
            }
            return request.then(function (res) {
                return res && res.ok ? res.json() : { ok: false, reason: "unreachable" };
            }, function () {
                return { ok: false, reason: "unreachable" };
            });
        }
        /** Route label the whole client spells one way: provider/model. */
        function cmRouteLabel(route) {
            if (!route || typeof route.provider !== "string" || typeof route.model !== "string")
                return null;
            return route.provider + "/" + route.model;
        }
        /** POST /conversation-mode/continue — the play key's one write path. */
        function cmContinue(sessionId) {
            var request;
            try {
                request = fetch(ROUTE_PREFIX + "/conversation-mode/continue", {
                    method: "POST", credentials: "same-origin", cache: "no-store",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ sessionId: sessionId }),
                });
            }
            catch (e) {
                request = null;
            }
            if (!request || typeof request.then !== "function") {
                return Promise.resolve({ ok: false, reason: "offline" });
            }
            return request.then(function (res) {
                return res && res.ok ? res.json() : { ok: false, reason: "unreachable" };
            }, function () {
                return { ok: false, reason: "unreachable" };
            });
        }
        // The settings namespace, mirrored from the Host so the page reads the same
        // values the engine does. `sectionListeners` are persistent subscribers: the
        // page re-reads the namespace when a poll (or a write) brings a newer value,
        // instead of painting a stale one.
        var namespaceFlags = null;
        var namespaceRevision;
        var sectionListeners = [];
        var loadNamespaceFlags = function () { };
        // UI locale for every user-facing string in this bundle: "hans", "hant"
        // or "en". The old per-section checks keyed on indexOf("zh") === 0,
        // which served the Simplified strings to Traditional Chinese users
        // (zh-Hant-TW, zh-TW, zh-HK, zh-MO). Subtag rule: a "hant" script tag or
        // a TW/HK/MO region means Traditional; any other zh-* is Simplified
        // (bare "zh" defaults to Simplified, the language's default script).
        // Deliberately uncached: navigator.language is read per call, which
        // keeps multi-boot test harnesses honest at a string-compare's cost.
        function mfxUiLocale() {
            var lang = "";
            try {
                lang = String(navigator.language || "").toLowerCase();
            }
            catch (e) { }
            if (lang.indexOf("zh") !== 0)
                return "en";
            if (lang.indexOf("hant") !== -1 || /^zh-(?:hant-)?(?:tw|hk|mo)(?:-|$)/.test(lang))
                return "hant";
            return "hans";
        }
        /** One user-facing string, Simplified / Traditional / English. */
        function mfxTr(hans, hant, en) {
            var l = mfxUiLocale();
            return l === "hant" ? hant : l === "hans" ? hans : en;
        }
        /**
         * Whether the claude-style theme is live on this page. The theme scopes
         * its whole stylesheet under a body attribute it sets on activation and
         * removes on deactivation, so the attribute IS the live flag. Read per
         * call, never cached: the theme can start after this plugin did, and a
         * stale answer would keep the host-shaped list on a page the theme has
         * already taken over (or the reverse).
         */
        function cmClaudeStyleActive() {
            try {
                return document.body !== null && document.body !== undefined
                    && document.body.hasAttribute("data-dsh-claude-style") === true;
            }
            catch (e) {
                return false;
            }
        }
        /**
         * Whether DS Bot (the `ds-bot` plugin) owns this page. DS Bot mounts its own
         * left column (`.bt-leftcol`, a direct body child) before the conversation
         * and marks the host composer card with `data-bt-composer`; it also shadows
         * the host's model picker (`conversation.input.model`) with nothing — a Bot's
         * model lives in its details panel — so this plugin's model-menu rows never
         * mount there. Read per call, never cached: ds-bot registers after this
         * plugin and the marker commits after the first composer render.
         */
        var CM_DSBOT_MARKER = ".bt-leftcol";
        function cmDsBotActive() {
            try {
                return typeof document !== "undefined" && document !== null
                    && document.querySelector(CM_DSBOT_MARKER) !== null;
            }
            catch (e) {
                return false;
            }
        }
        /** Waiters for DS Bot to appear, served by one shared observer. */
        var cmDsBotWatchers = [];
        var cmDsBotObserver = null;
        var cmDsBotSeen = false;
        /**
         * Call `fn` once DS Bot is on the page (at once when it already is). The
         * dock item renders in the same pass as the composer, so on a cold boot it
         * can run BEFORE the marker commits, and a `null` returned then must not be
         * final. One observer on the body's OWN children serves every waiter (DS
         * Bot's column is a direct child, so no subtree walk) and disconnects
         * itself once seen; on a page without DS Bot it costs one matches() per
         * body-level insertion. Returns the unsubscribe.
         */
        function cmWatchDsBot(fn) {
            if (cmDsBotSeen || cmDsBotActive()) {
                cmDsBotSeen = true;
                try {
                    fn();
                }
                catch (e) { }
                return function () { };
            }
            cmDsBotWatchers.push(fn);
            if (cmDsBotObserver === null) {
                try {
                    if (typeof MutationObserver !== "function" || typeof document === "undefined" || document.body === null) {
                        return function () {
                            var at = cmDsBotWatchers.indexOf(fn);
                            if (at >= 0)
                                cmDsBotWatchers.splice(at, 1);
                        };
                    }
                    cmDsBotObserver = new MutationObserver(function (records) {
                        for (var i = 0; i < records.length; i += 1) {
                            var added = records[i].addedNodes || [];
                            for (var j = 0; j < added.length; j += 1) {
                                var node = added[j];
                                if (!node || node.nodeType !== 1)
                                    continue;
                                var hit = false;
                                try {
                                    hit = node.matches(CM_DSBOT_MARKER);
                                }
                                catch (e) {
                                    hit = false;
                                }
                                if (!hit)
                                    continue;
                                cmDsBotSeen = true;
                                var waiters = cmDsBotWatchers.splice(0, cmDsBotWatchers.length);
                                waiters.forEach(function (waiter) { try {
                                    waiter();
                                }
                                catch (e) { } });
                                try {
                                    cmDsBotObserver.disconnect();
                                }
                                catch (e) { }
                                return;
                            }
                        }
                    });
                    cmDsBotObserver.observe(document.body, { childList: true });
                }
                catch (e) {
                    cmDsBotObserver = null;
                }
            }
            return function () {
                var at = cmDsBotWatchers.indexOf(fn);
                if (at >= 0)
                    cmDsBotWatchers.splice(at, 1);
            };
        }
        // The status-dot palette the revive list shares with the Host's own
        // sidebar, so a row reads like its twin in the list on the left.
        var MFX_RUNNING = "#34a853";
        var MFX_IDLE = "#8a8f98";
        var MFX_WARN = "#d68020";
        var MFX_ERROR = "#c64040";
        // The schedule editor is a second-level window, mounted through the Host's
        // own portal so it sits in the document rather than inside the settings
        // card's clipped flow. Resolved defensively: a Host without react-dom
        // simply renders no dialog, and the page itself keeps working.
        var createPortalFn = null;
        try {
            createPortalFn = require("react-dom").createPortal;
        }
        catch (e) { }
        async function apply(ctx, config) {
            // One line a user (or their agent) can grep the console for to answer
            // "is the plugin even running on this page?"
            try {
                console.info("[dsh-understudy] " + BUILD + " active");
            }
            catch (e) { }
            // The settings mirror is polled so the page stays in sync with the Host's
            // own value. During a connection disturbance this is exactly the traffic
            // that must not pile up: one describe in flight at most, and an escalating
            // backoff while the host rejects, instead of a fresh attempt every 4s
            // into a reconnecting transport.
            var nsBusy = false;
            var nsFails = 0;
            // ---- the settings mirror -------------------------------------------
            loadNamespaceFlags = function () {
                if (nsBusy)
                    return;
                nsBusy = true;
                var describe;
                try {
                    if (!ctx.remote || !ctx.remote.settings || !ctx.remote.settings.describe) {
                        nsBusy = false;
                        return;
                    }
                    describe = Promise.resolve(ctx.remote.settings.describe());
                }
                catch (e) {
                    nsBusy = false;
                    return;
                }
                return describe.then(function (res) {
                    nsBusy = false;
                    nsFails = 0;
                    var view = res && res.value !== undefined ? res.value : res;
                    var namespaces = view && view.namespaces ? view.namespaces : [];
                    for (var i = 0; i < namespaces.length; i++) {
                        var entry = namespaces[i];
                        if ((entry.ns || entry.name || entry.id) !== PLUGIN_ID)
                            continue;
                        if (entry.revision !== undefined)
                            namespaceRevision = entry.revision;
                        var value = entry.value !== undefined ? entry.value : entry;
                        if (value && typeof value === "object") {
                            namespaceFlags = value;
                            // Persistent subscribers: these are repaint hooks that
                            // must survive every refresh, not one-shot callbacks.
                            sectionListeners.forEach(function (fn) {
                                try {
                                    fn();
                                }
                                catch (e) { }
                            });
                        }
                        break;
                    }
                }).catch(function () {
                    nsBusy = false;
                    nsFails++;
                });
            };
            var nsPoll = function () {
                loadNamespaceFlags();
                setTimeout(nsPoll, nsFails === 0 ? 4000 : Math.min(4000 * Math.pow(2, nsFails), 60000));
            };
            // The page reads the namespace synchronously at mount; take the first
            // mirror (bounded) so a page loaded after a settings change shows the
            // stored values. The poll below keeps later changes in sync.
            await Promise.race([
                loadNamespaceFlags() || Promise.resolve(),
                new Promise(function (resolve) { setTimeout(resolve, 2000); }),
            ]);
            nsPoll();
            var cmT = function (zh, hant, en) {
                return mfxTr(zh, hant, en);
            };
            /**
             * Recency in the sidebar's own words ("3小时", "10分钟", not a full
             * timestamp): the wake list is meant to read like the list on the
             * left, and a wall-clock date does not.
             */
            var cmAgo = function (at) {
                var then = Number(at);
                if (!isFinite(then) || then <= 0)
                    return "";
                var diff = Date.now() - then;
                if (diff < 60 * 1000)
                    return cmT("刚刚", "剛剛", "now");
                var minutes = Math.floor(diff / 60000);
                if (minutes < 60)
                    return cmT(minutes + "分钟", minutes + "分鐘", minutes + "min");
                var hours = Math.floor(minutes / 60);
                if (hours < 24)
                    return cmT(hours + "小时", hours + "小時", hours + "h");
                var days = Math.floor(hours / 24);
                if (days < 30)
                    return cmT(days + "天", days + "天", days + "d");
                var months = Math.floor(days / 30);
                if (months < 12)
                    return cmT(months + "个月", months + "個月", months + "mo");
                return cmT(Math.floor(months / 12) + "年", Math.floor(months / 12) + "年", Math.floor(months / 12) + "y");
            };
            /** Device mirror, written only when the Host refuses a lane write. */
            var CM_LOCAL_KEY = "understudy-conversation-lane";
            /** Device mirror for the schedule list, for the same reason. */
            var CM_PROFILES_KEY = "understudy-conversation-profiles";
            /**
             * A schedule write that the Host has not echoed back yet.
             *
             * The page polls the namespace every few seconds. Without this slot a poll
             * that lands between the write and the Host applying it reads the OLD list
             * and paints it back, so a schedule the user just added disappears and
             * reappears ("flickering"). While a write is outstanding the local value
             * wins; it is dropped as soon as the Host echoes the same bytes, or after
             * a grace period so a silently dropped write cannot pin the page forever.
             */
            var cmProfilesPending = null;
            /** The Host refused a schedule write: the device mirror is the truth. */
            var cmProfilesLocalOnly = false;
            // WHEN the Host last refused the schedule write. The device mirror is a
            // fallback for THAT refusal, not a second source of truth: after
            // CM_MIRROR_TTL_MS the mirror steps aside and the Host's value is read
            // again, so a Host that comes back is not shadowed forever.
            var cmProfilesLocalOnlyAt = 0;
            var CM_MIRROR_TTL_MS = 10 * 60 * 1000;
            /** One lane entry: `provider/model`, or `provider/model/effort`. */
            var CM_ENTRY_RE = /^[^\s\/]+\/[^\s\/]+(?:\/[^\s\/]+)?$/;
            /** A refused lane write is outstanding: the mirror beats the poll. */
            var cmLocalOnly = false;
            // ---- the Host UI kit, or a same-contract stand-in ----------------
            //
            // One object, resolved once. `degraded` records which one we got:
            // the real Host components when the module table serves them, or a
            // plain-element stand-in with the same props contract when it does
            // not. Callers never branch on it — every control works either way.
            //
            // NEVER null: a kit missing any of the three structural components
            // (Switch / Button / SegmentedControl) yields the degraded kit —
            // same-contract plain elements themed through the Host's tokens —
            // because `degraded` is a fact to carry, not a reason to crash. A
            // null here would take the whole page down with a
            // TypeError from the first `kit.Switch` read, which is the opposite
            // of the degradation this page promises.
            var cmKit = (function () {
                var h = React.createElement;
                var kit = primitives === null || primitives === undefined ? {} : primitives;
                // A Host component is a function (plain) OR a forwarded/memo
                // component — an OBJECT carrying `render` and/or a React $$typeof
                // brand. Button ships as React.forwardRef, so a typeof==="function"
                // check is true for Switch but false for Button, and the page
                // degraded itself on the real host while every seed check passed.
                // Measured in the live console before this fix:
                //   resolved=object Switch=function Button=object complete=false
                var isComponent = function (value) {
                    if (typeof value === "function")
                        return true;
                    // forwardRef/memo are objects with a render FUNCTION; a bare
                    // $$typeof brand without one (a lazy payload) is not renderable
                    // here and must take the degraded path.
                    return value !== null && value !== undefined && typeof value === "object"
                        && typeof value.render === "function";
                };
                var has = function (name) { return isComponent(kit[name]); };
                var complete = has("Switch") && has("Button") && has("SegmentedControl");
                // The kit resolves from the shell's static module table, not from
                // node_modules — a node-side `require.resolve` MISSING here proves
                // nothing about the browser. But resolution is a runtime fact the
                // source-level gates cannot pin, so the degradation says its name:
                // this line in the console is the observable half of that contract,
                // carrying the per-component shape so the next shape surprise reads
                // itself instead of hiding behind "UNAVAILABLE".
                try {
                    console.info("[dsh-understudy] host UI kit " + (complete ? "resolved" : "UNAVAILABLE — plain fallback controls")
                        + " (Switch=" + typeof kit.Switch + " Button=" + typeof kit.Button
                        + " SegmentedControl=" + typeof kit.SegmentedControl + ")");
                }
                catch (e) { }
                var iconNames = [
                    "IconDragHandleOutlineRegular", "IconChevronUpOutlineRegular",
                    "IconChevronDownOutlineRegular", "IconCloseOutlineRegular",
                    "IconRefreshOutlineRegular", "IconClockOutlineRegular",
                    "IconPlanOutlineRegular", "IconPlayOutlineRegular",
                ];
                if (!complete) {
                    // Degraded kit: plain elements with the same props contract
                    // (checked/onChange, disabled/onClick/children, value/options/
                    // onChange/label). Icons are null so the page's existing
                    // `=== null` fallbacks (text glyphs) kick in.
                    var icons0 = {};
                    iconNames.forEach(function (name) { icons0[name] = null; });
                    return {
                        degraded: true,
                        Switch: function (p) {
                            return h("input", {
                                type: "checkbox", checked: p.checked === true,
                                disabled: p.disabled === true, "aria-label": p.label,
                                onChange: function () { p.onChange(p.checked !== true); },
                            });
                        },
                        Button: function (p) {
                            return h("button", {
                                type: "button", disabled: p.disabled === true,
                                onClick: p.onClick, className: p.className, id: p.id,
                            }, p.children);
                        },
                        SegmentedControl: function (p) {
                            return h("select", {
                                id: p.id, value: p.value, "aria-label": p.label,
                                disabled: p.disabled === true,
                                onChange: function (e) { p.onChange(e.target.value); },
                            }, (p.options || []).map(function (o) {
                                return h("option", { key: o.value, value: o.value }, o.label);
                            }));
                        },
                        Input: null,
                        Menu: null,
                        Tag: null,
                        icons: icons0,
                        tag: function (tone, text) {
                            return h("span", { "data-mfx-tag": tone, style: { fontSize: "11px", opacity: 0.8 } }, text);
                        },
                    };
                }
                var icons = {};
                iconNames.forEach(function (name) { icons[name] = has(name) ? kit[name] : null; });
                return {
                    degraded: false,
                    Switch: kit.Switch,
                    Button: kit.Button,
                    SegmentedControl: kit.SegmentedControl,
                    Input: has("Input") ? kit.Input : null,
                    Menu: has("Menu") ? kit.Menu : null,
                    Tag: has("Tag") ? kit.Tag : null,
                    icons: icons,
                    /** A Tag that degrades to a bare span, so callers never branch. */
                    tag: function (tone, text) {
                        return has("Tag")
                            ? h(kit.Tag, { tone: tone }, text)
                            : h("span", { "data-mfx-tag": tone, style: { fontSize: "11px", opacity: 0.8 } }, text);
                    },
                };
            })();
            // ---- storage ---------------------------------------------------
            /** Two entries are the same route when provider and model match. */
            function cmEntryKey(entry) {
                var parts = String(entry).split("/");
                return (parts[0] || "") + "/" + (parts[1] || "");
            }
            /** The lane in the shape the host half parses. */
            function cmParseLane(raw) {
                var out = [];
                var seen = {};
                var pieces = (raw === null || raw === undefined ? "" : String(raw)).split(/[\n,]+/);
                for (var i = 0; i < pieces.length; i++) {
                    var entry = pieces[i].trim();
                    if (entry.length === 0)
                        continue;
                    if (!CM_ENTRY_RE.test(entry))
                        continue;
                    var key = cmEntryKey(entry);
                    if (seen[key] === true)
                        continue;
                    seen[key] = true;
                    out.push(entry);
                }
                return out;
            }
            /** The config-form face, when this Host serves one (read-only here). */
            function cmForm() {
                try {
                    var forms = typeof ctx.get === "function" ? ctx.get("configForms") : null;
                    if (!forms || typeof forms.get !== "function")
                        return null;
                    return forms.get(PLUGIN_ID) || null;
                }
                catch (e) {
                    return null;
                }
            }
            function cmSnapshot() {
                var form = cmForm();
                if (form === null || typeof form.getSnapshot !== "function")
                    return null;
                try {
                    return form.getSnapshot() || null;
                }
                catch (e) {
                    return null;
                }
            }
            /** One field's value: the form snapshot, then the namespace mirror. */
            function cmField(key, fallback) {
                var snap = cmSnapshot();
                var value = snap && snap.value ? snap.value[key] : undefined;
                if (value === undefined && namespaceFlags)
                    value = namespaceFlags[key];
                return value === undefined ? fallback : value;
            }
            /**
             * The extra schedules as the page edits them.
             *
             * One JSON setting (`conversationModeProfiles`) rather than a schema field
             * per profile: the list is user-owned data whose length changes, and a
             * fixed set of fields could not grow. A malformed value reads as "no
             * extra profiles" instead of blanking the page.
             */
            /** Parse one JSON schedule list (Host value or device mirror). */
            function cmParseProfilesRaw(raw) {
                if (typeof raw !== "string" || raw.trim().length === 0)
                    return [];
                try {
                    var list = JSON.parse(raw);
                    if (!Array.isArray(list))
                        return [];
                    return list.filter(function (item) { return item !== null && typeof item === "object"; }).map(function (item) {
                        // modelClasses round-trips as the comma text the editor edits;
                        // the engine also accepts the array shape, so normalize both.
                        var classes = [];
                        if (Array.isArray(item.modelClasses)) {
                            classes = item.modelClasses.filter(function (c) { return typeof c === "string"; });
                        }
                        else if (typeof item.modelClasses === "string") {
                            classes = item.modelClasses.split(",").map(function (c) { return c.trim(); }).filter(function (c) { return c.length > 0; });
                        }
                        return {
                            name: typeof item.name === "string" ? item.name : "",
                            windows: Array.isArray(item.windows) ? item.windows.filter(function (w) { return typeof w === "string"; }) : [],
                            lane: cmParseLane(typeof item.lane === "string" ? item.lane : ""),
                            modelClasses: classes.join(","),
                            buckets: Array.isArray(item.buckets) ? item.buckets.filter(function (b) { return typeof b === "string"; }) : [],
                        };
                    });
                }
                catch (e) {
                    return [];
                }
            }
            /** Friendly names for the plan buckets a profile may watch.
             *  Anything outside the table falls back to its raw key. */
            var CM_BUCKET_LABELS = {
                "zai:fiveHour": "智谱·5 小时",
                "zai:weekly": "智谱·周",
                "kimi:5h": "Kimi·5 小时",
                "kimi:weekly": "Kimi·周",
                "kimi:monthly": "Kimi·月",
            };
            /** The raw key of a bucket, labeled when the table knows it. */
            function cmBucketLabel(key) {
                var label = CM_BUCKET_LABELS[key];
                return typeof label === "string" ? label : key;
            }
            /**
             * The bucket options the profile editor offers: every
             * `provider:window` key the live cost-meter snapshot knows, labeled
             * through CM_BUCKET_LABELS. `engine` is the conversation-mode state
             * snapshot; the meter's own state rides it (costMeter.codingPlans).
             */
            function cmBucketOptions(engine) {
                var options = [];
                var providers = engine !== null && engine !== undefined && typeof engine === "object"
                    ? engine.costMeter : null;
                if (providers === null || providers === undefined || typeof providers !== "object")
                    return options;
                providers = providers.codingPlans;
                if (providers === null || providers === undefined || typeof providers !== "object")
                    return options;
                for (var provider in providers) {
                    if (!Object.prototype.hasOwnProperty.call(providers, provider))
                        continue;
                    var plan = providers[provider];
                    var windows = plan !== null && plan !== undefined && typeof plan === "object" ? plan.windows : null;
                    // TWO shapes flow through here: the meter itself (and the state
                    // route) expose windows as an OBJECT (key -> reading/true), but an
                    // older Host may serialize a plain key ARRAY. Enumerate both: an
                    // array yields its string elements as keys, an object yields its
                    // own property names - an array misread as an object would emit
                    // index keys ("zai:0"), which is the defect this guards.
                    if (Array.isArray(windows)) {
                        for (var wi = 0; wi < windows.length; wi++) {
                            var wkey = typeof windows[wi] === "string" ? windows[wi] : "";
                            if (wkey.length === 0)
                                continue;
                            var wopt = provider + ":" + wkey;
                            if (options.some(function (option) { return option.key === wopt; }))
                                continue;
                            options.push({ key: wopt, label: cmBucketLabel(wopt) });
                        }
                        continue;
                    }
                    if (windows === null || windows === undefined || typeof windows !== "object")
                        continue;
                    for (var window in windows) {
                        if (!Object.prototype.hasOwnProperty.call(windows, window))
                            continue;
                        var key = provider + ":" + window;
                        if (options.some(function (option) { return option.key === key; }))
                            continue;
                        options.push({ key: key, label: cmBucketLabel(key) });
                    }
                }
                return options;
            }
            /**
             * Put one schedule into the list: a NEW one goes LAST because the engine
             * resolves matches from the back (later wins); an edit keeps its place.
             * Pure, so the smoke can prove the ordering without a DOM.
             */
            function cmAppendSchedule(list, entry, index) {
                var next = list.slice();
                if (index < 0)
                    next.push(entry);
                else
                    next[index] = entry;
                return next;
            }
            /** The schedules the page edits: an in-flight write wins, then a refused
             *  one on this device, then the Host value. */
            function cmReadProfiles() {
                if (cmProfilesPending !== null && Date.now() - cmProfilesPending.at < 15000) {
                    return cmProfilesPending.parsed;
                }
                if (cmProfilesPending !== null)
                    cmProfilesPending = null;
                if (cmProfilesLocalOnly && Date.now() - cmProfilesLocalOnlyAt < CM_MIRROR_TTL_MS) {
                    var mirrored = null;
                    try {
                        mirrored = window.localStorage.getItem(CM_PROFILES_KEY);
                    }
                    catch (e) {
                        mirrored = null;
                    }
                    if (typeof mirrored === "string" && mirrored.length > 0)
                        return cmParseProfilesRaw(mirrored);
                }
                return cmParseProfilesRaw(cmField("conversationModeProfiles", ""));
            }
            /** The lane list the editor is currently pointed at. */
            function cmActiveLane(form) {
                if (form.active < 0)
                    return form.lane;
                var profile = form.profiles[form.active];
                return profile === undefined ? [] : profile.lane;
            }
            /**
             * The mode, DERIVED — never a settings field. The engine reads its
             * policy off the lane in force at this minute (schedule window first,
             * then the all-day lane): a non-empty lane degrades down it, an empty
             * one waits for the plan. The page mirrors that same rule from the
             * engine's snapshot instead of carrying a second copy of the answer.
             */
            function cmModeOf(engine) {
                // No snapshot yet (first frames before the state fetch lands): null —
                // rendering "fallback" here could show the OPPOSITE of the truth
                // for a whole poll interval (an empty-lane deployment reads 等待).
                if (!engine || typeof engine !== "object")
                    return null;
                return engine.enabled !== false && engine.mode === "pause"
                    ? "pause" : "fallback";
            }
            /** The lane the host half should be using right now. */
            function cmReadLane() {
                var raw = null;
                try {
                    if (namespaceFlags && typeof namespaceFlags.conversationModeLane === "string") {
                        raw = namespaceFlags.conversationModeLane;
                    }
                }
                catch (e) {
                    raw = null;
                }
                // Prefer the mirror while a refused write is outstanding: the
                // namespace value is the OLD lane, and reading it would drop the
                // entries the user just added — silently, every 4 s poll.
                if (cmLocalOnly || raw === null) {
                    try {
                        var local = window.localStorage.getItem(CM_LOCAL_KEY);
                        if (local !== null && local !== undefined)
                            raw = local;
                    }
                    catch (e) { }
                }
                return cmParseLane(raw);
            }
            /**
             * Write one settings field through the Host.
             *
             * `remote.settings.update` is the path this plugin already ships and
             * the running Host accepts; `configForms` stays a READ source (its
             * `set()` resolves without persisting on this deployment, which made
             * the switch snap back).
             * @returns a promise settling to whether the Host accepted it.
             */
            function cmWrite(key, value) {
                var pending = null;
                try {
                    if (ctx.remote && ctx.remote.settings
                        && typeof ctx.remote.settings.update === "function") {
                        var patch = {};
                        patch[key] = value;
                        pending = ctx.remote.settings.update(PLUGIN_ID, patch, namespaceRevision);
                    }
                }
                catch (e) {
                    pending = null;
                }
                if (!pending || typeof pending.then !== "function") {
                    return Promise.resolve({ ok: false, offline: true, value: value });
                }
                return Promise.resolve(pending).then(function (res) {
                    if (res && res.ok) {
                        // Accepted: the namespace is the truth again.
                        cmLocalOnly = false;
                        try {
                            window.localStorage.removeItem(CM_LOCAL_KEY);
                        }
                        catch (e) { }
                        try {
                            loadNamespaceFlags();
                        }
                        catch (e) { }
                        return { ok: true, offline: false };
                    }
                    return { ok: false, offline: false, value: value };
                }, function () {
                    return { ok: false, offline: false, value: value };
                });
            }
            // The shared state poll runs for the whole activation: the page and the
            // model-menu row both repaint from its snapshot.
            void cmLoadEngineState().then(function () { cmStateTick(); }, function () { cmStateTick(); });
            // ---- the page ---------------------------------------------------
            function FallbackLanePage() {
                var h = React.createElement;
                var kit = cmKit;
                var statePair = React.useState(function () {
                    return {
                        lane: cmReadLane(),
                        enabled: cmField("conversationModeEnabled", true) !== false,
                        // Extra schedules layered over the all-day lane, plus which one
                        // the editor is currently pointed at (-1 = the default lane).
                        profiles: cmReadProfiles(),
                        active: -1,
                    };
                });
                var form = statePair[0];
                var setForm = statePair[1];
                // How many conversations THIS click may move. Kept separate from the
                // policy's wakeBatch on purpose: the batch size is the engine's
                // automatic cadence, while this is a one-off the user is asking for
                // right now ("switch back 5 of them"), and conflating the two would
                // silently change the automatic cadence as a side effect.
                var runCountPair = React.useState(function () { return 1; });
                var runCount = runCountPair[0];
                var setRunCount = runCountPair[1];
                // The schedule editor draft: null while the second-level window is
                // closed. Kept outside the form so an abandoned edit cannot touch what
                // the page (or the engine) currently sees.
                var draftPair = React.useState(function () { return null; });
                var draft = draftPair[0];
                var setDraft = draftPair[1];
                var noticePair = React.useState(function () { return { text: "", warn: false }; });
                var notice = noticePair[0];
                var setNotice = noticePair[1];
                // The namespace mirror lands a few seconds after mount (the first
                // describe() is async). Re-read on every arrival so a page opened
                // before the data cannot stay stuck on the empty lane — the field
                // report this page exists to fix.
                React.useEffect(function () {
                    var sync = function () {
                        var lane = cmReadLane();
                        var enabled = cmField("conversationModeEnabled", true) !== false;
                        var hostProfiles = cmField("conversationModeProfiles", "");
                        if (cmProfilesPending !== null && typeof hostProfiles === "string"
                            && hostProfiles === cmProfilesPending.value) {
                            cmProfilesPending = null;
                        }
                        var profiles = cmReadProfiles();
                        setForm(function (prev) {
                            // The peak fields ride along in the same comparison: a page
                            // that repainted only on lane/enabled/mode would sit on a stale
                            // schedule after another tab edited it.
                            var sameLane = lane.length === prev.lane.length
                                && lane.every(function (entry, i) { return entry === prev.lane[i]; })
                                && JSON.stringify(profiles) === JSON.stringify(prev.profiles);
                            if (sameLane && enabled === prev.enabled)
                                return prev;
                            return { lane: lane, enabled: enabled, profiles: profiles,
                                active: Math.min(prev.active, profiles.length - 1) };
                        });
                    };
                    sectionListeners.push(sync);
                    sync();
                    return function () {
                        var at = sectionListeners.indexOf(sync);
                        if (at >= 0)
                            sectionListeners.splice(at, 1);
                    };
                }, []);
                // ---- engine state (the restore half) -----------------------
                // The snapshot is the SHARED mirror (one poll serves this page and the
                // model-menu row), not a second fetcher: the cadence, the failure
                // backoff and the hidden-tab idle all live at the factory level.
                var enginePair = React.useState(function () { return cmEngineState; });
                var engine = enginePair[0];
                var setEngine = enginePair[1];
                var busyPair = React.useState(function () { return false; });
                var busy = busyPair[0];
                var setBusy = busyPair[1];
                React.useEffect(function () {
                    var live = true;
                    var sync = function () {
                        if (live && cmEngineState)
                            setEngine(cmEngineState);
                    };
                    var off = cmSubscribeEngineState(sync);
                    void cmLoadEngineState();
                    return function () {
                        live = false;
                        off();
                    };
                }, []);
                // ---- the model catalog (for the picker) --------------------
                var catalogPair = React.useState(function () { return null; });
                var catalog = catalogPair[0];
                var setCatalog = catalogPair[1];
                React.useEffect(function () {
                    var live = true;
                    var request;
                    try {
                        request = fetch(ROUTE_PREFIX + "/conversation-mode/models", { credentials: "same-origin" });
                    }
                    catch (e) {
                        return;
                    }
                    if (!request || typeof request.then !== "function")
                        return;
                    void request.then(function (res) {
                        return res && res.ok ? res.json() : null;
                    }).then(function (body) {
                        if (!live || !body || body.ok !== true)
                            return;
                        var groups = [];
                        var list = Array.isArray(body.groups) ? body.groups : [];
                        for (var i = 0; i < list.length; i++) {
                            var group = list[i];
                            if (!group || typeof group.id !== "string")
                                continue;
                            var models = [];
                            var entries = Array.isArray(group.models) ? group.models : [];
                            for (var j = 0; j < entries.length; j++) {
                                var model = entries[j];
                                if (!model || typeof model.id !== "string")
                                    continue;
                                models.push({
                                    id: model.id,
                                    name: typeof model.name === "string" ? model.name : model.id,
                                });
                            }
                            if (models.length === 0)
                                continue;
                            groups.push({
                                id: group.id,
                                name: typeof group.name === "string" ? group.name : group.id,
                                models: models,
                            });
                        }
                        setCatalog(groups);
                    }, function () { });
                    return function () { live = false; };
                }, []);
                /** Write the JSON schedule list, keeping the lane on screen when refused. */
                function commitProfiles(next) {
                    // The ONE place schedules reach the Host, so the one place to refuse a
                    // schedule with no route: the engine drops it silently and the chip would
                    // stay on screen for a policy that never applies. The dialog checks this
                    // too; the lane list's delete key reaches this without going through it.
                    var hollow = next.filter(function (profile) { return profile.lane.length === 0; });
                    if (hollow.length > 0) {
                        setNotice({ text: cmT("「" + hollow[0].name + "」还剩 0 条路线：至少留一条，或删掉这个方案。", "「" + hollow[0].name + "」還剩 0 條路線：至少留一條，或刪掉這個方案。", "" + hollow[0].name + " has no route left: keep one, or delete the schedule."), warn: true });
                        return;
                    }
                    setForm(function (prev) {
                        return { lane: prev.lane, enabled: prev.enabled, profiles: next, active: prev.active };
                    });
                    setNotice({ text: "", warn: false });
                    var encoded = JSON.stringify(next.map(function (profile) {
                        // The two conditions travel in the same JSON: classes as the
                        // comma list, buckets as the key array. Omitted when empty, so
                        // an untouched profile serializes exactly as it did before
                        // (the engine's empty = default reading keeps storage stable).
                        var entry = {
                            name: profile.name,
                            windows: profile.windows,
                            lane: profile.lane.join("\n"),
                        };
                        // Accept BOTH shapes: the editor keeps modelClasses as the comma
                        // text, but a profile read back from the Host (or an older device
                        // mirror) carries the array form the engine stores. Normalizing
                        // here is what makes the round-trip lossless.
                        var classes = Array.isArray(profile.modelClasses)
                            ? profile.modelClasses.filter(function (c) { return typeof c === "string"; })
                            : typeof profile.modelClasses === "string"
                                ? profile.modelClasses.split(",").map(function (c) { return c.trim(); }).filter(function (c) { return c.length > 0; })
                                : [];
                        if (classes.length > 0)
                            entry.modelClasses = classes;
                        if (Array.isArray(profile.buckets) && profile.buckets.length > 0)
                            entry.buckets = profile.buckets.slice();
                        return entry;
                    }));
                    cmProfilesPending = { value: encoded, parsed: next, at: Date.now() };
                    try {
                        window.localStorage.setItem(CM_PROFILES_KEY, encoded);
                    }
                    catch (e) { }
                    void cmWrite("conversationModeProfiles", encoded).then(function (result) {
                        if (result.ok) {
                            cmProfilesLocalOnly = false;
                            return;
                        }
                        cmProfilesLocalOnly = true;
                        cmProfilesLocalOnlyAt = Date.now();
                        setNotice({
                            text: cmT("宿主拒绝写入分时方案，改动只保存在本设备。", "宿主拒絕寫入分時方案，改動只儲存在本裝置。", "The Host refused the schedule write, so it is saved on this device only."),
                            warn: true,
                        });
                    });
                }
                function commitLane(next) {
                    if (form.active >= 0) {
                        // Editing an extra schedule: the lane lands in its own entry, and the
                        // all-day lane is left alone.
                        var profiles = form.profiles.map(function (profile, index) {
                            // The two conditions ride along: a lane edit inside a profile
                            // must not silently strip modelClasses/buckets.
                            return index === form.active
                                ? { name: profile.name, windows: profile.windows, lane: next, modelClasses: profile.modelClasses, buckets: profile.buckets }
                                : profile;
                        });
                        commitProfiles(profiles);
                        return;
                    }
                    setForm(function (prev) {
                        return { lane: next, enabled: prev.enabled, profiles: prev.profiles, active: prev.active };
                    });
                    setNotice({ text: "", warn: false });
                    void cmWrite("conversationModeLane", next.join("\n")).then(function (result) {
                        if (result.ok)
                            return;
                        if (result.offline) {
                            // No settings face at all: keep the edit on this device
                            // and say so, rather than pretending it reached the Host.
                            cmLocalOnly = true;
                            try {
                                window.localStorage.setItem(CM_LOCAL_KEY, next.join("\n"));
                            }
                            catch (e) { }
                            setNotice({
                                text: cmT("已保存在本设备：宿主设置写入不可用，服务端读不到这条降级路线。", "已儲存在本裝置：宿主設定寫入不可用，服務端讀不到這條降級路線。", "Saved on this device only — the Host settings write is unavailable, so the engine cannot see this lane."),
                                warn: true,
                            });
                            return;
                        }
                        // Refused: the lane stays on screen (dropping it would undo
                        // what the user just did) and the mirror keeps it here.
                        cmLocalOnly = true;
                        try {
                            window.localStorage.setItem(CM_LOCAL_KEY, next.join("\n"));
                        }
                        catch (e) { }
                        setNotice({
                            text: cmT("宿主拒绝写入，改动只保存在本设备。", "宿主拒絕寫入，改動只儲存在本裝置。", "The Host refused the write, so this lane is saved on this device only."),
                            warn: true,
                        });
                    });
                }
                /** Persist one policy field, reverting the control when refused. */
                function commitField(key, value) {
                    setNotice({ text: "", warn: false });
                    var previous = form.enabled;
                    setForm(function (prev) {
                        if (key === "conversationModeEnabled") {
                            // Spread the whole form: it carries profiles/active too, and dropping
                            // them here made the schedule chips crash on the very next render.
                            return Object.assign({}, prev, { enabled: value });
                        }
                        return prev;
                    });
                    void cmWrite(key, value).then(function (result) {
                        if (result.ok)
                            return;
                        // A switch the Host would not store must not LOOK accepted.
                        setForm(function (prev) {
                            if (key === "conversationModeEnabled") {
                                return Object.assign({}, prev, { enabled: previous });
                            }
                            return prev;
                        });
                        setNotice({
                            text: cmT("宿主拒绝写入，改动未保存。", "宿主拒絕寫入，改動未儲存。", "The Host refused the write, so nothing was saved."),
                            warn: true,
                        });
                    });
                }
                // The busy state renders on the NEXT React tick; two clicks inside
                // the same frame (double-tap, keyboard repeat) would both pass a
                // state-only guard, so the latch is synchronous and lives beside
                // the fetch it guards.
                var runLatch = false;
                /** Run one engine action and report what it actually did. */
                /**
                 * Payload for the NEXT runAction call. A module-scope carrier rather
                 * than a third argument so the restore button keeps the exact call
                 * shape the smoke pins (`runAction(path, describe)`); the value is
                 * consumed and cleared inside runAction, so a later call cannot
                 * inherit a stale count.
                 */
                var pendingRunPayload = null;
                function runAction(path, describe) {
                    if (busy || runLatch)
                        return;
                    runLatch = true;
                    setBusy(true);
                    setNotice({ text: "", warn: false });
                    var request;
                    try {
                        var init = { method: "POST", credentials: "same-origin", cache: "no-store" };
                        var payload = pendingRunPayload;
                        pendingRunPayload = null;
                        if (payload !== null && payload !== undefined) {
                            init.headers = { "content-type": "application/json" };
                            init.body = JSON.stringify(payload);
                        }
                        request = fetch(ROUTE_PREFIX + path, init);
                    }
                    catch (e) {
                        request = null;
                    }
                    if (!request || typeof request.then !== "function") {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
                        return;
                    }
                    void request.then(function (res) {
                        return res && res.ok ? res.json() : null;
                    }).then(function (body) {
                        runLatch = false;
                        setBusy(false);
                        if (!body) {
                            setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
                            return;
                        }
                        setNotice({ text: describe(body), warn: body.ok !== true });
                        // Refresh the shared snapshot at once, so the table reflects the
                        // batch without waiting for the 5 s tick.
                        void cmLoadEngineState().then(function (next) { if (next)
                            setEngine(next); });
                    }, function () {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
                    });
                }
                // ---- batch revive (confirm + exclude) -----------------------
                //
                // State: the candidate list (fetched on demand), the confirmation
                // panel's selection set, and the batch result. The confirmation
                // LIST is the second step: the user reviews and UNCHECKS the
                // sessions to leave alone before anything is sent.
                var reviveListPair = React.useState(null);
                var reviveList = reviveListPair[0];
                var setReviveList = reviveListPair[1];
                var reviveSelPair = React.useState({});
                var reviveSel = reviveSelPair[0];
                var setReviveSel = reviveSelPair[1];
                var reviveResultPair = React.useState(null);
                var reviveResult = reviveResultPair[0];
                var setReviveResult = reviveResultPair[1];
                // Escape closes the revive dialog. A keydown handler on the overlay
                // div never fires (focus stays on the trigger button outside it),
                // so this follows the sibling sheet's document-level pattern.
                React.useEffect(function () {
                    if (reviveList === null)
                        return undefined;
                    var onKey = function (e) {
                        if (e.key !== "Escape")
                            return;
                        setReviveList(null);
                        setReviveSel({});
                        setReviveResult(null);
                    };
                    document.addEventListener("keydown", onKey);
                    return function () { document.removeEventListener("keydown", onKey); };
                }, [reviveList]);
                function fetchReviveList() {
                    if (busy || runLatch)
                        return;
                    runLatch = true;
                    setBusy(true);
                    setNotice({ text: "", warn: false });
                    var request;
                    try {
                        request = fetch(ROUTE_PREFIX + "/conversation-mode/sessions", {
                            credentials: "same-origin", cache: "no-store",
                        });
                    }
                    catch (e) {
                        request = null;
                    }
                    if (!request || typeof request.then !== "function") {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
                        return;
                    }
                    void request.then(function (res) { return res && res.ok ? res.json() : null; })
                        .then(function (body) {
                        runLatch = false;
                        setBusy(false);
                        setReviveResult(null);
                        if (!body || body.ok !== true) {
                            // A failed re-fetch closes the stale panel too: a
                            // submit from a snapshot the UI just declared
                            // unreadable would fire ids the operator cannot
                            // verify.
                            setReviveList(null);
                            setReviveSel({});
                            setNotice({ text: cmT("会话列表没能读取。", "會話列表沒能讀取。", "The session list could not be read."), warn: true });
                            return;
                        }
                        // Preselect EVERY conversation: this button means
                        // "wake them all", and the list exists to UNCHECK
                        // the ones to leave alone. Archived rows are
                        // preselected too — reviving one is what lifts
                        // the Host's archive gate, and a conversation
                        // that stays archived can never run again.
                        var pre = {};
                        for (var i = 0; i < body.sessions.length; i += 1) {
                            if (body.sessions[i].state === "running")
                                continue;
                            pre[body.sessions[i].id] = true;
                        }
                        setReviveSel(pre);
                        setReviveList(body.sessions);
                    }, function () {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
                    });
                }
                function sendReviveBatch() {
                    if (busy || runLatch)
                        return;
                    runLatch = true;
                    setBusy(true);
                    var ids = [];
                    for (var i = 0; i < (reviveList || []).length; i += 1) {
                        if (reviveSel[reviveList[i].id] === true)
                            ids.push(reviveList[i].id);
                    }
                    if (ids.length === 0) {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("没有勾选任何会话。", "沒有勾選任何會話。", "Nothing is selected."), warn: true });
                        return;
                    }
                    setBusy(true);
                    setNotice({ text: "", warn: false });
                    var request;
                    try {
                        request = fetch(ROUTE_PREFIX + "/conversation-mode/revive", {
                            method: "POST", credentials: "same-origin", cache: "no-store",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ ids: ids, unarchive: true }),
                        });
                    }
                    catch (e) {
                        request = null;
                    }
                    if (!request || typeof request.then !== "function") {
                        setBusy(false);
                        setNotice({ text: cmT("请求没能发出。", "請求沒能發出。", "The request could not be sent."), warn: true });
                        return;
                    }
                    void request.then(function (res) { return res && res.ok ? res.json() : null; })
                        .then(function (body) {
                        runLatch = false;
                        setBusy(false);
                        setReviveList(null);
                        setReviveSel({});
                        if (!body || body.ok !== true) {
                            setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
                            return;
                        }
                        // "accepted" is not "working": a turn the Host
                        // refuses (archived, no route, plan drained) is
                        // consumed in the same millisecond, so only
                        // `started` counts as revived.
                        var done = 0, failed = 0, lifted = 0;
                        for (var i = 0; i < body.results.length; i += 1) {
                            var row = body.results[i] || {};
                            if (row.started === true)
                                done += 1;
                            else
                                failed += 1;
                            // "取消归档 N 个" counts unarchives the wake
                            // ACCEPTED — a refused one lands in 未生效.
                            if (row.archived === true && row.ok === true)
                                lifted += 1;
                        }
                        setReviveResult({ done: done, failed: failed, lifted: lifted });
                        setNotice({ text: "", warn: false });
                    }, function () {
                        runLatch = false;
                        setBusy(false);
                        setNotice({ text: cmT("引擎没有回应。", "引擎沒有回應。", "The engine did not answer."), warn: true });
                    });
                }
                // ---- row scaffolding ---------------------------------------
                //
                // The Host's own settings row: title + description left, control
                // hard right, 16px above and below, closed by a hairline. Copied as
                // MEASUREMENTS, not as a component — the Host keeps this shape in
                // each feature package's own module.css, so there is no shared
                // component to import.
                var rowStyle = {
                    display: "flex", alignItems: "center", justifyContent: "space-between",
                    gap: "24px", padding: "16px 0",
                    borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
                };
                var titleStyle = { fontSize: "14px", lineHeight: "20px", color: "var(--dsw-alias-label-primary)" };
                var descStyle = {
                    marginTop: "4px", fontSize: "12px", lineHeight: "18px",
                    color: "var(--dsw-alias-label-secondary)",
                };
                function row(name, title, description, control) {
                    return h("div", { style: rowStyle, "data-mfx-cm-row": name }, h("div", { style: { flex: "1 1 auto", minWidth: "0" } }, h("div", { style: titleStyle }, title), description === null ? null : h("div", { style: descStyle }, description)), h("div", { style: { flex: "none", display: "flex", alignItems: "center", gap: "8px" } }, control));
                }
                function text(style, value) {
                    return h("div", { style: Object.assign({}, descStyle, style || {}) }, value);
                }
                // ---- lane rows ---------------------------------------------
                var dragPair = React.useState(function () { return null; });
                var drag = dragPair[0];
                var setDrag = dragPair[1];
                function move(from, to) {
                    if (from === to || from < 0 || to < 0)
                        return;
                    if (from >= cmActiveLane(form).length || to >= cmActiveLane(form).length)
                        return;
                    var next = cmActiveLane(form).slice();
                    var moved = next.splice(from, 1)[0];
                    next.splice(to, 0, moved);
                    commitLane(next);
                }
                function removeAt(at) {
                    var next = cmActiveLane(form).slice();
                    next.splice(at, 1);
                    commitLane(next);
                }
                /**
                 * The lane's drag handle: a 2x3 dot matrix, drawn rather than typed.
                 *
                 * The lane list is plugin-owned UI, so there is no Host icon for it, and a
                 * braille character (⠿) — the shape the old hint text still names —
                 * renders differently across font stacks (one block on some, six dots on
                 * others). Twelve pixels of CSS grid keeps the glyph identical everywhere.
                 */
                function MfxDotHandle(props) {
                    var size = props !== null && typeof props === 'object' && typeof props.size === 'number' ? props.size : 12;
                    // 2 columns x 3 rows of round dots: the grid is sized from `size` so the
                    // handle keeps its weight next to 14px row text.
                    var dot = Math.max(1, Math.round(size / 6));
                    var gap = Math.max(1, Math.round(size / 6));
                    var dots = [];
                    for (var i = 0; i < 6; i += 1) {
                        dots.push(h("span", {
                            key: i,
                            style: {
                                width: dot + "px", height: dot + "px",
                                borderRadius: "50%", background: "currentColor",
                            },
                        }));
                    }
                    return h("span", {
                        "aria-hidden": "true",
                        style: {
                            display: "grid",
                            gridTemplateColumns: "repeat(2, " + dot + "px)",
                            gridTemplateRows: "repeat(3, " + dot + "px)",
                            gap: gap + "px",
                            alignItems: "center", justifyItems: "center",
                        },
                    }, dots);
                }
                function LaneRow(props) {
                    var index = props.index;
                    var entry = props.entry;
                    var canUp = index > 0;
                    var canDown = index < props.laneLength - 1;
                    var UpIcon = kit.icons.IconChevronUpOutlineRegular;
                    var DownIcon = kit.icons.IconChevronDownOutlineRegular;
                    var CloseIcon = kit.icons.IconCloseOutlineRegular;
                    var isDragging = drag !== null && drag.index === index;
                    var isTarget = drag !== null && drag.over === index && drag.index !== index;
                    return h("div", {
                        "data-mfx-cm-index": String(index),
                        draggable: true,
                        onDragStart: function (e) {
                            try {
                                if (e.dataTransfer) {
                                    e.dataTransfer.effectAllowed = "move";
                                    e.dataTransfer.setData("text/plain", String(index));
                                }
                            }
                            catch (err) { }
                            setDrag({ index: index, over: index });
                        },
                        onDragOver: function (e) {
                            if (drag === null)
                                return;
                            e.preventDefault();
                            try {
                                if (e.dataTransfer)
                                    e.dataTransfer.dropEffect = "move";
                            }
                            catch (err) { }
                            if (drag.over !== index)
                                setDrag({ index: drag.index, over: index });
                        },
                        onDrop: function (e) {
                            e.preventDefault();
                            if (drag === null)
                                return;
                            var from = drag.index;
                            setDrag(null);
                            move(from, index);
                        },
                        onDragEnd: function () { setDrag(null); },
                        style: {
                            display: "flex", alignItems: "center", gap: "12px",
                            padding: "14px 0",
                            borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
                            opacity: isDragging ? "0.45" : "1",
                            boxShadow: isTarget ? "inset 0 2px 0 0 var(--dsw-alias-state-business-primary)" : "none",
                        },
                    }, h("span", {
                        "aria-hidden": "true",
                        title: cmT("拖动调整顺序", "拖動調整順序", "Drag to reorder"),
                        style: {
                            flex: "none", width: "12px", textAlign: "center",
                            color: "var(--dsw-alias-label-tertiary)", cursor: "grab",
                            userSelect: "none", touchAction: "none",
                            display: "inline-flex", alignItems: "center", justifyContent: "center",
                        },
                    }, h(MfxDotHandle, { size: 12 })), h("span", {
                        title: entry,
                        style: {
                            flex: "1 1 auto", minWidth: "0", fontSize: "14px", lineHeight: "20px",
                            whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                        },
                    }, entry), h("span", { style: { flex: "none", display: "inline-flex", gap: "4px" } }, h(kit.Button, {
                        variant: "ghost", size: "sm", disabled: !canUp,
                        "aria-label": cmT("上移 ", "上移 ", "Move up ") + entry,
                        onClick: function () { move(index, index - 1); },
                    }, UpIcon === null ? "\u2191" : h(UpIcon)), h(kit.Button, {
                        variant: "ghost", size: "sm", disabled: !canDown,
                        "aria-label": cmT("下移 ", "下移 ", "Move down ") + entry,
                        onClick: function () { move(index, index + 1); },
                    }, DownIcon === null ? "\u2193" : h(DownIcon)), h(kit.Button, {
                        variant: "ghost", size: "sm",
                        "aria-label": cmT("删除 ", "刪除 ", "Remove ") + entry,
                        onClick: function () { removeAt(index); },
                    }, CloseIcon === null ? "\u2715" : h(CloseIcon))));
                }
                // ---- add a route -------------------------------------------
                // Routes come from the Host's own model catalog: a hand-typed
                // `provider/model` is unverifiable, and one typo becomes a lane
                // entry that can never be selected. Free text stays for a provider
                // the catalog does not advertise right now.
                var textPair = React.useState("");
                var input = textPair[0];
                var setInput = textPair[1];
                var pickPair = React.useState(false);
                var pickOpen = pickPair[0];
                var setPickOpen = pickPair[1];
                var localPair = React.useState("");
                var localNote = localPair[0];
                var setLocalNote = localPair[1];
                function add(entry) {
                    var value = String(entry === undefined ? "" : entry).trim();
                    if (value.length === 0)
                        return;
                    if (!CM_ENTRY_RE.test(value)) {
                        setLocalNote(cmT("格式应为 provider/model 或 provider/model/effort", "格式應為 provider/model 或 provider/model/effort", "Use provider/model or provider/model/effort"));
                        return;
                    }
                    var key = cmEntryKey(value);
                    for (var i = 0; i < cmActiveLane(form).length; i++) {
                        if (cmEntryKey(cmActiveLane(form)[i]) === key) {
                            setLocalNote(cmT("这条路线已经在列表里了", "這條路線已經在清單裡了", "That route is already in the list"));
                            return;
                        }
                    }
                    setLocalNote("");
                    setInput("");
                    commitLane(cmActiveLane(form).concat([value]));
                }
                // The Host's Menu takes data rows; headings are MenuLabel entries.
                var pickItems = React.useMemo(function () {
                    var items = [];
                    if (!catalog)
                        return items;
                    for (var i = 0; i < catalog.length; i++) {
                        var group = catalog[i];
                        items.push({ type: "label", id: "g:" + group.id, text: group.name });
                        for (var j = 0; j < group.models.length; j++) {
                            items.push({
                                id: group.id + "/" + group.models[j].id,
                                label: group.models[j].name + "  " + group.id + "/" + group.models[j].id,
                            });
                        }
                    }
                    return items;
                }, [catalog]);
                // ---- the restore state -------------------------------------
                var restore = engine && engine.restore ? engine.restore : null;
                var rows = restore && Array.isArray(restore.rows) ? restore.rows : [];
                var pending = restore && typeof restore.pending === "number" ? restore.pending : 0;
                var parked = restore && typeof restore.parked === "number" ? restore.parked : 0;
                var waiting = engine && Array.isArray(engine.waiting) ? engine.waiting : [];
                // Restart-recovery progress: the walk reads the persisted corpus a
                // batch at a tick, so a sweep in flight is a state worth showing
                // rather than a silent gap between restart and revival.
                var recovery = engine && engine.recovery ? engine.recovery : null;
                function routeLabel(route) {
                    if (!route || typeof route.provider !== "string" || typeof route.model !== "string")
                        return "?";
                    return route.provider + "/" + route.model;
                }
                function shortId(id) {
                    var value = String(id || "");
                    return value.length > 22 ? value.slice(0, 22) + "\u2026" : value;
                }
                function sinceLabel(at) {
                    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0)
                        return null;
                    var minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
                    if (minutes < 1)
                        return cmT("刚刚", "剛剛", "just now");
                    if (minutes < 60)
                        return minutes + cmT(" 分钟前", " 分鐘前", " min ago");
                    var hours = Math.round(minutes / 60);
                    if (hours < 24)
                        return hours + cmT(" 小时前", " 小時前", " h ago");
                    return Math.round(hours / 24) + cmT(" 天前", " 天前", " d ago");
                }
                function describeRestore(body) {
                    if (body.ok !== true) {
                        return cmT("策略已关闭，没有切换。", "策略已關閉，沒有切換。", "The policy is off; nothing was switched.");
                    }
                    var moved = typeof body.restored === "number" ? body.restored : 0;
                    var left = typeof body.pending === "number" ? body.pending : 0;
                    var extra = "";
                    if (typeof body.movedByUser === "number" && body.movedByUser > 0) {
                        extra = cmT("（另有 " + body.movedByUser + " 个已被你手动改过，未动）", "（另有 " + body.movedByUser + " 個已被你手動改過，未動）", " (" + body.movedByUser + " left alone — you had moved them)");
                    }
                    var failedCount = typeof body.failed === "number" ? body.failed : 0;
                    var failedNote = failedCount > 0
                        ? cmT("（另有 " + failedCount + " 个切换失败，保持原状等待下批）", "（另有 " + failedCount + " 個切換失敗，保持原狀等待下批）", " (" + failedCount + " failed to switch and stay as they are for the next batch)")
                        : "";
                    return moved + cmT(" 个已切回原模型，还有 ", " 個已切回原模型，還有 ", " switched back; ")
                        + left + cmT(" 个待切回。", " 個待切回。", " still pending.") + failedNote + extra;
                }
                function describeWake(body) {
                    var s = body && body.summary ? body.summary : null;
                    if (!s)
                        return cmT("引擎没有给出结果。", "引擎沒有給出結果。", "The engine returned no summary.");
                    // `submitted` means the nudge was ACCEPTED — the archived
                    // holdback is named separately so "submitted" cannot quietly
                    // include turns the Host was about to refuse.
                    return cmT("检查 ", "檢查 ", "checked ") + (s.considered || 0)
                        + cmT(" 个异常对话：续跑 ", " 個異常對話：續跑 ", " stuck: resumed ")
                        + (s.submitted || 0)
                        + cmT("，降级 ", "，降級 ", ", demoted ") + (s.demoted || 0)
                        + cmT("，挂起 ", "，掛起 ", ", parked ") + (s.parked || 0)
                        + (s.archivedHold ? cmT("，已归档跳过 " + s.archivedHold + " 个", "，已歸檔跳過 " + s.archivedHold + " 個", ", archived skip " + s.archivedHold) : "")
                        + "。";
                }
                var activeLane = cmActiveLane(form);
                var laneRows = activeLane.map(function (entry, index) {
                    return h(LaneRow, { key: cmEntryKey(entry) + "@" + index, entry: entry, index: index, laneLength: activeLane.length });
                });
                // The mode READS the engine snapshot (the same derived value the
                // engine itself acts on), so the page can never disagree with the
                // policy that is actually running.
                var derivedMode = cmModeOf(engine);
                var policyBlock = h("div", null, row("enabled", cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"), cmT("关闭后此页的所有规则都不生效。", "關閉後此頁的所有規則都不生效。", "Turned off, nothing on this page applies."), h(kit.Switch, {
                    checked: form.enabled,
                    label: cmT("套餐耗尽时接管对话", "方案耗盡時接管對話", "Take over when a plan runs out"),
                    onChange: function (next) { commitField("conversationModeEnabled", next); },
                })), row("mode", cmT("处理方式", "處理方式", "What happens"), cmT("处理方式由生效的泳道自动决定：泳道为空 = 等待套餐恢复；有路线 = 沿泳道降级。", "處理方式由生效的泳道自動決定：泳道為空 = 等待套餐恢復；有路線 = 沿泳道降級。", "Derived from the lane in force: an empty lane waits for the plan; a lane with routes degrades down them."), h("div", {
                    role: "status",
                    "data-mfx-cm-mode": derivedMode,
                    style: { fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-primary)" },
                }, derivedMode === null
                    ? cmT("正在读取引擎状态…", "正在讀取引擎狀態…", "Reading the engine state…")
                    : derivedMode === "pause"
                        ? cmT("当前：等待套餐恢复", "目前：等待套餐恢復", "Now: waiting for the plan")
                        : cmT("当前：兜底", "目前：兜底", "Now: fallback"))));
                // Peak hours: while the clock is inside one of these windows the
                // engine steps down the PEAK lane instead of the ordinary one. The
                // field is a plain textarea on purpose — a list of windows is data
                // the user owns, and a date-picker widget would hide the format.
                // ---- schedules: the all-day lane plus named profiles over it ----
                //
                // A schedule is a name + time windows + the lane to use inside them.
                // ORDER IS PRIORITY, last wins: adding one profile is enough to carve
                // peak hours out of the default lane, which is why there is no
                // drag-to-rank table here.
                var headingStyle = {
                    fontSize: "15px", fontWeight: "600",
                    color: "var(--dsw-alias-text-l1, #1f2329)", paddingBottom: "4px",
                };
                var fieldStyle = {
                    width: "100%", boxSizing: "border-box", font: "inherit", padding: "8px 10px",
                    border: "1px solid var(--dsw-alias-border-l2, #d0d3d9)", borderRadius: "8px",
                    background: "transparent", color: "var(--dsw-alias-text-l1, #1f2329)",
                };
                /**
                 * A clock value the editor accepts: `HH:MM`, hours 0-23, minutes 0-59,
                 * with exactly one exception — `24:00` is legal as the END of a window
                 * (the day's last minute, per the engine's parsePeakWindows). The
                 * START never takes 24. Empty is "not typed yet", judged separately
                 * so a half-filled field reads as missing, not as malformed.
                 * Shared by the field's live check and the save gate, so the two never
                 * disagree about what a window is.
                 */
                function cmClockError(value, side) {
                    var text = String(value === undefined || value === null ? "" : value).trim();
                    if (text === "")
                        return cmT("请填时间", "請填時間", "Type a time");
                    var match = /^(\d{1,2}):(\d{2})$/.exec(text);
                    if (match === null)
                        return cmT("格式为 HH:mm", "格式為 HH:mm", "Use HH:mm");
                    var hour = Number.parseInt(match[1], 10);
                    var minute = Number.parseInt(match[2], 10);
                    if (hour <= 23 && minute <= 59)
                        return "";
                    return side === "to" && hour === 24 && minute === 0
                        ? ""
                        : cmT("小时 0-23、分钟 0-59（结束可为 24:00）", "小時 0-23、分鐘 0-59（結束可為 24:00）", "Hours 0-23, minutes 0-59 (the end may be 24:00)");
                }
                /** 'HH:MM-HH:MM' -> two clock values the editor's text fields accept. */
                function splitWindow(text) {
                    var parts = String(text).split("-");
                    var clock = function (value) {
                        var trimmed = String(value === undefined ? "" : value).trim();
                        return /^[0-9]{1,2}:[0-9]{2}$/.test(trimmed) ? (trimmed.length === 4 ? "0" + trimmed : trimmed) : "00:00";
                    };
                    return { from: clock(parts[0]), to: clock(parts[1]) };
                }
                /**
                 * The clock field: a plain text input (no native picker) that shows the
                 * live verdict beside itself, so a typo is seen where it is typed and
                 * never travels into the saved profile. The host kit's Input is used
                 * when present so the field matches the other inputs on the panel;
                 * the bare input is the kit-less fallback. Route C (D4 ruling
                 * 2027-01-02): native date/time controls stay banned.
                 */
                function cmClockField(side, value, onChange, extra) {
                    var error = cmClockError(value, side);
                    var label = side === "from"
                        ? cmT("开始", "開始", "From")
                        : cmT("结束", "結束", "To");
                    var common = {
                        id: extra.id,
                        type: "text",
                        inputMode: "numeric",
                        pattern: "[0-9]{1,2}:[0-9]{2}",
                        placeholder: "HH:mm",
                        maxLength: 5,
                        value: value,
                        "aria-label": label,
                        "aria-invalid": error === "" ? undefined : "true",
                        "aria-describedby": error === "" ? undefined : extra.id + "-error",
                        autoComplete: "off",
                        spellCheck: false,
                        onChange: function (event) { onChange(event.target.value); },
                    };
                    var styled = Object.assign({}, common, { style: Object.assign({}, fieldStyle, { width: "96px" }) });
                    var field = kit.Input === null
                        ? h("input", styled)
                        : h(kit.Input, Object.assign({}, common, { style: { width: "96px" } }));
                    return h("span", { style: { display: "inline-flex", flexDirection: "column", gap: "2px" } }, field, error === ""
                        ? null
                        : h("span", {
                            id: extra.id + "-error",
                            role: "alert",
                            style: { fontSize: "11px", lineHeight: "1.3", color: "var(--dsw-alias-state-error-primary, #c0392b)" },
                        }, error));
                }
                /** Switch the editor to a schedule WITHOUT opening its form. */
                function selectProfile(index) {
                    setForm(function (prev) { return Object.assign({}, prev, { active: index }); });
                }
                /** Open the schedule's own form (name, windows, conditions); `index < 0` = new. */
                function openDraft(index) {
                    var source = index < 0 ? null : form.profiles[index];
                    setDraft({
                        index: index,
                        name: source === null ? "" : source.name,
                        windows: source !== null && source.windows.length > 0
                            ? source.windows.map(splitWindow)
                            : [{ from: "09:00", to: "18:00" }],
                        // The two profile conditions: classes as the raw comma text the
                        // field edits, buckets as the ticked key list. Empty = the
                        // unconditional/inherited default, which is what every existing
                        // profile reads as.
                        modelClasses: source !== null && typeof source.modelClasses === "string"
                            ? source.modelClasses
                            : "",
                        buckets: source !== null && Array.isArray(source.buckets) ? source.buckets.slice() : [],
                    });
                }
                function saveDraft() {
                    // The gate the fields already show: a malformed or missing clock is
                    // refused here too, so a profile saved through the keyboard path
                    // (Enter in the name field, a stale click) cannot carry it either.
                    var clockError = null;
                    draft.windows.forEach(function (window, index) {
                        if (clockError !== null)
                            return;
                        var fromError = cmClockError(window.from, "from");
                        var toError = cmClockError(window.to, "to");
                        if (fromError !== "" || toError !== "") {
                            clockError = cmT("时段 ", "時段 ", "Window ") + (index + 1) + ": " + (fromError !== "" ? fromError : toError);
                        }
                    });
                    if (clockError !== null) {
                        setNotice({ text: clockError, warn: true });
                        return;
                    }
                    // A window whose start equals its end is ALL DAY (the engine's rule,
                    // shown next to the clocks), so every window is kept — there is no
                    // "usable" filter anymore. An end of 24:00 travels as typed.
                    var windows = draft.windows
                        .map(function (window) { return window.from + "-" + window.to; });
                    // A schedule with no window at all is refused: the engine drops a
                    // windowless profile, which reads as "I added it and it vanished".
                    if (windows.length === 0) {
                        setNotice({ text: cmT("至少需要一个时段。", "至少需要一個時段。", "A schedule needs at least one window."), warn: true });
                        return;
                    }
                    var name = draft.name.trim().length > 0
                        ? draft.name.trim()
                        : cmT("分时方案", "分時方案", "Schedule");
                    // A new schedule starts on the all-day lane: the common edit is then
                    // "remove one route from it", not "retype the whole list".
                    var lane = draft.index < 0
                        ? form.lane
                        : (form.profiles[draft.index] === undefined ? form.lane : form.profiles[draft.index].lane);
                    // A schedule with no route can never be used: the engine drops it, so
                    // the chip would stay on screen while the policy silently ignored it.
                    if (lane.length === 0) {
                        setNotice({ text: cmT("这个方案还需要至少一条路线，否则它永远不会生效。", "這個方案還需要至少一條路線，否則它永遠不會生效。", "This schedule needs at least one route, or it can never apply."), warn: true });
                        return;
                    }
                    // The conditions travel with the profile: classes trimmed to the
                    // comma list the engine parses, buckets as the ticked keys. Empty
                    // stays empty — the engine's "every model / inherit global" default.
                    var classes = draft.modelClasses.split(",")
                        .map(function (part) { return part.trim(); })
                        .filter(function (part) { return part.length > 0; });
                    var next = cmAppendSchedule(form.profiles, {
                        name: name,
                        windows: windows,
                        lane: lane,
                        modelClasses: classes,
                        buckets: draft.buckets.slice(),
                    }, draft.index);
                    commitProfiles(next);
                    setForm(function (prev) {
                        return Object.assign({}, prev, { active: draft.index < 0 ? next.length - 1 : draft.index });
                    });
                    setDraft(null);
                }
                function deleteDraft() {
                    var next = form.profiles.filter(function (_, index) { return index !== draft.index; });
                    commitProfiles(next);
                    setForm(function (prev) { return Object.assign({}, prev, { active: -1 }); });
                    setDraft(null);
                }
                var scheduleChips = [h(kit.Button, {
                        key: "all-day",
                        variant: form.active < 0 ? "primary" : "outline",
                        size: "sm",
                        onClick: function () { setForm(function (prev) { return Object.assign({}, prev, { active: -1 }); }); },
                    }, cmT("全时段兜底", "全時段兜底", "All-day"))];
                form.profiles.forEach(function (profile, index) {
                    scheduleChips.push(h(kit.Button, {
                        key: "profile-" + index,
                        variant: form.active === index ? "primary" : "outline",
                        size: "sm",
                        onClick: function () { selectProfile(index); },
                    }, profile.name + (profile.windows.length > 0 ? "  " + profile.windows.join(" ") : "")));
                });
                scheduleChips.push(h(kit.Button, {
                    key: "add",
                    variant: "outline",
                    size: "sm",
                    onClick: function () { openDraft(-1); },
                }, cmT("＋ 新建方案", "＋ 新建方案", "+ New schedule")));
                var scheduleBlock = h("div", { id: "mfx-cm-schedules", style: { marginTop: "22px" } }, h("div", { style: headingStyle }, cmT("分时方案", "分時方案", "Schedules")), descStyle && h("div", { style: descStyle }, cmT("越靠后优先级越高：后添加的方案会盖住前面方案的时段。默认的「全时段兜底」始终在最后接住，不用额外配置。", "越靠後優先級越高：後添加的方案會蓋住前面方案的時段。預設的「全時段兜底」始終在最後接住，不用額外設定。", "Later entries win: a newly added schedule overrides the windows above it. The all-day schedule is always the final fallback.")), h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", alignItems: "center" } }, scheduleChips, form.active < 0 || form.profiles[form.active] === undefined
                    ? null
                    : h(kit.Button, {
                        id: "mfx-cm-profile-edit",
                        variant: "outline", size: "sm",
                        onClick: function () { openDraft(form.active); },
                    }, cmT("编辑这个方案", "編輯這個方案", "Edit this schedule"))), form.active < 0 || form.profiles[form.active] === undefined
                    ? null
                    : descStyle && h("div", { style: Object.assign({}, descStyle, { marginTop: "10px" }) }, cmT("下面的路线列表只改「" + form.profiles[form.active].name + "」这个方案；点上面的「全时段兜底」切回去。", "下面的路線清單只改「" + form.profiles[form.active].name + "」這個方案；點上面的「全時段兜底」切回去。", "The route list below edits only \"" + form.profiles[form.active].name + "\"; pick All-day to go back.")));
                /**
                 * The schedule editor, mounted as a second-level window.
                 *
                 * A schedule is a small form of its own; inlining it would push the route
                 * list off-screen. Written as its own function so the element tree stays
                 * readable: an earlier inline version ended up with the panel closing
                 * early and its buttons painting outside the dialog.
                 */
                function renderDraft() {
                    if (draft === null || createPortalFn === null)
                        return null;
                    var windowRows = draft.windows.map(function (window, index) {
                        var setSide = function (side, value) {
                            setDraft(function (prev) {
                                var windows = prev.windows.map(function (item, at) {
                                    return at === index ? Object.assign({}, item, { [side]: value }) : item;
                                });
                                return Object.assign({}, prev, { windows: windows });
                            });
                        };
                        return h("div", {
                            key: "window-" + index,
                            style: { display: "flex", alignItems: "center", gap: "8px", paddingTop: "6px", flexWrap: "wrap" },
                        }, cmClockField("from", window.from, function (value) { setSide("from", value); }, { id: "mfx-cm-window-" + index + "-from" }), h("span", { style: { opacity: "0.6" } }, "\u2013"), cmClockField("to", window.to, function (value) { setSide("to", value); }, { id: "mfx-cm-window-" + index + "-to" }), draft.windows.length > 1
                            ? h(kit.Button, {
                                variant: "ghost", size: "sm",
                                onClick: function () {
                                    setDraft(function (prev) {
                                        return Object.assign({}, prev, {
                                            windows: prev.windows.filter(function (_, at) { return at !== index; }),
                                        });
                                    });
                                },
                            }, cmT("删除", "刪除", "Remove"))
                            : null);
                    });
                    // The save gate reads the same verdicts the fields show: a window
                    // with a malformed or missing clock never reaches the profile (the
                    // engine would silently drop that window — the schedule would
                    // look saved and never apply). The first offender is named in the
                    // panel notice, the field itself shows its own reason.
                    var draftClockError = null;
                    draft.windows.forEach(function (window, index) {
                        if (draftClockError !== null)
                            return;
                        var fromError = cmClockError(window.from, "from");
                        var toError = cmClockError(window.to, "to");
                        if (fromError !== "" || toError !== "") {
                            draftClockError = cmT("时段 ", "時段 ", "Window ") + (index + 1) + ": " + (fromError !== "" ? fromError : toError);
                        }
                    });
                    var panel = h("div", {
                        style: {
                            width: "min(520px, 100%)", maxHeight: "82vh", overflow: "auto",
                            background: "var(--dsw-alias-bg-l1, #fff)", borderRadius: "12px",
                            padding: "18px", boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
                        },
                    }, h("div", { style: headingStyle }, draft.index < 0
                        ? cmT("新建分时方案", "新建分時方案", "New schedule")
                        : cmT("编辑分时方案", "編輯分時方案", "Edit schedule")), descStyle && h("div", { style: descStyle }, cmT("时段按 HH:mm 填写；同一方案内可以有多段，跨午夜直接写 22:00 - 06:00。", "時段按 HH:mm 填寫；同一方案內可以有多段，跨午夜直接寫 22:00 - 06:00。", "Type each window as HH:mm; a schedule may hold several, and a window may wrap past midnight.")), h("div", { style: { paddingTop: "14px" } }, h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) }, cmT("名称", "名稱", "Name")), h("input", {
                        id: "mfx-cm-profile-name",
                        type: "text",
                        value: draft.name,
                        placeholder: cmT("峰时", "峰時", "Peak"),
                        style: fieldStyle,
                        onChange: function (event) {
                            var value = event.target.value;
                            setDraft(function (prev) { return Object.assign({}, prev, { name: value }); });
                        },
                    })), h("div", { style: { paddingTop: "14px" } }, h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) }, cmT("生效时段", "生效時段", "Windows")), 
                    // The all-day rule, stated where it is typed: equal start and
                    // end is a feature, not a typo the dialog used to refuse.
                    h("div", {
                        id: "mfx-cm-allday-note",
                        style: Object.assign({}, descStyle, { paddingBottom: "4px" }),
                    }, cmT("开始和结束相同 = 全天生效；结束可以选 24:00。", "開始和結束相同 = 全天生效；結束可以選 24:00。", "Same start and end = all day; the end may be 24:00.")), windowRows, h("div", { style: { paddingTop: "10px" } }, h(kit.Button, {
                        variant: "outline", size: "sm",
                        onClick: function () {
                            setDraft(function (prev) {
                                return Object.assign({}, prev, {
                                    windows: prev.windows.concat([{ from: "09:00", to: "18:00" }]),
                                });
                            });
                        },
                    }, cmT("＋ 添加时段", "＋ 新增時段", "+ Add window")))), 
                    // ---- model-class condition ---------------------------------
                    // A comma list the engine matches against the conversation's
                    // current model (provider equal, or model / provider/model
                    // starting with the class). Empty = every model: the stock
                    // behavior every existing profile keeps.
                    h("div", { style: { paddingTop: "14px" } }, h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) }, cmT("模型类条件（可选）", "模型類條件（可選）", "Model classes (optional)")), h("input", {
                        id: "mfx-cm-profile-classes",
                        type: "text",
                        value: draft.modelClasses,
                        placeholder: cmT("例如：glm, celestia/deepseek", "例如：glm, celestia/deepseek", "e.g. glm, celestia/deepseek"),
                        style: fieldStyle,
                        onChange: function (event) {
                            var value = event.target.value;
                            setDraft(function (prev) { return Object.assign({}, prev, { modelClasses: value }); });
                        },
                    }), h("div", { style: Object.assign({}, descStyle, { paddingTop: "4px" }) }, cmT("留空 = 对所有模型生效。匹配：provider 全等，或模型名以类名开头。", "留空 = 對所有模型生效。匹配：provider 全等，或模型名以類名開頭。", "Empty = every model. Matches: provider equal, or the model name starting with the class."))), 
                    // ---- watched-buckets picker --------------------------------
                    // The plan windows watched while THIS profile is in force. The
                    // options come from the live cost-meter snapshot
                    // (codingPlans[provider].windows keys), so a plan the meter has
                    // never seen is not offered — the free-text entry keeps any key
                    // the operator knows hand-typeable. Empty = inherit the global
                    // list; an empty global list watches nothing.
                    h("div", { style: { paddingTop: "14px" } }, h("div", { style: Object.assign({}, descStyle, { paddingBottom: "4px" }) }, cmT("监测套餐（可选）", "監測套餐（可選）", "Watched plans (optional)")), h("div", { id: "mfx-cm-profile-buckets", style: { display: "flex", flexWrap: "wrap", gap: "8px" } }, cmBucketOptions(engine).map(function (option) {
                        var ticked = draft.buckets.indexOf(option.key) >= 0;
                        return h("label", {
                            key: option.key,
                            "data-bucket": option.key,
                            style: {
                                display: "inline-flex", alignItems: "center", gap: "6px",
                                fontSize: "13px", cursor: "pointer",
                            },
                        }, h("input", {
                            type: "checkbox",
                            checked: ticked,
                            "aria-label": option.label,
                            onChange: function () {
                                setDraft(function (prev) {
                                    var has = prev.buckets.indexOf(option.key) >= 0;
                                    var nextBuckets = has
                                        ? prev.buckets.filter(function (key) { return key !== option.key; })
                                        : prev.buckets.concat([option.key]);
                                    return Object.assign({}, prev, { buckets: nextBuckets });
                                });
                            },
                        }), option.label);
                    }), h("input", {
                        id: "mfx-cm-profile-buckets-custom",
                        type: "text",
                        placeholder: cmT("provider:window 手动输入", "provider:window 手動輸入", "provider:window — type one"),
                        style: Object.assign({}, fieldStyle, { width: "200px" }),
                        onKeyDown: function (event) {
                            if (event.key !== "Enter")
                                return;
                            event.preventDefault();
                            var key = String(event.target.value || "").trim();
                            // Same shape parseBuckets tolerates: exactly one separator,
                            // non-empty provider AND window segments (whitespace-trimmed).
                            var sep = key.indexOf(":");
                            var shapeOk = sep > 0
                                && key.indexOf(":", sep + 1) < 0
                                && key.slice(0, sep).trim().length > 0
                                && key.slice(sep + 1).trim().length > 0;
                            if (!shapeOk)
                                return;
                            if (draft.buckets.indexOf(key) < 0) {
                                setDraft(function (prev) { return Object.assign({}, prev, { buckets: prev.buckets.concat([key]) }); });
                            }
                            event.target.value = "";
                        },
                    }), h("div", { style: Object.assign({}, descStyle, { paddingTop: "4px" }) }, cmT("留空 = 沿用全局监视列表（空全局 = 不监视）。", "留空 = 沿用全域監視清單（空全域 = 不監視）。", "Empty = inherit the global watch list (an empty global list watches nothing).")))), 
                    // The clock verdict inside the dialog, where the Save button is: the
                    // panel-level notice renders behind the modal and would not be read.
                    // Field-level reasons already sit under each clock; this names the
                    // window so a long form still points at the right row.
                    draftClockError === null
                        ? null
                        : h("div", {
                            id: "mfx-cm-draft-clock-error",
                            role: "alert",
                            style: Object.assign({}, descStyle, { paddingTop: "12px", color: "var(--dsw-alias-state-error-primary, #c0392b)" }),
                        }, draftClockError), h("div", {
                        style: {
                            display: "flex", justifyContent: "flex-end", gap: "8px",
                            paddingTop: "18px", flexWrap: "wrap",
                        },
                    }, draft.index < 0
                        ? null
                        : h(kit.Button, {
                            id: "mfx-cm-profile-delete",
                            variant: "ghost", size: "md",
                            onClick: deleteDraft,
                        }, cmT("删除这个方案", "刪除這個方案", "Delete this schedule")), h(kit.Button, {
                        id: "mfx-cm-profile-cancel",
                        variant: "outline", size: "md",
                        onClick: function () { setDraft(null); },
                    }, cmT("取消", "取消", "Cancel")), h(kit.Button, {
                        id: "mfx-cm-profile-save",
                        variant: "primary", size: "md",
                        // A malformed clock blocks the save here as well as in
                        // saveDraft: the reason sits in the dialog and under the
                        // field, so an enabled button that only barks would read as
                        // a bug. The gate below stays the authority (keyboard paths).
                        disabled: draftClockError !== null,
                        onClick: saveDraft,
                    }, cmT("保存", "儲存", "Save"))));
                    return createPortalFn(h("div", {
                        role: "dialog",
                        "aria-modal": "true",
                        "aria-label": cmT("分时方案", "分時方案", "Schedule"),
                        style: {
                            position: "fixed", inset: "0", zIndex: 2147483000,
                            background: "rgba(15, 18, 24, 0.42)",
                            display: "flex", alignItems: "center", justifyContent: "center",
                            padding: "16px",
                        },
                    }, panel), document.body);
                }
                var draftBlock = renderDraft();
                var laneBlock = h("div", null, text({ marginTop: "16px" }, cmT("自上而下即优先级：越靠上越先使用。拖动左侧点阵手柄，或使用 \u2191 \u2193 调整顺序。", "由上而下即優先級：越靠上越先使用。拖動左側點陣手柄，或使用 \u2191 \u2193 調整順序。", "Top to bottom is priority \u2014 the highest entry is used first. Drag the dot handle or use \u2191 \u2193 to reorder.")), h("div", {
                    id: "mfx-cm-list",
                    style: { opacity: form.enabled ? "1" : "0.45" },
                }, activeLane.length === 0
                    ? h("div", {
                        style: Object.assign({}, descStyle, {
                            padding: "14px 0",
                            borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
                        }),
                    }, cmT("泳道为空：套餐用尽时对话会暂停，等待套餐恢复（而不是换到别的模型）。", "泳道為空：套餐用盡時對話會暫停，等待套餐恢復（而不是換到別的模型）。", "The lane is empty: when a plan runs out the conversation waits for it to reset instead of switching models."))
                    : laneRows), h("div", {
                    id: "mfx-cm-addwrap",
                    style: { paddingTop: "16px", opacity: form.enabled ? "1" : "0.45" },
                }, text({ marginTop: "0", marginBottom: "6px" }, cmT("添加降级路线", "新增降級路線", "Add a fallback route")), h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } }, kit.Menu !== null && pickItems.length > 0
                    ? h(kit.Menu, {
                        open: pickOpen,
                        items: pickItems,
                        portal: true,
                        minWidthFromAnchor: true,
                        onSelect: function (id) { setPickOpen(false); add(String(id)); },
                        onClose: function () { setPickOpen(false); },
                        anchor: h(kit.Button, {
                            variant: "outline",
                            size: "sm",
                            onClick: function () { setPickOpen(function (open) { return !open; }); },
                        }, cmT("从列表选择模型\u2026", "從清單選擇模型\u2026", "Pick a model\u2026")),
                    })
                    : null, kit.Input === null
                    ? h("input", {
                        value: input,
                        placeholder: "provider/model",
                        "aria-label": cmT("手动输入路线", "手動輸入路線", "Type a route"),
                        onChange: function (e) { setInput(e.target.value); },
                    })
                    : h(kit.Input, {
                        value: input,
                        placeholder: "provider/model",
                        "aria-label": cmT("手动输入路线", "手動輸入路線", "Type a route"),
                        style: { width: "200px", maxWidth: "100%" },
                        onChange: function (e) { setInput(e.target.value); },
                        onKeyDown: function (e) {
                            if (e.key === "Enter") {
                                e.preventDefault();
                                add(input);
                            }
                        },
                    }), h(kit.Button, {
                    variant: "primary", size: "sm",
                    onClick: function () { add(input); },
                }, cmT("添加", "新增", "Add"))), localNote.length > 0
                    ? h("div", { role: "status", style: Object.assign({}, descStyle, { marginTop: "6px" }) }, localNote)
                    : null));
                var stateBlock = h("div", { id: "mfx-cm-state", style: { paddingTop: "16px" } }, h("div", { style: Object.assign({}, titleStyle, { fontWeight: "500" }) }, cmT("当前状态", "目前狀態", "Live state")), text({ marginTop: "4px" }, engine === null
                    ? cmT("正在读取引擎状态\u2026", "正在讀取引擎狀態\u2026", "Reading the engine state\u2026")
                    : (engine.enabled === false
                        ? cmT("策略已关闭。", "策略已關閉。", "The policy is off.")
                        : cmT("已降级待切回 ", "已降級待切回 ", "Demoted, pending restore: ") + pending
                            + cmT("，等待套餐恢复 ", "，等待方案恢復 ", ", waiting on the plan: ") + parked)), recovery !== null && !recovery.done
                    ? text({ marginTop: "4px" }, cmT("重启恢复：已扫描 " + recovery.scanned + " 个会话，待恢复 " + recovery.pending
                        + " 个，已唤醒 " + recovery.materialized + "。", "重啟恢復：已掃描 " + recovery.scanned + " 個會話，待恢復 " + recovery.pending
                        + " 個，已喚醒 " + recovery.materialized + "。", "Restart recovery: scanned " + recovery.scanned + ", " + recovery.pending
                        + " pending, woke " + recovery.materialized + ".")
                        // Skipped-or-retried log reads are operator-visible: a
                        // silently unrevived conversation is how this whole
                        // class of bug hid for days.
                        + ((recovery.readFailures || 0) > 0
                            ? cmT("；读取失败 " + recovery.readFailures + " 次", "；讀取失敗 " + recovery.readFailures + " 次", "; " + recovery.readFailures + " failed read attempts")
                            : "")
                        + ((recovery.note || "") !== ""
                            ? "；" + recovery.note
                            : ""))
                    : null, recovery !== null && recovery.done === true && (recovery.readFailures || 0) > 0
                    ? text({ marginTop: "4px" }, cmT("重启恢复完成；读取失败 " + recovery.readFailures + " 次，重试后仍失败的对话本进程内不再自动恢复（可在此面板手动唤醒）。", "重啟恢復完成；讀取失敗 " + recovery.readFailures + " 次，重試後仍失敗的對話本進程內不再自動恢復（可在此面板手動喚醒）。", "Restart recovery finished; " + recovery.readFailures + " failed read attempts — conversations still failing after their retry are not auto-revived this process (revive them manually here)."))
                    : null, rows.length === 0
                    ? null
                    : h("div", { id: "mfx-cm-rows", style: { marginTop: "8px" } }, rows.map(function (item) {
                        var since = sinceLabel(item.since);
                        return h("div", {
                            key: item.sessionId,
                            style: {
                                display: "flex", alignItems: "center", gap: "10px",
                                padding: "10px 0",
                                borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
                            },
                        }, h("div", { style: { flex: "1 1 auto", minWidth: "0" } }, h("div", {
                            title: item.sessionId,
                            style: {
                                fontSize: "13px", lineHeight: "18px",
                                overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                            },
                        }, typeof item.title === "string" && item.title.length > 0
                            ? item.title
                            : shortId(item.sessionId)), text({ marginTop: "0" }, routeLabel(item.original)
                            + (item.demotedTo ? " \u2192 " + routeLabel(item.demotedTo) : "")
                            + (since ? " \u00b7 " + since : ""))), kit.tag(item.waiting ? "warning" : "info", item.waiting
                            ? cmT("等待套餐", "等待方案", "waiting on plan")
                            : cmT("待切回", "待切回", "pending")));
                    })), 
                // A parked conversation is the wake loop's; showing it in the
                // pending count would promise a switch the batch will not make.
                waiting.length > 0
                    ? text({ marginTop: "8px" }, cmT("另有 " + waiting.length + " 个对话在等待队列里（按唤醒节奏逐个放行）。", "另有 " + waiting.length + " 個對話在等待隊列裡（按喚醒節奏逐個放行）。", "Plus " + waiting.length + " in the wake queue, released one batch at a time."))
                    : null, h("div", {
                    style: {
                        display: "flex", alignItems: "center", gap: "12px",
                        flexWrap: "wrap", paddingTop: "16px",
                    },
                }, h(kit.Button, {
                    id: "mfx-cm-restore",
                    variant: "primary", size: "md",
                    disabled: busy || !form.enabled || pending === 0,
                    icon: kit.icons.IconRefreshOutlineRegular === null
                        ? undefined
                        : h(kit.icons.IconRefreshOutlineRegular),
                    onClick: function () { pendingRunPayload = { batchSize: runCount }; runAction("/conversation-mode/restore-batch", describeRestore); },
                }, cmT("手动切回", "手動切回", "Switch back")), h("input", {
                    id: "mfx-cm-restore-count",
                    type: "number",
                    min: 1,
                    max: Math.max(1, Math.min(20, pending)),
                    value: String(runCount),
                    disabled: busy || !form.enabled || pending === 0,
                    "aria-label": cmT("本次切回数量", "本次切回數量", "How many to switch back"),
                    style: {
                        width: "72px", font: "inherit", padding: "6px 8px",
                        border: "1px solid var(--dsw-alias-border-l2, #d0d3d9)",
                        borderRadius: "8px", background: "transparent",
                        color: "var(--dsw-alias-text-l1, #1f2329)",
                        opacity: form.enabled ? "1" : "0.45",
                    },
                    onChange: function (event) {
                        var next = Number.parseInt(event.target.value, 10);
                        if (!Number.isFinite(next))
                            return;
                        setRunCount(Math.max(1, Math.min(20, Math.min(Math.max(1, pending), next))));
                    },
                }), h(kit.Button, {
                    id: "mfx-cm-restore-all",
                    variant: "outline", size: "md",
                    disabled: busy || !form.enabled || pending === 0,
                    onClick: function () { pendingRunPayload = { all: true }; runAction("/conversation-mode/restore-batch", describeRestore); },
                }, cmT("全部切回", "全部切回", "Switch all back")), h(kit.Button, {
                    id: "mfx-cm-wake",
                    variant: "outline", size: "md",
                    disabled: busy || !form.enabled,
                    onClick: function () { runAction("/conversation-mode/wake-all", describeWake); },
                }, cmT("唤醒异常对话", "喚醒異常對話", "Resume stuck conversations")), h(kit.Button, {
                    id: "mfx-cm-revive-all",
                    variant: "outline", size: "md",
                    disabled: busy || !form.enabled,
                    onClick: function () { fetchReviveList(); },
                }, cmT("列出会话并唤醒…", "列出會話並喚醒…", "List sessions and revive…")), text({ marginTop: "0", display: notice.text.length > 0 || pending === 0 ? "none" : undefined }, restore === null || pending === 0
                    ? ""
                    : cmT("每批至多 " + (restore.batchSize || 1) + " 个（自动巡检另算）", "每批至多 " + (restore.batchSize || 1) + " 個（自動巡檢另算）", "At most " + (restore.batchSize || 1) + " per batch; the automatic sweep is separate"))), 
                // The action's own verdict renders where the action lives: a
                // warning that appears under the add-route box instead of next
                // to the buttons that raised it reads as someone else's error.
                notice.text.length > 0
                    ? h("div", {
                        role: notice.warn ? "alert" : "status",
                        style: Object.assign({}, descStyle, {
                            marginTop: "6px",
                            color: notice.warn ? "var(--dsw-alias-state-error-primary)" : undefined,
                        }),
                    }, notice.text)
                    : null, 
                // The batch-revive confirmation list: unchecked = leave alone.
                reviveList !== null
                    ? h("div", {
                        role: "dialog", "aria-modal": "true",
                        "aria-label": cmT("批量唤醒会话", "批量喚醒會話", "Batch revive sessions"),
                        style: {
                            position: "fixed", inset: 0, zIndex: 60,
                            background: "rgba(0,0,0,0.4)",
                            display: "flex", alignItems: "center", justifyContent: "center",
                        },
                        onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
                    }, h("div", {
                        style: {
                            background: "var(--dsw-alias-bg-primary, #fff)",
                            borderRadius: "12px",
                            boxShadow: "0 8px 40px rgba(0,0,0,0.18)",
                            width: "min(560px, 92vw)", maxHeight: "80vh",
                            display: "flex", flexDirection: "column",
                            padding: "20px",
                        },
                        onClick: function (e) { e.stopPropagation(); },
                    }, h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" } }, h("div", { style: { fontWeight: 600, fontSize: "15px" } }, cmT("唤醒会话（同左侧列表：同序、同色；未勾选 = 保持不动）", "喚醒會話（同左側列表：同序、同色；未勾選 = 保持不動）", "Revive sessions (same order and colours as the sidebar; unchecked = leave alone)")), h(kit.Button, {
                        variant: "ghost", size: "sm",
                        onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
                    }, "×")), h("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", marginBottom: "10px" } }, cmT("灰点 = 空闲（未在跑）；绿点 = 运行中；红点 = 异常中断。已归档的会话宿主拒绝运行，勾选唤醒时会先取消归档。", "灰點 = 空閒（未在跑）；綠點 = 運行中；紅點 = 異常中斷。已歸檔的會話宿主拒絕運行，勾選喚醒時會先取消歸檔。", "Grey = idle, green = running, red = interrupted. The host refuses archived sessions, so waking one unarchives it first.")), h("div", { style: { maxHeight: "380px", overflowY: "auto", minHeight: "120px", flex: "1 1 auto" } }, reviveList.map(function (session) {
                        // Same dot colours as the main sidebar (the host's own
                        // status palette), so a row reads like its sidebar
                        // twin: grey idle, green running, yellow waiting,
                        // red interrupted.
                        var archived = session.archived === true;
                        var dotColor = archived && session.state !== "running" ? MFX_IDLE
                            : session.state === "running" ? MFX_RUNNING
                                : session.state === "waiting" ? MFX_WARN
                                    : session.state === "error" ? MFX_ERROR
                                        : MFX_IDLE;
                        var stateLabel = archived && session.state !== "running"
                            ? cmT("已归档", "已歸檔", "archived")
                            : ({
                                running: cmT("进行中", "進行中", "running"),
                                waiting: cmT("等待回话", "等待回話", "waiting"),
                                error: cmT("异常中断", "異常中斷", "interrupted"),
                                done: cmT("已完成", "已完成", "completed"),
                                idle: cmT("空闲", "空閒", "idle"),
                                unknown: cmT("状态未知", "狀態未知", "unknown"),
                            }[session.state] || session.state || "");
                        return h("label", {
                            key: session.id,
                            title: session.id,
                            style: {
                                display: "flex", alignItems: "center", gap: "10px",
                                padding: "7px 6px", borderRadius: "8px", cursor: "pointer",
                                borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
                            },
                        }, h("input", {
                            type: "checkbox",
                            checked: reviveSel[session.id] === true,
                            onChange: function () {
                                setReviveSel(function (prev) {
                                    var next = Object.assign({}, prev);
                                    if (next[session.id] === true)
                                        delete next[session.id];
                                    else
                                        next[session.id] = true;
                                    return next;
                                });
                            },
                        }), h("span", {
                            "data-state": session.state,
                            "aria-hidden": "true",
                            style: {
                                width: "10px", height: "10px", flexShrink: 0,
                                borderRadius: "50%",
                                background: dotColor,
                                color: dotColor,
                            },
                        }), 
                        // The TITLE is what the operator recognises; the id
                        // stays in the tooltip instead of the row.
                        h("span", {
                            style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                            title: session.title,
                        }, session.title), h("span", {
                            style: { flexShrink: 0, fontSize: "12px", color: "var(--dsw-alias-label-secondary)" },
                        }, stateLabel + " · " + cmAgo(session.createdAt)));
                    })), h("div", { style: { display: "flex", gap: "12px", marginTop: "14px" } }, h(kit.Button, {
                        variant: "primary", size: "md",
                        disabled: busy,
                        onClick: function () { sendReviveBatch(); },
                    }, cmT("唤醒勾选的会话", "喚醒勾選的會話", "Revive the checked sessions")), h(kit.Button, {
                        variant: "ghost", size: "md",
                        disabled: busy,
                        onClick: function () { setReviveList(null); setReviveSel({}); setReviveResult(null); },
                    }, cmT("取消", "取消", "Cancel")))))
                    : null, reviveResult !== null
                    ? h("div", {
                        role: "status",
                        style: Object.assign({}, descStyle, { marginTop: "6px" }),
                    }, cmT("唤醒完成：已开始工作 " + reviveResult.done + " 个"
                        + (reviveResult.lifted > 0 ? "（其中取消归档 " + reviveResult.lifted + " 个）" : "")
                        + (reviveResult.failed > 0 ? "；未生效 " + reviveResult.failed + " 个" : "") + "。", "喚醒完成：已開始工作 " + reviveResult.done + " 個"
                        + (reviveResult.lifted > 0 ? "（其中取消歸檔 " + reviveResult.lifted + " 個）" : "")
                        + (reviveResult.failed > 0 ? "；未生效 " + reviveResult.failed + " 個" : "") + "。", "Revive finished: " + reviveResult.done + " started working"
                        + (reviveResult.lifted > 0 ? " (" + reviveResult.lifted + " unarchived)" : "")
                        + (reviveResult.failed > 0 ? "; " + reviveResult.failed + " did not start" : "") + "."))
                    : null);
                // A Fragment so the portal-mounted schedule editor can ride along:
                // it renders into document.body, not inside this card.
                return h(React.Fragment, null, h("div", {
                    id: "mfx-cm-card",
                    style: {
                        display: "flex", flexDirection: "column",
                        width: "100%", color: "var(--dsw-alias-label-primary)",
                    },
                }, policyBlock, scheduleBlock, laneBlock, stateBlock), draftBlock);
            }
            // The page is the BUNDLE'S OWN CONFIGURATION: the Host reserves
            // `plugins.bundle.config` for exactly this, keyed by the package
            // name, and draws it in the package's Settings tab on the Plugins
            // page, above the component rows. It is deliberately NOT a
            // `settings.section`: a section is a second nav entry in the global
            // Settings shell, and the page belongs where the plugin itself is
            // managed (0.4.0's own arrangement for a bundle's config). The Host
            // still owns the chrome — the page's scroll container, its tabs and
            // the way back — so nothing here can be clipped or cover a phone.
            ctx.slots.inject("plugins.bundle.config", function () {
                return ctx.slots.register({
                    name: "plugins.bundle.config",
                    key: PLUGIN_ID
                }, FallbackLanePage);
            });
            // ---- the model-menu row: fallback model ------------------------
            /**
             * The model-menu ENTRIES (conversation.input.model.options).
             *
             * Two entries, in a fixed order, in ONE registration:
             *   1. 「是否进入兜底模型」 — a switch row. Clickable at ANY time:
             *      on = demote to the fallback model now, off = switch back to
             *      the original now, through the one POST /conversation-mode/manual
             *      route the engine answers.
             *   2. 「兜底模型」/「原模型」 — a label + value + chevron row that
             *      opens the model list. The label FLIPS with the switch: while
             *      nothing is demoted it names the fallback side (the model this
             *      session would fall to), while an episode is open it names the
             *      original side (the model a restore returns to).
             *
             * THE INvariant: the row always names the side that is NOT in effect.
             * Editing it therefore never changes the model that is running right
             * now — it only sets where the NEXT transition (demote or restore)
             * lands. That is what makes the picker safe to touch at any time.
             *
             * PropsRuntime gives every session-scope slot component the session kit:
             * useProjection, useSession, sessionId, plus the owner's controls
             * (locked / dismiss / reportFailure / openPane). The list surface the
             * value row opens is a NEXT-LEVEL layer on every arm — never a block
             * inlined into the menu card:
             *   - host arm WITH openPane: the row drills the host's own detail
             *     pane (`openPane({ key: "fallback-model", title })`); the list
             *     renders in the pane slot conversation.input.model.pane, inside
             *     the host's `groups scrollable` container. The row carries
             *     data-model-menu-pane="fallback-model" — the pane key the host
             *     matches for focus return (slots.ts: the root button's
             *     data-model-menu-pane must match pane.key).
             *   - host arm WITHOUT openPane (old host / degraded kit): the
             *     primitives `Menu` anchored on the value row, the components the
             *     host's own 「更多模型」 list is drawn with.
             *   - claude arm: the theme replaces openPane with a
             *     pluginPaneUnsupported notice and never mounts a pane, so the
             *     list is a controlled SUB-CARD of the theme's own model popover:
             *     the theme class triple portaled INTO the card element (a DOM
             *     descendant, so the card's mouseleave never fires while the
             *     pointer is on the list), absolutely positioned beside it.
             *     Finding no card falls back to the 0.1.7 in-place block.
             *
             * Roles: switch for the toggle row, menuitemradio for the value row —
             * the host keyboard selector (ModelSelect moveFocus) walks only
             * menuitem / menuitemradio / switch rows, so both stay reachable.
             */
            /** One model option for the list: provider/model + display name. */
            function cmModelOptionsFromGroups(groups) {
                var options = [];
                var list = Array.isArray(groups) ? groups : [];
                for (var gi = 0; gi < list.length; gi += 1) {
                    var group = list[gi];
                    if (!group || typeof group.id !== "string")
                        continue;
                    var models = Array.isArray(group.models) ? group.models : [];
                    for (var mi = 0; mi < models.length; mi += 1) {
                        var model = models[mi];
                        if (!model || typeof model.id !== "string")
                            continue;
                        options.push({
                            value: group.id + "/" + model.id,
                            label: typeof model.name === "string" && model.name.length > 0 ? model.name : model.id,
                            description: typeof model.description === "string" && model.description.length > 0 ? model.description : null,
                            group: typeof group.name === "string" && group.name.length > 0 ? group.name : group.id,
                        });
                    }
                }
                return options;
            }
            /**
             * The session's model catalog, ONE loader for every reader: the shared
             * directory store the composer seat resolves first (the same snapshot
             * the host's own model list renders, claude-style included), the
             * GET /conversation-mode/models route as the fallback when the service
             * is missing. Returns the primitive groups shape, or null when neither
             * face answered.
             */
            function cmLoadModelGroups(sessionId) {
                try {
                    var directories = typeof ctx.get === "function" ? ctx.get("modelDirectories") : null;
                    if (directories && typeof directories.directoryFor === "function") {
                        var store = directories.directoryFor(sessionId).store;
                        if (store && typeof store.getSnapshot === "function") {
                            try {
                                if (typeof store.load === "function")
                                    void store.load();
                            }
                            catch (e) { }
                            var snapshot = store.getSnapshot();
                            if (snapshot && Array.isArray(snapshot.groups) && snapshot.groups.length > 0) {
                                return snapshot.groups;
                            }
                        }
                    }
                }
                catch (e) { /* the fallback below answers instead */ }
                return null;
            }
            /**
             * The picker's shared core: the state and the write path BOTH surfaces
             * run — the value row (inline Menu arm, degraded select, claude float)
             * and the host pane slot component. One copy of the engine-mirror
             * reads, the catalog loading and the manual write; a surface only adds
             * its own presentation. `setOpen` is the surface's close gesture: the
             * row closes its own list, the pane dismisses the host menu.
             */
            function cmFallbackPickerCore(props, setOpen) {
                // The state mirror: demoted (which side is live), original (where a
                // restore lands — only meaningful while demoted), and target (the
                // picker's value while NOT demoted: the row's own per-session
                // override when one is set, the resolved lane's head otherwise —
                // exactly what the engine's `fallbacks` projection answers).
                var statePair = React.useState(function () {
                    return { demoted: cmDemotedOf(cmEngineState, props.sessionId), original: cmOriginalOf(cmEngineState, props.sessionId), target: null };
                });
                var view = statePair[0];
                var setView = statePair[1];
                React.useEffect(function () {
                    var sync = function () {
                        setView({
                            demoted: cmDemotedOf(cmEngineState, props.sessionId),
                            original: cmOriginalOf(cmEngineState, props.sessionId),
                            target: cmFallbackOf(cmEngineState, props.sessionId),
                        });
                    };
                    var off = cmSubscribeEngineState(sync);
                    void cmLoadEngineState();
                    return off;
                }, []);
                var busyPair = React.useState(function () { return false; });
                var busy = busyPair[0];
                var setBusy = busyPair[1];
                // The list's own query, exactly what the host「更多模型」search
                // field holds (the Menu's search prop is controlled — we own the
                // value AND the filtering).
                var queryPair = React.useState(function () { return ""; });
                var query = queryPair[0];
                var setQuery = queryPair[1];
                var groupsPair = React.useState(function () { return null; });
                var groups = groupsPair[0];
                var setGroups = groupsPair[1];
                React.useEffect(function () {
                    // The composer seat's directory store is a live external store:
                    // subscribe so the list repaints when the generation loads.
                    var store = null;
                    try {
                        var directories = typeof ctx.get === "function" ? ctx.get("modelDirectories") : null;
                        if (directories && typeof directories.directoryFor === "function") {
                            store = directories.directoryFor(props.sessionId).store;
                        }
                    }
                    catch (e) {
                        store = null;
                    }
                    if (store && typeof store.getSnapshot === "function") {
                        var sync = function () { setGroups(store.getSnapshot() && store.getSnapshot().groups || null); };
                        sync();
                        var off = null;
                        try {
                            off = store.subscribe(sync);
                        }
                        catch (e) {
                            off = null;
                        }
                        try {
                            if (typeof store.load === "function")
                                void store.load();
                        }
                        catch (e) { }
                        return function () { try {
                            if (off)
                                off();
                        }
                        catch (e) { } };
                    }
                    // No service (or not loaded): the HTTP route the page uses.
                    var live = true;
                    var request;
                    try {
                        request = fetch(ROUTE_PREFIX + "/conversation-mode/models", { credentials: "same-origin" });
                    }
                    catch (e) {
                        return undefined;
                    }
                    if (!request || typeof request.then !== "function")
                        return undefined;
                    void request.then(function (res) {
                        return res && res.ok ? res.json() : null;
                    }).then(function (body) {
                        if (!live || !body || body.ok !== true)
                            return;
                        setGroups(Array.isArray(body.groups) && body.groups.length > 0 ? body.groups : null);
                    }, function () { });
                    return function () { live = false; };
                }, []);
                // The route currently IN EFFECT, read the same way the value row
                // reads it: a demoted episode names the original on restore.
                var currentPair = React.useState(function () { return null; });
                var currentRoute = currentPair[0];
                var setCurrentRoute = currentPair[1];
                React.useEffect(function () {
                    try {
                        var directories = typeof ctx.get === "function" ? ctx.get("modelDirectories") : null;
                        if (directories && typeof directories.directoryFor === "function") {
                            var store = directories.directoryFor(props.sessionId).store;
                            if (store && typeof store.getSnapshot === "function") {
                                var sync = function () { setCurrentRoute(store.getSnapshot() && store.getSnapshot().current || null); };
                                sync();
                                var off = null;
                                try {
                                    off = store.subscribe(sync);
                                }
                                catch (e) {
                                    off = null;
                                }
                                return function () { try {
                                    if (off)
                                        off();
                                }
                                catch (e) { } };
                            }
                        }
                    }
                    catch (e) { /* the value row degrades to a plain label */ }
                    return undefined;
                }, []);
                function refresh() {
                    void cmLoadEngineState().then(function (next) {
                        if (next)
                            setView({
                                demoted: cmDemotedOf(next, props.sessionId),
                                original: cmOriginalOf(next, props.sessionId),
                                target: cmFallbackOf(next, props.sessionId),
                            });
                    });
                }
                function act(payload, describe) {
                    if (busy)
                        return;
                    setBusy(true);
                    void cmManual(props.sessionId, payload).then(function (answer) {
                        setBusy(false);
                        // Failure only: the feedback is the menu owner's own toast
                        // channel (ModelMenuControls.reportFailure — the host ModelSelect
                        // paints it as the shared Toast beside the composer card,
                        // claude-style's redress included). A success is silent, like
                        // every host-native model change.
                        if (!(answer && answer.ok === true))
                            props.reportFailure(describe(answer));
                        refresh();
                    });
                }
                // The picker's value: which side is NOT running. Demoted → the restore
                // lands on the recorded original; not demoted → the next demote lands
                // on the override (or the lane head the engine projects).
                var originalNow = view.original && typeof view.original.provider === "string"
                    ? cmRouteLabel(view.original) : null;
                var pickerValue = view.demoted === true
                    ? (originalNow || cmRouteLabel(currentRoute) || "")
                    : (view.target || "");
                // 「更多模型」-same list: grouped rows drawn from the SAME catalog.
                var options = cmModelOptionsFromGroups(groups);
                // Search narrows the SAME index the host's own list narrows: name,
                // id and provider label, case-insensitive substring — the host
                // keeps the list state-free of our query and so do we (the Menu
                // search prop is controlled; filtering is ours).
                var needle = query.trim().toLowerCase();
                function writePicker(value) {
                    var parts = String(value).split("/");
                    if (parts.length < 2)
                        return;
                    var route = { provider: parts[0], model: parts[1] };
                    setOpen(false);
                    if (view.demoted === true) {
                        // The episode is open: the row names the ORIGINAL side. Re-point
                        // where the restore lands; no switch happens now.
                        act({ original: route }, function (answer) {
                            if (answer && answer.ok === true)
                                return cmT("原模型已改为 ", "原模型已改為 ", "Original model set to ") + cmRouteLabel(route) + cmT("。", "。", ".");
                            if (answer && answer.reason === "no-durable-writer")
                                return cmT("已改，但宿主没有可写日志：重启后可能回到旧设置。", "已改，但宿主沒有可寫日誌：重啟後可能回到舊設定。", "Set, but the host has no writable log: a restart may return to the old choice.");
                            return cmT("没有改：引擎没有回应。", "沒有改：引擎沒有回應。", "Not set: the engine did not answer.");
                        });
                    }
                    else {
                        // Nothing is demoted: the row names the FALLBACK side. Write the
                        // per-session target the next demotion lands on. Works whether or
                        // not an episode has ever opened — the engine answers ok with
                        // `persisted` telling whether the record reached the log.
                        act({ fallback: route }, function (answer) {
                            if (answer && answer.ok === true && answer.persisted === false)
                                return cmT("兜底模型已改为 ", "兜底模型已改為 ", "Fallback model set to ") + cmRouteLabel(route) + cmT("（仅本页生效，宿主没有可写日志）。", "（僅本頁生效，宿主沒有可寫日誌）。", " (this page only; the host has no writable log).");
                            if (answer && answer.ok === true)
                                return cmT("兜底模型已改为 ", "兜底模型已改為 ", "Fallback model set to ") + cmRouteLabel(route) + cmT("。", "。", ".");
                            return cmT("没有改：引擎没有回应。", "沒有改：引擎沒有回應。", "Not set: the engine did not answer.");
                        });
                    }
                }
                return { view: view, busy: busy, setBusy: setBusy, refresh: refresh, act: act,
                    originalNow: originalNow, pickerValue: pickerValue, currentRoute: currentRoute,
                    options: options, needle: needle, query: query, setQuery: setQuery, groups: groups,
                    writePicker: writePicker };
            }
            function FallbackModelRow(props) {
                var h = React.createElement;
                var kit = cmKit;
                var primitivesKit = primitives === null || primitives === undefined ? {} : primitives;
                // The list surface: open state + the session catalog (groups shape).
                var openPair = React.useState(function () { return false; });
                var open = openPair[0];
                var setOpen = openPair[1];
                // Hover-open on the theme arm: the user asked for the next-level
                // tooltip to appear on HOVER, not on click. One shared grace timer:
                // entering the row or the float cancels the close, leaving either
                // schedules it — the same outside rule a native submenu follows.
                // The id lives in a REF: a per-render variable died with the render that
                // scheduled it, and the 5s status poll re-rendered the row mid-hover —
                // the pending close then fired while the pointer was still inside.
                var hoverTimerRef = React.useRef(null);
                var cancelHoverClose = function () { try {
                    if (hoverTimerRef.current !== null) {
                        window.clearTimeout(hoverTimerRef.current);
                        hoverTimerRef.current = null;
                    }
                }
                catch (e) { } };
                var scheduleHoverClose = function () { if (claude !== true)
                    return; try {
                    if (hoverTimerRef.current !== null)
                        window.clearTimeout(hoverTimerRef.current);
                    hoverTimerRef.current = window.setTimeout(function () { hoverTimerRef.current = null; setOpen(false); }, 260);
                }
                catch (e) { } };
                // The theme flag, read fresh per render (see cmClaudeStyleActive):
                // it picks both the list surface (host pane vs claude float vs the
                // inline fallback) and the row classes.
                var claude = cmClaudeStyleActive();
                // The value row's DOM node: the claude float finds the theme's own
                // model card from it (closest) — the card the float must portal INTO
                // to stay a card descendant.
                var rowRef = React.useRef(null);
                // The claude list's dismissal. The primitives Menu owns its own
                // dismissal on the host arm; the in-place theme arm needs the two
                // rules it replicates: Escape closes THIS list first (the capture
                // handler stops the propagation so the theme's card does not also
                // close the whole menu on the same key), and a pointer press
                // outside the list and the value row closes it — the same outside
                // rule the Menu applies.
                React.useEffect(function () {
                    if (open !== true || claude !== true)
                        return undefined;
                    var onKey = function (e) {
                        if (e.key !== "Escape")
                            return;
                        try {
                            e.stopPropagation();
                        }
                        catch (err) { /* a frozen event still closes */ }
                        setOpen(false);
                    };
                    var onDown = function (e) {
                        var node = e.target;
                        while (node !== null && node !== undefined) {
                            if (typeof node.getAttribute === "function") {
                                if (node.getAttribute("data-model-menu-fallback-list") === "true")
                                    return;
                                if (node.getAttribute("data-model-menu-fallback-value") === "true")
                                    return;
                            }
                            node = node.parentNode;
                        }
                        setOpen(false);
                    };
                    document.addEventListener("keydown", onKey, true);
                    document.addEventListener("pointerdown", onDown, true);
                    return function () {
                        document.removeEventListener("keydown", onKey, true);
                        document.removeEventListener("pointerdown", onDown, true);
                        cancelHoverClose();
                    };
                }, [open, claude]);
                if (props.useSession && props.useSession(function (snapshot) { return snapshot ? snapshot.subagent !== null : false; }))
                    return null;
                // The picker core: the mirror reads, the catalog and the manual write
                // — the ONE copy the row and the pane component (FallbackModelPane)
                // share. setOpen is this row's list close (a no-op arm never opens it).
                var core = cmFallbackPickerCore(props, setOpen);
                var view = core.view;
                var busy = core.busy;
                var setBusy = core.setBusy;
                var pickerValue = core.pickerValue;
                var options = core.options;
                var needle = core.needle;
                var query = core.query;
                var setQuery = core.setQuery;
                var act = core.act;
                var refresh = core.refresh;
                var writePicker = core.writePicker;
                // The pane route is a HOST face: claude-style hands a
                // pluginPaneUnsupported notice instead and never mounts the pane, so
                // the themed card never takes this branch (its float lives below).
                var pickItems = [];
                if (needle === "") {
                    var seenGroups = {};
                    for (var oi = 0; oi < options.length; oi += 1) {
                        var option = options[oi];
                        if (seenGroups[option.group] !== true) {
                            seenGroups[option.group] = true;
                            pickItems.push({ type: "label", id: "g:" + option.group, text: option.group });
                        }
                        pickItems.push({ id: option.value, label: option.label });
                    }
                }
                else {
                    var seenGroups2 = {};
                    for (var oi2 = 0; oi2 < options.length; oi2 += 1) {
                        var option2 = options[oi2];
                        var hay = (option2.group + "/" + option2.label + "/" + option2.value).toLowerCase();
                        if (hay.indexOf(needle) < 0)
                            continue;
                        if (seenGroups2[option2.group] !== true) {
                            seenGroups2[option2.group] = true;
                            pickItems.push({ type: "label", id: "g:" + option2.group, text: option2.group });
                        }
                        pickItems.push({ id: option2.value, label: option2.label });
                    }
                }
                // Alignment: the same row metrics the host's own menu cells use
                // (ModelSelect .cell: min-height 34px, padding 0 8px, gap 6px,
                // font-size 13px/20px; value 12px tertiary, right-aligned). Both
                // rows share ONE cells layout so label and value baselines sit on
                // the same lines, left and right edges agree with the sibling rows.
                // Row metrics follow the menu the rows are drawn INTO. The host's
                // ModelSelect cell is 34px / 0 8px / gap 6px; claude-style's own
                // 更多模型 rows (dsh-claude-model-option/team) are 27px / 1px 7px /
                // gap 8px. Using the host numbers inside the themed card made these
                // TWO rows taller than every sibling row, which is the "很多都不一样"
                // the user reported. One style object per theme, picked at render
                // from the same flag that picks the list surface.
                var cellStyle = claude === true
                    ? {
                        display: "flex", alignItems: "center", width: "100%", minHeight: "27px",
                        gap: "8px", padding: "1px 7px", background: "none", border: "none",
                        cursor: "pointer", font: "inherit", color: "var(--dsw-alias-label-primary)",
                        textAlign: "left", borderRadius: "6px",
                    }
                    : {
                        display: "flex", alignItems: "center", width: "100%", minHeight: "34px",
                        gap: "6px", padding: "0 8px", background: "none", border: "none",
                        cursor: "pointer", font: "inherit", color: "var(--dsw-alias-label-primary)",
                        textAlign: "left", borderRadius: "var(--dsw-radius-md)",
                    };
                // The agent-team row is the size/density REFERENCE on this menu:
                // claude-style restyles it into its own 30x18 capsule (14px knob,
                // 12px travel); the stock host draws the kit Switch at 36x20 (16px
                // knob). The kit Switch ignores style props (measured: the rendered
                // button carried no inline style), so the themed tier is applied by
                // the scoped sheet installed once at apply() time (see the
                // cmInstallListStyle block below), keyed on the row data attribute.
                // Each theme therefore keeps its OWN switch size, matching the
                // sibling agent-team row above it.
                var labelStyle = { flex: "none", whiteSpace: "nowrap", fontSize: "13px", lineHeight: "20px" };
                var valueStyle = { flex: "1 1 auto", minWidth: "0", overflow: "hidden",
                    textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "right",
                    fontSize: "12px", lineHeight: "20px", color: "var(--dsw-alias-label-tertiary)" };
                var chevronStyle = { width: "12px", height: "12px", flex: "none",
                    color: "var(--dsw-alias-label-tertiary)" };
                var Chevron = kit.icons.IconChevronDownOutlineRegular || null;
                // Entry 1 — the switch row. role=switch + aria-checked, live state:
                // on = THIS session sits in an open fallback episode.
                var switchRow = h("button", {
                    type: "button",
                    key: "fallback-switch-row",
                    role: "switch",
                    "aria-checked": view.demoted === true,
                    "data-model-menu-fallback-switch": "true",
                    disabled: props.locked === true || busy === true,
                    // Host's ModelSelect moveFocus queries switch too (menuitem,
                    // menuitemradio or switch), so keyboard users reach it; the inner
                    // control mirrors the row's state.
                    onClick: function () {
                        if (props.locked === true || busy)
                            return;
                        if (view.demoted === true) {
                            act({ on: false }, function (answer) {
                                if (answer && answer.ok === true && answer.restored === true)
                                    return cmT("已切回原模型。", "已切回原模型。", "Switched back to the original model.");
                                if (answer && answer.ok === true)
                                    return cmT("记录已结束；模型没有变动。", "記錄已結束；模型沒有變動。", "The episode closed; the model was not moved.");
                                if (answer && answer.reason === "not-demoted")
                                    return cmT("本会话不在降级记录中。", "本會話不在降級記錄中。", "This session is not in a fallback episode.");
                                if (answer && answer.reason === "disabled")
                                    return cmT("套餐耗尽策略已关闭。", "套餐耗盡策略已關閉。", "The plan-exhaustion policy is off.");
                                if (answer && answer.reason === "switch-failed")
                                    return cmT("没有切回：目标模型没有接受还原。", "沒有切回：目標模型沒有接受還原。", "Not restored: the target model refused the switch.");
                                return cmT("没有切回：引擎没有回应。", "沒有切回：引擎沒有回應。", "Not restored: the engine did not answer.");
                            });
                        }
                        else {
                            act({ on: true }, function (answer) {
                                if (answer && answer.ok === true)
                                    return cmT("已降到兜底模型。", "已降到兜底模型。", "Demoted to the fallback model.");
                                if (answer && answer.reason === "already-demoted")
                                    return cmT("已经在降级记录中。", "已經在降級記錄中。", "Already in a fallback episode.");
                                // The engine names its lane failures apart now: lane-empty is
                                // the ONLY case that means nothing was configured — the old
                                // single lane-unavailable text also fired when the session
                                // merely sat at the lane's last tier, telling a user with a
                                // full lane to go configure one. The last tier lands on the
                                // lane head now; a switch that still fails is the target
                                // model refusing the selection, which says so itself.
                                if (answer && answer.reason === "lane-empty")
                                    return cmT("兜底泳道为空：到插件设置里配一条降级路线。", "兜底泳道為空：到外掛設定裡配一條降級路線。", "The fallback lane is empty: configure one route in this plugin's settings first.");
                                if (answer && answer.reason === "switch-failed")
                                    return cmT("模型没有切过去：目标模型没有接受。", "模型沒有切過去：目標模型沒有接受。", "Not switched: the target model refused the selection.");
                                if (answer && answer.reason === "disabled")
                                    return cmT("套餐耗尽策略已关闭。", "套餐耗盡策略已關閉。", "The plan-exhaustion policy is off.");
                                return cmT("没有降级：引擎没有回应。", "沒有降級：引擎沒有回應。", "Not demoted: the engine did not answer.");
                            });
                        }
                    },
                    style: cellStyle,
                }, h("span", { style: labelStyle }, cmT("是否进入兜底模型", "是否進入兜底模型", "Use the fallback model")), h("span", { style: valueStyle }, view.demoted === true
                    ? cmT("降级中", "降級中", "on")
                    : cmT("未降级", "未降級", "off")), h(kit.Switch, {
                    id: "mfx-cm-fallback-switch",
                    checked: view.demoted === true,
                    label: cmT("是否进入兜底模型", "是否進入兜底模型", "Use the fallback model"),
                    disabled: busy || props.locked === true,
                    // The Switch is the row's control: clicking it is the same
                    // gesture as clicking the row (one write path, no double fire —
                    // the click stops here, the row's onClick is on the wrapper).
                    onChange: function () { },
                    // The kit Switch takes no size prop AND ignores style (measured:
                    // the rendered button carried no inline style, so this row drew
                    // a 36x20 capsule beside claude-style's 30x18 team switch).
                    // The tier is applied by the scoped sheet installed once at
                    // apply() time, keyed on this row's data attribute — see
                    // cmInstallListStyle.
                }));
                // Entry 2 — the value row: label flips with the switch side, value is
                // the route that side names, chevron opens the model list.
                var valueRow = h("button", {
                    type: "button",
                    key: "fallback-value-row",
                    ref: rowRef,
                    role: "menuitemradio",
                    "aria-checked": view.demoted === true,
                    "aria-haspopup": "menu",
                    // Hover opens the list on the theme arm (the click toggle stays for
                    // touch and for the host arm, which keeps its own Menu surface).
                    onMouseEnter: claude === true ? function () {
                        cancelHoverClose();
                        if (open !== true && props.locked !== true) {
                            try {
                                hoverTimerRef.current = window.setTimeout(function () { hoverTimerRef.current = null; setOpen(true); }, 140);
                            }
                            catch (e) {
                                setOpen(true);
                            }
                        }
                    } : undefined,
                    onMouseLeave: claude === true ? function () { scheduleHoverClose(); } : undefined,
                    "aria-expanded": open === true,
                    "data-model-menu-fallback-value": "true",
                    // The row's own hover title is the ONE always-visible surface a
                    // silent-success contract has: successes in this menu never toast
                    // (the host ModelSelect contract — failures only), so the
                    // semantics a review round asked the UI to name live here, on the
                    // side the value names (MUT:repoint-expectation-title).
                    title: view.demoted === true
                        ? (view.original !== null && view.original !== undefined && view.original.repointed === true
                            ? cmT("原模型：窗口恢复后切到它——优先于期间的手动切换。", "原模型：窗口恢復後切到它——優先於期間的手動切換。", "Original model: the restore lands here when the plan returns, winning over any switch made meanwhile.")
                            : cmT("原模型：窗口恢复后切回它。", "原模型：窗口恢復後切回它。", "Original model: the restore comes back here when the plan returns."))
                        : cmT("兜底模型：下次降级落到这里。", "兜底模型：下次降級落到這裡。", "Fallback model: the next demotion lands here."),
                    // The pane key the host matches for focus return (slots.ts: the
                    // root button's data-model-menu-pane must match pane.key). Set
                    // unconditionally: on the arms that never drill it is inert.
                    disabled: props.locked === true,
                    onClick: function () {
                        if (props.locked === true)
                            return;
                        setOpen(function (prev) { return !prev; });
                    },
                    style: cellStyle,
                }, h("span", { style: labelStyle }, 
                // The label is the side NOT in effect: editing it never touches
                // the model that is running right now.
                view.demoted === true
                    ? cmT("原模型", "原模型", "Original model")
                    : cmT("兜底模型", "兜底模型", "Fallback model")), h("span", { style: valueStyle }, pickerValue.length > 0 ? pickerValue
                    : cmT("尚未选择", "尚未選擇", "none yet")), Chevron !== null ? h(Chevron, { style: chevronStyle, "aria-hidden": "true" }) : null);
                // Entry 3 — the auto-continue play key. The play glyph and the
                // 32×32 round chrome are the composer's own send-button metrics
                // (client-ui-conversation InputBar .primary: width/height 32px,
                // border-radius 999px, token fill + on-color ink + token hover),
                // scaled to the menu row: the same measures both themes theme —
                // the claude-style composer restyles those same token properties,
                // so the button follows the theme without its own stylesheet.
                // Shown while idle, hidden while the conversation runs: the host's
                // own Stop/send swap reads exactly this boolean
                // (client-ui-conversation InputBar:76 `const running = useSession(s
                // => s.running)`; SessionSnapshot.running is the Host lifecycle
                // fact, not an inference), so the criterion is the composer's own.
                // The click posts to /conversation-mode/continue, whose engine side
                // queues through sendInto — the one choke point with the running /
                // foreign-queue / own-queue guards, so a busy conversation never
                // stacks a second continue.
                var runningNow = false;
                try {
                    if (typeof props.useSession === "function")
                        runningNow = props.useSession(function (snapshot) { return snapshot ? snapshot.running === true : false; }) === true;
                }
                catch (e) {
                    runningNow = false;
                }
                var PlayIcon = kit.icons.IconPlayOutlineRegular || null;
                var continueRow = runningNow === true ? null : h("button", {
                    type: "button",
                    key: "fallback-continue-row",
                    role: "menuitem",
                    "aria-label": cmT("自动继续：发送一次请继续", "自動繼續：發送一次請繼續", "Auto-continue: send one continue"),
                    title: cmT("自动继续：发送一次请继续", "自動繼續：發送一次請繼續", "Auto-continue: send one continue"),
                    "data-model-menu-fallback-continue": "true",
                    disabled: props.locked === true || busy === true,
                    onClick: function () {
                        if (props.locked === true || busy)
                            return;
                        setBusy(true);
                        void cmContinue(props.sessionId).then(function (answer) {
                            setBusy(false);
                            if (!(answer && answer.ok === true)) {
                                props.reportFailure(answer && answer.reason === "not-queueable"
                                    ? cmT("没有排队：会话正忙或已有排队的消息。", "沒有排隊：會話正忙或已有排隊的訊息。", "Not queued: the conversation is busy or already has a queued message.")
                                    : cmT("没有发送：引擎没有回应。", "沒有發送：引擎沒有回應。", "Not sent: the engine did not answer."));
                            }
                            refresh();
                        });
                    },
                    // Same per-theme row metrics as the two rows above (27px /
                    // 1px 7px inside the themed card, 34px / 0 8px on the host menu).
                    style: claude === true
                        ? {
                            display: "flex", alignItems: "center", gap: "8px", width: "100%",
                            minHeight: "27px", padding: "1px 7px", background: "none", border: "none",
                            cursor: "pointer", font: "inherit", color: "var(--dsw-alias-label-primary)",
                            textAlign: "left", borderRadius: "6px",
                        }
                        : {
                            display: "flex", alignItems: "center", gap: "6px", width: "100%",
                            minHeight: "34px", padding: "0 8px", background: "none", border: "none",
                            cursor: "pointer", font: "inherit", color: "var(--dsw-alias-label-primary)",
                            textAlign: "left", borderRadius: "var(--dsw-radius-md)",
                        },
                }, h("span", {
                    "aria-hidden": "true",
                    style: {
                        flex: "none", display: "grid", placeItems: "center", width: "28px", height: "28px",
                        borderRadius: "999px", background: "var(--dsw-alias-button-info-fill)",
                        color: "var(--dsw-alias-label-on-color)",
                    },
                }, PlayIcon !== null
                    ? h(PlayIcon, { style: { width: "16px", height: "16px" } })
                    : h("svg", { viewBox: "0 0 16 16", width: "16", height: "16", "aria-hidden": "true",
                        style: { display: "block", fill: "currentColor" } }, h("path", { d: "M4.5 2.7a1 1 0 0 1 1.53-.85l7.2 4.3a1 1 0 0 1 0 1.7l-7.2 4.3a1 1 0 0 1-1.53-.85z" }))), h("span", { style: labelStyle }, cmT("自动继续一次", "自動繼續一次", "Auto-continue once")));
                // The claude arm's list: a controlled SUB-CARD of the theme's own
                // model popover, drawn with the theme's own classes — we output
                // only classes and structure, the theme's stylesheet paints
                // everything. That sheet scopes every rule under
                // body[data-dsh-claude-style], and its sub-popover chrome scopes
                // under .dsh-claude-model-popover-sub — measured on the shipped
                // sheet: the sticky group rules, the selected-row fill
                // (option[data-active=true]) and the thin scrollbar all name that
                // ancestor. The float carries the exact class triple the theme's
                // own「更多模型」sub mounts (dsh-claude-popover-card
                // dsh-claude-model-popover dsh-claude-model-popover-sub). The
                // model-chunk wrapper stays unreused (the theme's virtualization
                // bookkeeping, not a group box). The primitives Menu cannot take
                // any of this: its rows are its own components with CSS-module
                // class names no external sheet can reach.
                //
                // The float is portaled INTO the card element — found from this
                // row's DOM with closest() — so the pointer moving onto the list
                // is still inside the card's DOM and the card's own mouseleave,
                // which closes the whole menu, never fires. MUT:menu-row-claude-float
                // MUT:menu-row-claude-inline-fallback
                var searchShown = open === true && options.length > 4;
                // The float's CONTENT, built once and shared by both containers:
                // the theme's search field (>4 entries, the host-parity rule) and
                // the scroll body with the grouped option rows.
                var claudeRows = (function () {
                    var row = function (option) {
                        var described = option.description !== null && option.description !== undefined;
                        return h("button", {
                            key: "claude-opt:" + option.value,
                            type: "button",
                            className: "dsh-claude-popover-item dsh-claude-model-option"
                                + (described ? " dsh-claude-model-described" : ""),
                            role: "menuitemradio",
                            "aria-checked": pickerValue === option.value ? "true" : "false",
                            "data-active": pickerValue === option.value ? "true" : "false",
                            "data-model-menu-fallback-option": option.value,
                            onClick: function () { writePicker(option.value); },
                        }, h("span", { className: "dsh-claude-model-copy" }, h("span", { className: "dsh-claude-model-line" }, h("span", { className: "dsh-claude-model-name" }, option.label)), described ? h("span", { className: "dsh-claude-model-desc" }, option.description) : null));
                    };
                    var rows = [];
                    var seen = {};
                    for (var ci = 0; ci < options.length; ci += 1) {
                        var option = options[ci];
                        var hay = (option.group + "/" + option.label + "/" + option.value).toLowerCase();
                        if (needle !== "" && hay.indexOf(needle) < 0)
                            continue;
                        if (seen[option.group] !== true) {
                            seen[option.group] = true;
                            rows.push(h("div", { key: "claude-rule:" + option.group, className: "dsh-claude-model-rule" }, h("span", { className: "dsh-claude-model-rule-name" }, option.group)));
                        }
                        rows.push(row(option));
                    }
                    return rows;
                })();
                var claudeSearch = searchShown ? h("div", { key: "claude-search", className: "dsh-claude-model-search" }, h("div", { className: "dsh-claude-model-search-field" }, h("input", {
                    className: "dsh-claude-model-search-input",
                    type: "text",
                    value: query,
                    placeholder: cmT("搜索模型", "搜尋模型", "Search models"),
                    "aria-label": cmT("搜索模型", "搜尋模型", "Search models"),
                    onChange: function (e) { setQuery(String(e.target.value)); },
                }))) : null;
                var claudeBody = h("div", { key: "claude-sub-body", className: "dsh-claude-model-sub-body",
                    style: { flex: "1 1 auto", minHeight: "0", overflowY: "auto" } }, claudeRows.length > 0 ? claudeRows
                    : h("div", { className: "dsh-claude-model-desc", style: { padding: "4px 8px" } }, cmT("没有匹配的模型", "沒有匹配的模型", "No matching models")));
                // Arrow walk over the option buttons: the primitives Menu provides
                // one on the host arm; the theme arm keeps the same reach without
                // reusing its components.
                var claudeListKeyDown = function (e) {
                    if (e.key !== "ArrowDown" && e.key !== "ArrowUp")
                        return;
                    var buttons = e.currentTarget.querySelectorAll("[data-model-menu-fallback-option]");
                    if (buttons.length === 0)
                        return;
                    var at = Array.prototype.indexOf.call(buttons, document.activeElement);
                    var next = e.key === "ArrowDown"
                        ? (at < 0 ? 0 : Math.min(buttons.length - 1, at + 1))
                        : (at < 0 ? buttons.length - 1 : Math.max(0, at - 1));
                    try {
                        buttons[next].focus();
                    }
                    catch (err) { /* no focus face */ }
                    e.preventDefault();
                };
                // The theme arm's next-level list. It is rendered as this row's
                // SIBLING, not through a portal: the row already lives inside the
                // theme's model card, so the layer is a card descendant by construction
                // — the card's mouseleave never fires while the pointer is on the list,
                // and no react-dom face, render-time ref lookup or missing-card
                // degradation path can swallow the click.
                var claudeFloat = claude === true && open === true && options.length > 0
                    ? h(ClaudeFallbackFloat, {
                        key: "fallback-picker-claude-float",
                        anchor: rowRef,
                        search: claudeSearch,
                        body: claudeBody,
                        onKeyDown: claudeListKeyDown,
                        onEnter: cancelHoverClose,
                        onLeave: scheduleHoverClose,
                    })
                    : null;
                // The host arm's list: the primitives Menu (the host「更多模型」-same surface),
                // anchored on the value row. The anchor is rendered BY the Menu
                // (Menu.d.ts: anchor is "rendered in place") — emitting valueRow
                // in the Fragment beside a Menu that carries it drew the row
                // TWICE, the duplicate the user screenshotted. The Menu is mounted
                // open-or-closed exactly like the host's own usage, so the value
                // row exists in both states and the list portals ABOVE the host
                // menu card: portal: true (document.body + CSS anchor positioning,
                // past every ancestor overflow clip), minWidthFromAnchor for the
                // host list's width behavior, and a listClassName one layer above
                // the host's card — the host ModelSelect menu and the primitives
                // portal layer both sit at z-index 1100, claude-style's model
                // popover sits at --dsh-claude-layer-float: 99999, so 1200 clears
                // every surface either theme draws and stays under the theme's own
                // takeover layer (2147483000).
                // The INLINE host arm: the primitives Menu anchored on the value row,
                // kept for a host that does not hand out openPane (old host /
                // degraded kit). With openPane the list lives in the pane slot, so
                // no anchored Menu is mounted at all.
                var picker = kit.Menu !== null && options.length > 0 && claude === false
                    ? h(kit.Menu, {
                        key: "fallback-picker",
                        open: open,
                        items: pickItems,
                        portal: true,
                        minWidthFromAnchor: true,
                        listClassName: "dsh-understudy-model-list",
                        search: searchShown ? {
                            label: cmT("搜索模型", "搜尋模型", "Search models"),
                            clearLabel: cmT("清除", "清除", "Clear"),
                            value: query,
                            onChange: function (next) { setQuery(String(next)); },
                            emptyMessage: cmT("没有匹配的模型", "沒有匹配的模型", "No matching models"),
                        } : undefined,
                        selectedId: pickerValue.length > 0 ? pickerValue : undefined,
                        onSelect: function (id) { writePicker(id); },
                        onClose: function () { setOpen(false); },
                        anchor: valueRow,
                    })
                    : null;
                // Degraded kit (no Menu primitive): a plain <select> with the same
                // options, so the picker still works without the kit — and the
                // value row is then emitted plainly, because there is no Menu to
                // render the anchor in place.
                var degradedPicker = kit.Menu === null && options.length > 0 && claude === false
                    ? h("select", {
                        key: "fallback-picker-degraded",
                        value: pickerValue,
                        "aria-label": view.demoted === true ? cmT("原模型", "原模型", "Original model") : cmT("兜底模型", "兜底模型", "Fallback model"),
                        onChange: function (e) { writePicker(e.target.value); },
                        onBlur: function () { setOpen(false); },
                        style: { margin: "0 8px 6px", font: "inherit" },
                    }, options.map(function (option) {
                        return h("option", { key: option.value, value: option.value }, option.group + " / " + option.label);
                    }))
                    : null;
                // ONE value row on every path: plainly on the pane arm (the list
                // lives in the pane slot) and beside the degraded select, through
                // the Menu's in-place anchor on the inline host arm, beside the
                // claude float (or its inline fallback) on the theme arm.
                // Row order: the user asked for the switch ABOVE the model row
                // ("在这前面应该还有一个项目'是否进入兜底模型'"): switch first, then
                // the label that flips with it, then the one-shot continue key.
                // On the inline host arm the Menu renders valueRow itself (its
                // anchor); on the claude arm valueRow and the float are siblings.
                return h(React.Fragment, null, switchRow, claude === true
                    ? h(React.Fragment, null, valueRow, claudeFloat)
                    : kit.Menu !== null
                        ? (picker === null ? valueRow : picker)
                        : h(React.Fragment, null, valueRow, degradedPicker), continueRow);
            }
            /**
             * Place the claude float layer. The layer is absolutely positioned INSIDE
             * the theme's model card: the card's backdrop-filter makes the card the
             * containing block for positioned descendants (a position:fixed child
             * would be laid out against the card anyway — absolute states that
             * intent). Offsets are measured from the card's PADDING box, which sits
             * one border width inside the border box the rect reports (clientLeft /
             * clientTop). The float sits at the card's LEFT when the viewport has
             * the room, above the card otherwise, and both axes converge into the
             * viewport with a fixed margin. MUT:menu-row-claude-place
             */
            function cmPlaceClaudeFloat(anchor, layer) {
                if (anchor === null || anchor === undefined || typeof anchor.getBoundingClientRect !== "function")
                    return;
                var host = layer.offsetParent;
                if (host === null || host === undefined || typeof host.getBoundingClientRect !== "function")
                    host = document.body;
                var rect = host.getBoundingClientRect();
                // The CARD is the box the panel hangs beside (the row's theme card);
                // fall back to the containing block when no card is above us.
                var card = host;
                try {
                    if (typeof anchor.closest === "function") {
                        var found = anchor.closest(".dsh-claude-model-popover:not(.dsh-claude-model-popover-sub)");
                        if (found !== null && found !== undefined)
                            card = found;
                    }
                }
                catch (e) { /* keep the containing block */ }
                var cardRect = card.getBoundingClientRect();
                var rowRect = anchor.getBoundingClientRect();
                var width = layer.offsetWidth;
                var height = layer.offsetHeight;
                var viewportW = document.documentElement.clientWidth;
                var viewportH = document.documentElement.clientHeight;
                var gap = 8, margin = 8;
                var left = cardRect.left - width - gap;
                var top = rowRect.top;
                if (left < margin) {
                    var above = cardRect.top - height - gap;
                    left = rowRect.left;
                    if (above >= margin)
                        top = above;
                }
                left = Math.max(margin, Math.min(left, viewportW - width - margin));
                top = Math.max(margin, Math.min(top, viewportH - height - margin));
                layer.style.left = Math.round(left - rect.left - host.clientLeft) + "px";
                layer.style.top = Math.round(top - rect.top - host.clientTop) + "px";
            }
            /**
             * The claude arm's float layer: the theme's own sub-popover chrome
             * portaled INTO the card element (a DOM descendant — the card's
             * mouseleave never fires while the pointer is on the list), placed once
             * before paint and again while scroll or resize move the surfaces. The
             * class triple is exactly the one the theme's own「更多模型」sub
             * mounts, so its sheet paints the panel, the search and the rows.
             * MUT:menu-row-claude-float
             */
            function ClaudeFallbackFloat(props) {
                var h = React.createElement;
                var layerRef = React.useRef(null);
                React.useLayoutEffect(function () {
                    var layer = layerRef.current;
                    if (layer === null || layer === undefined)
                        return undefined;
                    // Every clipping ancestor between the layer and the page is opened while
                    // the list is up (the theme card is overflow:hidden, and its footer may
                    // clip too) and restored exactly afterwards — the recorded inline value,
                    // removed when there was none.
                    var restores = [];
                    var node = layer.parentNode;
                    while (node !== null && node !== undefined && node.nodeType === 1
                        && node !== document.body && node !== document.documentElement) {
                        var overflow = "";
                        try {
                            overflow = window.getComputedStyle(node).overflow;
                        }
                        catch (e) {
                            overflow = "";
                        }
                        if (overflow !== "" && overflow !== "visible") {
                            var recorded = "";
                            try {
                                recorded = node.style.getPropertyValue("overflow");
                            }
                            catch (e) {
                                recorded = "";
                            }
                            restores.push([node, recorded]);
                            try {
                                node.style.setProperty("overflow", "visible");
                            }
                            catch (e) { }
                        }
                        node = node.parentNode;
                    }
                    var place = function () {
                        try {
                            cmPlaceClaudeFloat(props.anchor && props.anchor.current, layer);
                        }
                        catch (e) { /* stale geometry: keep the last place */ }
                    };
                    place();
                    var settle = 0;
                    try {
                        settle = window.requestAnimationFrame(place);
                    }
                    catch (e) { }
                    var onMove = function () { place(); };
                    try {
                        window.addEventListener("resize", onMove);
                        document.addEventListener("scroll", onMove, true);
                    }
                    catch (e) { /* the first place stands */ }
                    return function () {
                        try {
                            window.cancelAnimationFrame(settle);
                        }
                        catch (e) { }
                        try {
                            window.removeEventListener("resize", onMove);
                            document.removeEventListener("scroll", onMove, true);
                        }
                        catch (e) { }
                        for (var ri = 0; ri < restores.length; ri += 1) {
                            try {
                                if (restores[ri][1] === "")
                                    restores[ri][0].style.removeProperty("overflow");
                                else
                                    restores[ri][0].style.setProperty("overflow", restores[ri][1]);
                            }
                            catch (e) { }
                        }
                    };
                }, []);
                return h("div", {
                    ref: layerRef,
                    className: "dsh-claude-popover-card dsh-claude-model-popover dsh-claude-model-popover-sub",
                    "data-model-menu-fallback-list": "true",
                    // The sheet keeps every popover card invisible until its opener sets
                    // data-open=true (visibility:hidden, opacity:0, pointer-events:none —
                    // measured on the shipped sheet). Borrow the opener attribute and hold
                    // the visible state inline in case the attribute shape drifts.
                    "data-open": "true",
                    "data-dsh-understudy-fallback-float": "true",
                    style: {
                        position: "absolute", left: "0px", top: "0px",
                        visibility: "visible", opacity: "1", pointerEvents: "auto",
                    },
                    onKeyDown: props.onKeyDown,
                    onMouseEnter: props.onEnter,
                    onMouseLeave: props.onLeave,
                }, props.search, props.body);
            }
            /**
             * The pane face the host model menu mounts when the value row drills
             * (conversation.input.model.pane, keyed at fallback-model): the host
             * wraps it in its own `groups scrollable` container and hands the owner
             * controls (locked / dismiss / reportFailure), so this component draws
             * only the search field and the grouped rows. Group headings ride the
             * kit's MenuGroup (the host Menu's own sticky heading); the option rows
             * keep the host menu-cell metrics the row itself was measured against,
             * as role=menuitemradio buttons so the host keyboard walk reaches them.
             * MUT:menu-row-pane-slot
             */
            function FallbackModelPane(props) {
                var h = React.createElement;
                var kit = cmKit;
                var primitivesKit = primitives === null || primitives === undefined ? {} : primitives;
                // The pane's close gesture is the host's own dismiss: it closes the
                // menu and refocuses the trigger synchronously (ModelMenuControls).
                var core = cmFallbackPickerCore(props, function () {
                    try {
                        if (typeof props.dismiss === "function")
                            props.dismiss();
                    }
                    catch (e) { /* no dismiss face: the pane stays */ }
                });
                var options = core.options;
                var needle = core.needle;
                var pickerValue = core.pickerValue;
                var has = function (v) { return v !== null && v !== undefined && (typeof v === "function" || (typeof v === "object" && typeof v.render === "function")); };
                var Group = has(primitivesKit.MenuGroup) === true ? primitivesKit.MenuGroup : null;
                var Check = has(primitivesKit.IconCheckOutlineRegular) === true ? primitivesKit.IconCheckOutlineRegular : null;
                // The pane carries its own search field: the host draws one only on its
                // model pane, never on a detail pane. Same >4-entries rule as every arm.
                var search = options.length > 4 ? (kit.Input !== null && kit.Input !== undefined
                    ? h(kit.Input, {
                        type: "text", value: core.query,
                        placeholder: cmT("搜索模型", "搜尋模型", "Search models"),
                        "aria-label": cmT("搜索模型", "搜尋模型", "Search models"),
                        onChange: function (e) { core.setQuery(String(e.target.value)); },
                        style: { margin: "0 8px 6px" },
                    })
                    : h("input", {
                        type: "text", value: core.query,
                        placeholder: cmT("搜索模型", "搜尋模型", "Search models"),
                        "aria-label": cmT("搜索模型", "搜尋模型", "Search models"),
                        onChange: function (e) { core.setQuery(String(e.target.value)); },
                        style: { margin: "0 8px 6px", font: "inherit" },
                    })) : null;
                // Grouped rows in catalog order; the query filters the same index the
                // row's own lists filter (name, id and provider, case-insensitive).
                var buckets = [];
                var byName = {};
                for (var oi = 0; oi < options.length; oi += 1) {
                    var option = options[oi];
                    var hay = (option.group + "/" + option.label + "/" + option.value).toLowerCase();
                    if (needle !== "" && hay.indexOf(needle) < 0)
                        continue;
                    var selected = pickerValue === option.value;
                    var pick = (function (value) { return function () { core.writePicker(value); }; })(option.value);
                    var rowLabel = h("span", { style: { flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "13px", lineHeight: "20px" } }, option.label);
                    var rowCheck = selected === true && Check !== null
                        ? h(Check, { style: { width: "16px", height: "16px", flex: "none" }, "aria-hidden": "true" })
                        : null;
                    var rowEl = h("button", {
                        key: "pane-opt:" + option.value,
                        type: "button",
                        role: "menuitemradio",
                        "aria-checked": selected === true,
                        disabled: props.locked === true || core.busy === true,
                        onClick: pick,
                        // The same menu-cell metrics the row's own cells use on this arm
                        // (min-height 34px, padding 0 8px, gap 6px), so the pane rows sit
                        // level with the host's own rows in the same surface.
                        style: {
                            display: "flex", alignItems: "center", width: "100%", minHeight: "34px",
                            gap: "6px", padding: "0 8px", background: "none", border: "none",
                            cursor: "pointer", font: "inherit", color: "var(--dsw-alias-label-primary)",
                            textAlign: "left", borderRadius: "var(--dsw-radius-md)",
                        },
                    }, rowLabel, rowCheck);
                    if (byName[option.group] === undefined) {
                        byName[option.group] = { key: option.group, rows: [] };
                        buckets.push(byName[option.group]);
                    }
                    byName[option.group].rows.push(rowEl);
                }
                var sections = [];
                for (var bi = 0; bi < buckets.length; bi += 1) {
                    var bucket = buckets[bi];
                    sections.push(Group !== null
                        ? h(Group, { key: "pane-group:" + bucket.key, label: bucket.key }, bucket.rows)
                        : h(React.Fragment, { key: "pane-group:" + bucket.key }, h("div", { style: { padding: "6px 8px 2px", fontSize: "11px", lineHeight: "14px", color: "var(--dsw-alias-label-tertiary)" } }, bucket.key), bucket.rows));
                }
                return h(React.Fragment, null, search, sections.length > 0 ? sections
                    : h("div", { style: { padding: "6px 8px", fontSize: "12px", color: "var(--dsw-alias-label-tertiary)" } }, cmT("没有匹配的模型", "沒有匹配的模型", "No matching models")));
            }
            // ---- the DS Bot arm: a model bar under DS Bot's composer card --------
            //
            // DS Bot shadows the host's model picker (conversation.input.model) with
            // nothing — a Bot's model lives in its details panel — so the two rows
            // registered into the host model menu above never mount on a DS Bot
            // page. The dock list (conversation.input.dock, session scope) is the
            // one sanctioned seat around the composer that DS Bot leaves open (the
            // timeline progress row and the cost strip ride it): the bar registers
            // there and orders itself BELOW the card (the composer stack is a
            // column flex; the composer root is order 0).
            //
            // Left to right: the model in effect (the session's current route from
            // the directory store the value row reads, labelled through the
            // catalog) with the episode status; the fallback switch; the value row
            // (fallback target / original) opening the host Menu anchored on it;
            // the one-shot continue key; a transient failure notice — the host
            // toast channel belongs to the model menu DS Bot hides, so here a
            // failure says itself. The picker core is the ONE copy
            // (cmFallbackPickerCore): the writes are the same two the menu rows
            // issue; nothing new can be written from here.
            //
            // Two components on purpose: the outer one owns the DS Bot wait (a
            // cold-boot render can precede the marker) and the subagent check, and
            // mounts the inner one only when there is something to draw, so the
            // inner one's hooks never change count across renders.
            function DsBotModelBar(props) {
                var h = React.createElement;
                var active = cmDsBotActive();
                var bumpPair = React.useState(function () { return 0; });
                React.useEffect(function () {
                    if (active)
                        return undefined;
                    return cmWatchDsBot(function () { bumpPair[1](function (n) { return n + 1; }); });
                }, [active]);
                var subagent = false;
                try {
                    if (typeof props.useSession === "function") {
                        subagent = props.useSession(function (snapshot) { return snapshot ? snapshot.subagent !== null : false; }) === true;
                    }
                }
                catch (e) {
                    subagent = false;
                }
                if (!active || subagent || typeof props.sessionId !== "string" || props.sessionId === "")
                    return null;
                return h(DsBotModelBarInner, { sessionId: props.sessionId, useSession: props.useSession });
            }
            function DsBotModelBarInner(props) {
                var h = React.createElement;
                var kit = cmKit;
                var Chevron = kit.icons.IconChevronDownOutlineRegular || null;
                var PlayIcon = kit.icons.IconPlayOutlineRegular || null;
                var openPair = React.useState(function () { return false; });
                var open = openPair[0];
                var setOpen = openPair[1];
                var noticePair = React.useState(function () { return ""; });
                var notice = noticePair[0];
                var setNotice = noticePair[1];
                var noticeTimer = React.useRef(null);
                var anchorRef = React.useRef(null);
                React.useEffect(function () {
                    return function () {
                        try {
                            if (noticeTimer.current !== null)
                                window.clearTimeout(noticeTimer.current);
                        }
                        catch (e) { }
                    };
                }, []);
                // A failure says itself here (6 s): the host toast channel belongs
                // to the model menu DS Bot hides. Successes stay silent, exactly
                // like the menu rows.
                var report = function (message) {
                    setNotice(message === null || message === undefined ? "" : String(message));
                    try {
                        if (noticeTimer.current !== null)
                            window.clearTimeout(noticeTimer.current);
                        noticeTimer.current = window.setTimeout(function () { noticeTimer.current = null; setNotice(""); }, 6000);
                    }
                    catch (e) { }
                };
                var core = cmFallbackPickerCore(Object.assign({}, props, { reportFailure: report }), setOpen);
                var view = core.view;
                var busy = core.busy;
                var act = core.act;
                var refresh = core.refresh;
                var pickerValue = core.pickerValue;
                var options = core.options;
                var needle = core.needle;
                var query = core.query;
                var setQuery = core.setQuery;
                var currentRoute = core.currentRoute;
                var writePicker = core.writePicker;
                // The model in effect, labelled through the catalog; the value
                // row's own provider/model spelling until the catalog loads.
                var currentLabel = cmRouteLabel(currentRoute) || "";
                if (currentLabel !== "") {
                    for (var ci = 0; ci < options.length; ci += 1) {
                        if (options[ci].value === currentLabel) {
                            currentLabel = options[ci].label;
                            break;
                        }
                    }
                }
                var waiting = cmWaitingOf(cmEngineState, props.sessionId);
                var statusText = view.demoted === true
                    ? cmT("兜底中", "兜底中", "on fallback")
                    : waiting !== null
                        ? (waiting.byplan === true
                            ? cmT("等待套餐重置", "等待套餐重置", "waiting for the plan to reset")
                            : cmT("等待中", "等待中", "waiting"))
                        : cmT("套餐中", "套餐中", "on plan");
                var statusColor = view.demoted === true || waiting !== null ? MFX_WARN : MFX_RUNNING;
                // The same two writes the menu rows issue, through the one core.
                var toggleFallback = function () {
                    if (busy)
                        return;
                    if (view.demoted === true) {
                        act({ on: false }, function (answer) {
                            if (answer && answer.ok === true)
                                return;
                            if (answer && answer.reason === "not-demoted")
                                return cmT("本会话不在降级记录中。", "本會話不在降級記錄中。", "This session is not in a fallback episode.");
                            if (answer && answer.reason === "disabled")
                                return cmT("套餐耗尽策略已关闭。", "套餐耗盡策略已關閉。", "The plan-exhaustion policy is off.");
                            if (answer && answer.reason === "switch-failed")
                                return cmT("没有切回：目标模型没有接受还原。", "沒有切回：目標模型沒有接受還原。", "Not restored: the target model refused the switch.");
                            return cmT("没有切回：引擎没有回应。", "沒有切回：引擎沒有回應。", "Not restored: the engine did not answer.");
                        });
                    }
                    else {
                        act({ on: true }, function (answer) {
                            if (answer && answer.ok === true)
                                return;
                            if (answer && answer.reason === "already-demoted")
                                return cmT("已经在降级记录中。", "已經在降級記錄中。", "Already in a fallback episode.");
                            if (answer && answer.reason === "lane-empty")
                                return cmT("兜底泳道为空：到插件设置里配一条降级路线。", "兜底泳道為空：到外掛設定裡配一條降級路線。", "The fallback lane is empty: configure one route in this plugin's settings first.");
                            if (answer && answer.reason === "switch-failed")
                                return cmT("模型没有切过去：目标模型没有接受。", "模型沒有切過去：目標模型沒有接受。", "Not switched: the target model refused the selection.");
                            if (answer && answer.reason === "disabled")
                                return cmT("套餐耗尽策略已关闭。", "套餐耗盡策略已關閉。", "The plan-exhaustion policy is off.");
                            return cmT("没有降级：引擎没有回应。", "沒有降級：引擎沒有回應。", "Not demoted: the engine did not answer.");
                        });
                    }
                };
                var runningNow = false;
                try {
                    if (typeof props.useSession === "function")
                        runningNow = props.useSession(function (snapshot) { return snapshot ? snapshot.running === true : false; }) === true;
                }
                catch (e) {
                    runningNow = false;
                }
                var continueOnce = function () {
                    if (busy)
                        return;
                    core.setBusy(true);
                    void cmContinue(props.sessionId).then(function (answer) {
                        core.setBusy(false);
                        if (!(answer && answer.ok === true)) {
                            report(answer && answer.reason === "not-queueable"
                                ? cmT("没有排队：会话正忙或已有排队的消息。", "沒有排隊：會話正忙或已有排隊的訊息。", "Not queued: the conversation is busy or already has a queued message.")
                                : cmT("没有发送：引擎没有回应。", "沒有發送：引擎沒有回應。", "Not sent: the engine did not answer."));
                        }
                        refresh();
                    });
                };
                // 「更多模型」-same list: grouped rows drawn from the SAME catalog,
                // filtered by the same index the host search narrows.
                var pickItems = [];
                var seenGroups = {};
                for (var oi = 0; oi < options.length; oi += 1) {
                    var option = options[oi];
                    var hay = (option.group + "/" + option.label + "/" + option.value).toLowerCase();
                    if (needle !== "" && hay.indexOf(needle) < 0)
                        continue;
                    if (seenGroups[option.group] !== true) {
                        seenGroups[option.group] = true;
                        pickItems.push({ type: "label", id: "g:" + option.group, text: option.group });
                    }
                    pickItems.push({ id: option.value, label: option.label });
                }
                // Metrics: the cost strip's own 12px/18px line under the same
                // composer; the bar aligns with the card (same side paddings as
                // the composer root DS Bot styles) and wraps when narrow.
                var barStyle = {
                    order: 1, flex: "0 0 auto", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px 12px",
                    width: "min(100%, calc(var(--bt-composer-max-w, 812px) + 27px))", margin: "0 auto",
                    padding: "0 11px 8px 16px", boxSizing: "border-box",
                    font: "12px/18px var(--dsw-font-family, inherit)", color: "var(--dsw-alias-label-secondary)",
                };
                var chipStyle = { display: "inline-flex", alignItems: "center", gap: "6px", minWidth: "0", fontWeight: "500", color: "var(--dsw-alias-label-primary)" };
                var dotStyle = { width: "8px", height: "8px", borderRadius: "50%", background: statusColor, flex: "none" };
                var ellipsisStyle = { minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
                var buttonStyle = {
                    display: "inline-flex", alignItems: "center", gap: "6px", minHeight: "24px", padding: "0 8px",
                    background: "none", border: "none", borderRadius: "var(--dsw-radius-md)", cursor: "pointer",
                    font: "inherit", color: "inherit", textAlign: "left",
                };
                var chip = h("span", {
                    "data-dsh-understudy-dsbot-current": "true",
                    title: cmT("当前生效的模型；该 Bot 的模型在它的详情面板里改。这里只显示，切换降级与目标在右侧。", "當前生效的模型；該 Bot 的模型在它的詳情面板裡改。這裡只顯示，切換降級與目標在右側。", "The model in effect; a Bot's own model is changed in its details panel. This only shows it — fallback and target are switched on the right."),
                    style: chipStyle,
                }, h("span", { "aria-hidden": "true", style: dotStyle }), h("span", { style: ellipsisStyle }, currentLabel !== "" ? currentLabel : cmT("读取中…", "讀取中…", "reading…")), h("span", { style: { flex: "none", color: statusColor } }, "· " + statusText));
                var switchLabel = cmT("是否进入兜底模型", "是否進入兜底模型", "Use the fallback model");
                var switchRow = h("label", {
                    "data-dsh-understudy-dsbot-switch": "true",
                    title: switchLabel,
                    style: { display: "inline-flex", alignItems: "center", gap: "6px", cursor: busy ? "default" : "pointer" },
                }, h(kit.Switch, {
                    id: "mfx-dsbot-fallback-switch",
                    checked: view.demoted === true,
                    label: switchLabel,
                    disabled: busy === true,
                    onChange: function () { toggleFallback(); },
                }), h("span", { style: ellipsisStyle }, switchLabel));
                var valueButton = h("button", {
                    type: "button",
                    key: "dsbot-fallback-value",
                    ref: anchorRef,
                    "data-model-menu-fallback-value": "true",
                    role: "menuitemradio",
                    "aria-checked": view.demoted === true,
                    "aria-haspopup": "menu",
                    "aria-expanded": open === true,
                    "aria-label": view.demoted === true ? cmT("原模型", "原模型", "Original model") : cmT("兜底模型", "兜底模型", "Fallback model"),
                    title: view.demoted === true
                        ? cmT("原模型：窗口恢复后切回它。", "原模型：窗口恢復後切回它。", "Original model: the restore comes back here when the plan returns.")
                        : cmT("兜底模型：下次降级落到这里。", "兜底模型：下次降級落到這裡。", "Fallback model: the next demotion lands here."),
                    disabled: busy === true,
                    onClick: function () { setOpen(function (prev) { return !prev; }); },
                    style: buttonStyle,
                }, h("span", { style: { flex: "none", whiteSpace: "nowrap" } }, view.demoted === true ? cmT("原模型", "原模型", "Original model") : cmT("兜底模型", "兜底模型", "Fallback model")), h("span", { style: Object.assign({}, ellipsisStyle, { color: "var(--dsw-alias-label-primary)" }) }, pickerValue.length > 0 ? pickerValue : cmT("尚未选择", "尚未選擇", "none yet")), Chevron !== null ? h(Chevron, { style: { width: "12px", height: "12px", flex: "none", color: "var(--dsw-alias-label-tertiary)" }, "aria-hidden": "true" }) : null);
                var picker = kit.Menu !== null && options.length > 0
                    ? h(kit.Menu, {
                        key: "dsbot-fallback-picker",
                        open: open,
                        items: pickItems,
                        portal: true,
                        minWidthFromAnchor: true,
                        listClassName: "dsh-understudy-model-list",
                        search: options.length > 4 ? {
                            label: cmT("搜索模型", "搜尋模型", "Search models"),
                            clearLabel: cmT("清除", "清除", "Clear"),
                            value: query,
                            onChange: function (next) { setQuery(String(next)); },
                            emptyMessage: cmT("没有匹配的模型", "沒有匹配的模型", "No matching models"),
                        } : undefined,
                        selectedId: pickerValue.length > 0 ? pickerValue : undefined,
                        onSelect: function (id) { writePicker(id); },
                        onClose: function () { setOpen(false); },
                        anchor: valueButton,
                    })
                    : (kit.Menu === null && options.length > 0
                        ? h("span", { key: "dsbot-fallback-degraded", style: { display: "inline-flex", alignItems: "center", gap: "4px" } }, h("span", { style: { flex: "none", whiteSpace: "nowrap" } }, view.demoted === true ? cmT("原模型", "原模型", "Original model") : cmT("兜底模型", "兜底模型", "Fallback model")), h("select", {
                            "aria-label": cmT("兜底模型", "兜底模型", "Fallback model"),
                            value: pickerValue,
                            disabled: busy === true,
                            onChange: function (e) { writePicker(e.target.value); },
                            style: { font: "inherit", maxWidth: "220px" },
                        }, options.map(function (option) {
                            return h("option", { key: option.value, value: option.value }, option.group + " / " + option.label);
                        })))
                        : valueButton);
                // The continue key is a LABELLED GHOST chip, never a filled disc: the bar
                // sits right under the composer's send button, and a blue play disc at the
                // row's end read as a broken second send button (W529).
                var continueLabel = cmT("继续一次", "繼續一次", "Continue once");
                var continueGlyph = PlayIcon !== null
                    ? h(PlayIcon, { style: { width: "14px", height: "14px" } })
                    : h("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true",
                        style: { display: "block", fill: "currentColor" } }, h("path", { d: "M4.5 2.7a1 1 0 0 1 1.53-.85l7.2 4.3a1 1 0 0 1 0 1.7l-7.2 4.3a1 1 0 0 1-1.53-.85z" }));
                var continueRow = runningNow === true ? null : h("button", {
                    type: "button",
                    key: "dsbot-continue",
                    "data-model-menu-fallback-continue": "true",
                    "data-dsh-understudy-dsbot-continue": "true",
                    // No aria-label: the visible text IS the accessible name (WCAG 2.5.3
                    // Label in Name — a voice user says「继续一次」and hits this chip); the
                    // long sentence stays on the hover title.
                    title: cmT("自动继续：发送一次请继续", "自動繼續：發送一次請繼續", "Auto-continue: send one continue"),
                    disabled: busy === true,
                    onClick: continueOnce,
                    style: {
                        display: "inline-flex", alignItems: "center", gap: "5px", height: "24px", padding: "0 10px", flex: "none",
                        border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "999px", cursor: "pointer",
                        background: "transparent", color: "var(--dsw-alias-label-secondary)",
                        font: "inherit", whiteSpace: "nowrap",
                    },
                }, h("span", { "aria-hidden": "true", style: { display: "inline-grid", placeItems: "center", width: "14px", height: "14px" } }, continueGlyph), h("span", null, continueLabel));
                var noticeRow = notice === "" ? null
                    : h("span", { "data-dsh-understudy-dsbot-notice": "true", role: "status", style: { color: MFX_ERROR, whiteSpace: "normal" } }, notice);
                return h("div", {
                    "data-dsh-understudy-dsbot-bar": "true",
                    role: "group",
                    "aria-label": cmT("当前模型", "當前模型", "Current model"),
                    style: barStyle,
                }, chip, switchRow, picker, continueRow, noticeRow);
            }
            // ---- the portaled model list's one style hook ----------------------
            //
            // listClassName is the ONLY style hook that reaches a portaled Menu
            // list (it renders under document.body, outside this subtree). The
            // sheet is installed once here, beside the registration that uses it:
            // The list must sit ABOVE both worlds: the host's own model menu
            // (ModelSelect .menu: z-index 1100; the primitives portal layer .portal
            // is also 1100) AND claude-style's redrawn menu card, which raises its
            // own --dsh-claude-layer-float token to 99999. A fixed 1200 lost to that
            // token, so the value is max(calc(var(--dsh-claude-layer-float, 1000) + 1),
            // 1101): with the token present it clears the float layer by one; without
            // it (the stock host) it clears the 1100 menu by one. Both stay far under
            // the theme's takeover layer (2147483000), so theme chrome still wins on
            // top. The width behavior rides on minWidthFromAnchor, not here.
            (function cmInstallListStyle() {
                try {
                    var styleEl = document.createElement("style");
                    styleEl.setAttribute("data-dsh-understudy", "model-list");
                    // Two rules live in this one sheet.
                    //  - the portaled host list's z-index (above both worlds' menus).
                    //  - the switch tier: claude-style draws its team switch as a
                    //    30x18 capsule with a 14px knob travelling 12px (measured on
                    //    its sheet), while the kit Switch is a fixed 36x20/16px one
                    //    that ignores style props. Scoped to OUR row's data attribute
                    //    AND to the themed body, so the stock host keeps its own
                    //    36x20 sibling geometry.
                    styleEl.textContent = ".dsh-understudy-model-list{z-index:max(calc(var(--dsh-claude-layer-float, 1000) + 1), 1101) !important;}"
                        + "body[data-dsh-claude-style] [data-model-menu-fallback-switch] button[role=switch]"
                        + "{width:30px !important;height:18px !important;padding:2px !important;border-radius:9px !important;}"
                        + "body[data-dsh-claude-style] [data-model-menu-fallback-switch] button[role=switch]>span"
                        + "{width:14px !important;height:14px !important;}"
                        + "body[data-dsh-claude-style] [data-model-menu-fallback-switch] button[role=switch][aria-checked=true]>span"
                        + "{transform:translate(12px) !important;}";
                    document.head.appendChild(styleEl);
                }
                catch (e) { /* a headless or frozen document still renders the list unported */ }
            })();
            //
            // TWO registrations in the composer's model menu, under the "agent-team"
            // entry, through the host's own public slots:
            //   conversation.input.model.options — BOTH entries (the switch row and
            //     the value row) render inside this one cell; scope session; order 1
            //     sorts it right after the agent-team row, which registers without
            //     an order.
            //   conversation.input.model.pane — the value row's next-level list
            //     for a host that hands out openPane: the host drills its detail
            //     pane and renders this entry inside its `groups scrollable`
            //     container, keyed at fallback-model (the key the row drills and
            //     the key its data-model-menu-pane carries for focus return).
            //     claude-style still replaces openPane with a
            //     pluginPaneUnsupported notice and never mounts the pane, so the
            //     themed card never reaches it — its float is self-contained.
            // Both read the SHARED engine mirror (cmLoadEngineState /
            // cmSubscribeEngineState — the same poll the page uses) and
            // write through the single manual route.
            ctx.slots.inject("conversation.input.model.options", function () {
                return ctx.slots.register({
                    name: "conversation.input.model.options",
                    id: "fallback-model",
                    order: 1,
                    label: cmT("兜底模型", "兜底模型", "Fallback model")
                }, FallbackModelRow);
            });
            ctx.slots.inject("conversation.input.model.pane", function () {
                return ctx.slots.register({
                    name: "conversation.input.model.pane",
                    key: "fallback-model",
                    label: cmT("兜底模型", "兜底模型", "Fallback model")
                }, FallbackModelPane);
            });
            // The DS Bot arm: the same switch and value rows, drawn as a bar under
            // DS Bot's composer card (see DsBotModelBar). Registered unconditionally
            // — the component answers null on every page that is not DS Bot's, so
            // the stock host and claude-style keep their own model menu untouched.
            ctx.slots.inject("conversation.input.dock", function () {
                return ctx.slots.register({
                    name: "conversation.input.dock",
                    id: "understudy-model-bar",
                    order: 100,
                    label: cmT("当前模型", "當前模型", "Current model")
                }, DsBotModelBar);
            });
        }
        // dispose is the Host's teardown hook (called on every fiber re-install);
        // stopping the shared mirror here is what keeps a disposed plugin from
        // polling the Host forever — and keeps a test process exitable.
        return { name: PLUGIN_ID, inject: inject, apply: apply, dispose: cmStopEngineState };
    } });
