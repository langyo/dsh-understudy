/**
 * dsh-understudy — conversation mode engine (host half).
 *
 * One policy answers "what happens when a plan/credit bucket runs dry?"
 * for every conversation, main sessions and subagents alike. There is no
 * mode setting to keep in sync: the mode is read off the lane in force at
 * this minute —
 *
 *   - lane non-empty (`fallback`) — step down the lane of candidate models in
 *     priority order, one after another, and come back up when the plan
 *     returns.
 *   - lane empty (`pause`) — hold the conversation until the watched plan
 *     resets, then resume. An all-day empty lane means "wait all day".
 *
 * Crossing a boundary between schedule periods (the resolved profile or the
 * resolved lane changed) recomputes the IDLE conversations once under the
 * new policy: a conversation waiting on the plan is released onto the new
 * lane when one appears, and a demoted conversation returns to its plan
 * model and parks when the lane empties. A conversation with a turn in
 * flight is left alone — its next turn already follows the new policy.
 *
 * Both modes share three behaviours the user asked for explicitly:
 *
 *   1. **Original-route memory.** When a conversation is running on a metered
 *      (non-plan) model because its plan ran out, that fact is recorded on the
 *      session. When the plan comes back the conversation is put back on the
 *      model the user originally chose — it must not keep burning pay-per-token
 *      quota. The choice is recorded durably on the session as a
 *      `plugin:conversation-mode/demoted` record, and a
 *      `plugin:conversation-mode/retired` marker closes the episode when the
 *      conversation is restored. Two explicit user acts keep the episode open
 *      against a mid-episode move: re-pointing the original through the row
 *      (the record then carries `repointed: true`, honored live and on cold
 *      adoption) — that instruction outranks ANY later move, an off-lane one
 *      included, because it is the user's last word on where the restore
 *      lands — and sitting on the episode's own fallback arrangement (the
 *      row's target, or a lane member), the arrange-the-fallback-by-hand
 *      flow the row's own surfaces invite. Any OTHER move — an off-lane
 *      route with no re-point — closes the episode where the user left it,
 *      their choice winning (T43/T48/T71/T149 pin that invariant). Without
 *      the two keepers the arrangement used to be closed un-restored on plan
 *      recovery and the conversation burned the metered route forever
 *      (2026-12-21 live traces). A cold start replays only episodes still
 *      open.
 *
 *   2. **Gradual wake.** A plan that returns does not release every waiting
 *      conversation at once (a platform rate limiter would cut the burst). Up to
 *      `wakeBatch` conversations resume per `wakeIntervalMs`, oldest wait first.
 *      A plain rate limit gets the same treatment plus an escalating delay of
 *      its own (doubling per consecutive 429, capped, reset by a healthy turn):
 *      plan health releases plan waiters, never rate-limit ones.
 *
 *   3. **Subagent parity is about governance, not routing.** A subagent
 *      session's failures are handled exactly like a main session's: same
 *      detection, same lane, same park, same restore. Subagent ROUTING is not
 *      touched: the host's `allowedModels` is a membership allowlist consulted
 *      only for an explicit selection, and nothing in the host turns list order
 *      into a default route — so publishing the lane would not make dispatch
 *      follow it, and (being first-wins) could displace the operator's list.
 *
 * Plan state comes from `costMeter`'s `codingPlans[<provider>].windows[<window>]`.
 * That is one quota family among the several the meter tracks: its balance,
 * go-quota, custom-balance and gateway-quota surfaces are NOT read here.
 */
import { randomUUID } from 'node:crypto';
/**
 * Build one user message for `agent.followup`.
 *
 * The host treats an object with `role`/`content`/`source` as a user message;
 * the plugin owns its shape (the same reason auto-continue builds its own
 * rather than importing a subpath that may move between host versions).
 * @param text - message body.
 * @param source - stable source tag recorded on the message.
 * @returns the message to hand to `agent.followup`.
 */
function userMessage(text, source) {
    return Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text })]),
        source: Object.freeze({ kind: source }),
    });
}
/** Current log length of a session, across the accessors hosts expose. */
function sessionSeq(session) {
    if (session === undefined || session === null)
        return 0;
    const seq = typeof session.seq === 'number' ? session.seq : Number(session.seq);
    if (Number.isFinite(seq))
        return seq;
    if (typeof session.length === 'number')
        return session.length;
    return 0;
}
/** Replay a session log through `visit` in sequence order. */
function scanSession(session, visit) {
    if (session === undefined || session === null || typeof session.eventAt !== 'function')
        return;
    const end = sessionSeq(session);
    for (let seq = 0; seq < end; seq += 1) {
        try {
            visit(session.eventAt(seq));
        }
        catch {
            /* a torn read is not worth failing the policy over */
        }
    }
}
/**
 * Whether a conversation has ever run a turn.
 *
 * The EMPTY SHELLS rule the recovery walk applies (see the lane batch's
 * hasTurn fold) lives here too, at the nudge choke point: a conversation with
 * NO turn boundary has nothing to resume, and nudging one only mints an
 * untitled conversation whose sole content is this continue. The scan reads
 * positions one by one with an EARLY EXIT — a started conversation is usually
 * decided in the first events — and a torn read is not worth failing the
 * policy over (the same rule scanSession applies).
 */
function sessionHasTurn(session) {
    if (session === undefined || session === null || typeof session.eventAt !== 'function')
        return false;
    const end = sessionSeq(session);
    for (let seq = 0; seq < end; seq += 1) {
        let event;
        try {
            event = session.eventAt(seq);
        }
        catch {
            continue;
        }
        if (event?.type === 'turn/start' || event?.type === 'turn/end')
            return true;
    }
    return false;
}
/**
 * Durable record of the route a conversation was demoted away from.
 *
 * This MUST be a plugin record (`plugin:` prefix, written through
 * `appendPluginRecord` so the event carries `ignorable: true`). A bare custom
 * type is unknown to the host and, because it is not ignorable, the
 * persistence gate refuses the entire session log on the next read
 * (dsh-session-persistence/src/storage-contract.ts validateStoredEvents).
 * Writing one would make every demoted conversation unreadable after a
 * restart — data loss, not a cosmetic bug.
 */
const DEMOTED_RECORD = 'plugin:conversation-mode/demoted';
/**
 * Retired marker: written when a demotion episode ends (restored, or the user
 * moved the conversation themselves). A cold start treats a demotion record as
 * live only when it is the LAST of the two — otherwise replay would re-impose
 * a route the user has since abandoned.
 */
const RETIRED_RECORD = 'plugin:conversation-mode/retired';
/**
 * Durable record of the route a conversation's fallback row names as its
 * fallback TARGET — the model its NEXT demotion lands on, whether that
 * demotion is manual or quota-driven.
 *
 * Same family rules as DEMOTED_RECORD: a `plugin:` record through
 * `appendPluginRecord` only, so the persistence gate keeps accepting the log.
 * The fold (openFallbackOfEvents) keeps the LAST record with a usable route —
 * there is no retire marker for this one: the target is a per-session
 * PREFERENCE, not episode state, so it deliberately survives a restore and is
 * only ever replaced by a newer target record.
 */
const FALLBACK_RECORD = 'plugin:conversation-mode/fallback-target';
/**
 * Write one durable plugin record, if the host offers the sanctioned writer.
 *
 * `appendPluginRecord` stamps `ignorable: true`, which is what keeps the log
 * readable across restarts. Falling back to a bare `session.append` would
 * produce an unknown, non-ignorable type — the exact shape the persistence
 * gate refuses — so a host without the writer gets no record at all (the
 * demotion then simply does not survive a restart, which is a degradation,
 * not corruption).
 * @param session - session whose log receives the record.
 * @param type - namespaced `plugin:` record type.
 * @param data - JSON payload.
 * @returns whether the record was written.
 */
function writePluginRecord(session, type, data, appendPluginRecord) {
    if (session === undefined || session === null)
        return false;
    // The host exports this as a package-level function; `Session` has no such
    // method. Using a method call was a silent no-op that lost the record.
    if (typeof appendPluginRecord === 'function') {
        appendPluginRecord(session, type, data);
        return true;
    }
    return false;
}
/** Milliseconds a conversation may be parked before we give up waiting. */
const MAX_WAIT_MS = 12 * 60 * 60 * 1000;
/**
 * Interval of the periodic policy sweep.
 *
 * Named because the value previously lived inline at the setInterval call and
 * the sweep's cadence is quoted in user-facing copy; one spelling, one place.
 */
const TICK_MS = 15000;
/**
 * Recovery-scan budget: persisted logs replay-validated per tick. Whole-log
 * replay is the expensive part, so the walk is spread across ticks rather
 * than burst-scanned; the walk covers the whole corpus over as many ticks as
 * it takes (no cap — an interrupted conversation may be an OLD creation).
 */
const RECOVERY_SCAN_BUDGET = 10;
/**
 * Read one plan bucket's usage from a cost-meter snapshot.
 * @param state - `costMeter.getLocalState()` result.
 * @param bucket - `provider:window` key the user watches.
 * @returns percent used, reset time in ms, or undefined when unavailable.
 */
function readPlanWindow(state, bucket) {
    if (state === null || typeof state !== 'object')
        return undefined;
    const separator = bucket.indexOf(':');
    if (separator <= 0)
        return undefined;
    const provider = bucket.slice(0, separator);
    const window = bucket.slice(separator + 1);
    const plan = state.codingPlans?.[provider];
    if (plan === undefined || plan === null)
        return undefined;
    const entry = plan.windows?.[window];
    if (entry === undefined || entry === null)
        return undefined;
    const percent = typeof entry.percent === 'number' ? entry.percent : undefined;
    const resetsAt = typeof entry.resetsAt === 'string' ? Date.parse(entry.resetsAt) : Number.NaN;
    return {
        percent,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
        unlimited: entry.unlimited === true,
        text: typeof entry.text === 'string' ? entry.text : undefined,
    };
}
/**
 * A plan counts as drained when its own window reports full, or when the
 * provider says so in words (some vendors report exhaustion without a percent).
 * @param window - one plan window reading.
 * @returns whether this plan is currently unusable.
 */
function windowDrained(window) {
    if (window === undefined)
        return false;
    // An unlimited plan can still report percent:100 (a cap it never
    // enforces); treating that as drained would strand every demotion.
    if (window.unlimited === true)
        return false;
    if (typeof window.percent === 'number' && window.percent >= 100)
        return true;
    const text = window.text;
    if (typeof text !== 'string' || text.length === 0)
        return false;
    return /(exhaust|depleted|no remaining|used up|quota|limit reached|用尽|耗尽|已达上限)/i.test(text);
}
/**
 * Wire the conversation-mode engine into one host context.
 * @param ctx - the plugin's host context.
 * @param logger - plugin logger.
 * @param readConfig - reads the live plugin config (settings can change without a restart).
 */
export function installConversationMode(ctx, logger, readConfig, options = {}) {
    // A newer installation supersedes an older one on the same host: two engines
    // both acting on one failure would double-demote and double-resume.
    let superseded = false;
    /** Disposers for this installation's context subscriptions. */
    const subscriptions = [];
    /** Subscribe and remember the disposer so dispose() can retire it. */
    function subscribe(key, handler) {
        const off = ctx.on(key, handler);
        if (typeof off === 'function')
            subscriptions.push(off);
        return off;
    }
    /** One waiting conversation. */
    const waiting = new Map();
    /** Per-session bookkeeping mirrored into the session log. */
    const sessions = new Map();
    /** Consecutive rate-limit count per session; drives the retry backoff. */
    const rateLimitStreak = new Map();
    /** Last manual wake attempt per session: a sweep must not retry the same ones. */
    const reviveAttempts = new Map();
    /** Conversations one revive call may resume; a resume reads a whole log. */
    const REVIVE_BATCH = 12;
    /** How long an attempted conversation yields to ones never tried. */
    const REVIVE_RETRY_MS = 45_000;
    /** How many of a batch actually started working. */
    function countStarted(results) {
        let started = 0;
        for (const result of results)
            if (result?.started === true)
                started += 1;
        return started;
    }
    /** Reset a session's rate-limit streak (a turn got through). */
    function clearStreak(sessionId) {
        rateLimitStreak.delete(sessionId);
    }
    /**
     * Backoff for one more consecutive rate limit: the configured interval
     * doubled once per prior strike (factor capped at 16), and the resulting wait
     * capped at a minute. A sustained storm therefore slows down instead of
     * hammering at a fixed rate, and a healthy turn clears the streak so the next
     * failure is prompt again.
     * @param sessionId - session that was rate limited.
     * @param baseMs - configured retry interval.
     * @returns milliseconds to wait before the next attempt.
     */
    function nextRateLimitDelay(sessionId, baseMs) {
        const strikes = (rateLimitStreak.get(sessionId) ?? 0) + 1;
        rateLimitStreak.set(sessionId, strikes);
        const factor = Math.min(16, 2 ** Math.max(0, strikes - 1));
        return Math.min(60_000, baseMs * factor);
    }
    /** One-off restore count for the next pass; 0 = use the policy cadence. */
    let manualRunSize = 0;
    /** Override armed by the route (`setManualRun`) and consumed by restoreNow. */
    let manualRunOverride = 0;
    let wakeTimer = null;
    /** Interval the live wake timer was armed with. */
    let wakeInterval = 0;
    /** Bumped per wake tick so a stale tick cannot re-arm a second timer. */
    let wakeGeneration = 0;
    let tickTimer = null;
    const config = () => {
        // Unwrap volatile refs HERE as well as in the host half. Volatile fields
        // resolve to `{ get() }` rather than plain values, and reading one raw
        // makes every string field parse to an empty lane — the policy then looks
        // installed but can never act. Belt and braces: the host unwraps, and so
        // does this, so a host-half refactor cannot silently disable the engine.
        const unwrapRaw = (value) => (value !== null && typeof value === 'object'
            && typeof value.get === 'function' ? value.get() : value);
        const source = readConfig() ?? {};
        const raw = Object.fromEntries(Object.entries(source).map(([k, v]) => [k, unwrapRaw(v)]));
        // Schedules: the all-day lane plus any named profiles layered over it.
        // A profile added later wins (see laneFor), so the page only has to offer
        // "add another schedule" instead of a priority table. The all-day lane
        // MAY be empty: the mode is read off the resolved lane (empty = wait for
        // the plan), never off a separate setting.
        const defaultLane = parseLane(raw.conversationModeLane);
        const profileList = parseProfiles(raw.conversationModeProfiles);
        // Route null: the policy snapshot itself is conversation-agnostic. The
        // per-conversation reads go through currentSchedule(), which resolves
        // against the conversation's live route and its buckets in force.
        const resolved = resolveSchedule(profileList, defaultLane, minuteOfDay(Date.now()), null);
        return {
            enabled: raw.conversationModeEnabled !== false,
            mode: resolved.mode,
            lane: resolved.lane,
            laneDefault: defaultLane,
            profiles: profileList,
            activeProfile: resolved.profile === null ? null : resolved.profile.name,
            // The watched buckets IN FORCE: the active profile declares its own
            // list, an undeclared one inherits the global setting, and the global
            // list empty still means "watch nothing" - a profile cannot invent
            // watch targets the operator configured nowhere.
            buckets: resolved.buckets.length > 0 ? resolved.buckets : parseBuckets(raw.conversationModeBuckets),
            // What each profile declared, so a reader can tell a conditional
            // profile from an unconditional one without re-parsing the JSON.
            profileBuckets: profileList.map(profile => profile.buckets),
            // The GLOBAL watched list, as configured: currentSchedule() falls back
            // to this when the profile in force declares no buckets of its own.
            globalBuckets: parseBuckets(raw.conversationModeBuckets),
            bootFastLane: raw.conversationModeBootFastLane !== false,
            wakeBatch: clampInt(raw.conversationModeWakeBatch, 1, 20, 1),
            wakeIntervalMs: clampInt(raw.conversationModeWakeIntervalMs, 250, 600000, 4000),
            resumeText: typeof raw.conversationModeResumeText === 'string' && raw.conversationModeResumeText.length > 0
                ? raw.conversationModeResumeText
                : '',
            // "Active before the restart" window in minutes: a session whose last
            // event happened within this window before the process started counts
            // as interrupted-by-the-restart and is revived on boot regardless of
            // how its last turn ended. 0 disables boot revival.
            reviveWindowMin: clampInt(raw.conversationModeReviveWindowMin, 0, 10080, 720),
        };
    };
    /**
     * The LAST turn's end reason kind (`completed` / `aborted` / `blocked` /
     * `error` / `max-tokens` / `interrupted` / ...), or null for an open turn
     * or a log with no turns.
     */
    function lastTurnEndKind(events) {
        let open = false;
        let endReason = null;
        for (const event of events) {
            if (event?.type === 'turn/start') {
                open = true;
                endReason = null;
                continue;
            }
            if (event?.type === 'turn/end') {
                open = false;
                endReason = event.data?.reason ?? null;
            }
        }
        if (open || endReason === null)
            return null;
        return endReason.kind ?? null;
    }
    /**
     * Was this session active shortly before the process started? Folds to the
     * last TURN-BOUNDARY event's time (the plugin's own writes carry post-boot
     * stamps and must never redefine the boundary — see the inner comment).
     */
    function activeBeforeRestart(events) {
        const windowMin = config().reviveWindowMin;
        if (windowMin <= 0)
            return false;
        // Fold to the last TURN-BOUNDARY event's time — NEVER the log tail. The
        // plugin's own writes (a retired marker from a restore pass, a demotion
        // record) land after boot with `time: Date.now()`, and a tail-read would
        // let the plugin's own bookkeeping exclude the session from the very
        // revival it exists to run (measured: a retired marker stamped 1ms after
        // boot suppressed a session whose last real turn ended 20min pre-boot).
        let time = null;
        for (const event of events) {
            if (event?.type !== 'turn/start' && event?.type !== 'turn/end')
                continue;
            if (typeof event.time === 'number')
                time = event.time;
        }
        if (time === null)
            return false;
        return time <= bootAt && time >= bootAt - windowMin * 60000;
    }
    /** Parse the lane config (`provider/model[/effort]` per line, or comma list). */
    function parseLane(raw) {
        const source = typeof raw === 'string' ? raw : '';
        const out = [];
        const seen = new Set();
        for (const piece of source.split(/[\n,]+/)) {
            const entry = piece.trim();
            if (entry.length === 0)
                continue;
            const [provider, model, effort] = entry.split('/').map(part => part.trim());
            if (provider === undefined || provider === '' || model === undefined || model === '')
                continue;
            const key = `${provider}/${model}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({ provider, model, ...effort === undefined || effort === '' ? {} : { reasoningEffort: effort } });
        }
        return out;
    }
    /** Parse the watched plan buckets (`provider:window` per line). */
    function parseBuckets(raw) {
        const source = typeof raw === 'string' ? raw : '';
        const out = [];
        for (const piece of source.split(/[\n,]+/)) {
            const entry = piece.trim();
            if (entry.length === 0)
                continue;
            if (out.includes(entry))
                continue;
            out.push(entry);
        }
        return out;
    }
    /**
     * Parse peak windows (`HH:MM-HH:MM` per line, or comma list).
     *
     * A window may wrap past midnight (`22:00-06:00`); that is the common shape
     * for an off-peak lane, so wrapping is the rule rather than an error, and a
     * span is capped at one day. `24:00` is accepted as the END of a window (it
     * normalizes to 1440, so `23:59` inside a `00:00-24:00` window still
     * matches); a collapsed window (`from === to`) is KEPT as the all-day shape
     * the matching rule reads, not dropped. A malformed line (`25:00`,
     * `10:60`, prose) is skipped instead of failing the whole policy: a typo in
     * one line must not silently disable the schedule.
     */
    function parsePeakWindows(raw) {
        const source = typeof raw === 'string' ? raw : '';
        const out = [];
        for (const piece of source.split(/[\n,]+/)) {
            const text = piece.trim();
            if (text.length === 0)
                continue;
            const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(text);
            if (match === null)
                continue;
            const hourOf = (text) => Number.parseInt(text, 10);
            const minuteOf = (text) => Number.parseInt(text, 10);
            // Hours 0-23 and minutes 0-59 only. A minute of 60 used to roll over
            // silently (10:60 read as 11:00), which is never what the user meant.
            // The START keeps the strict range; the END may be exactly 24:00 (the
            // last minute of the day), which the range check below turns into 1440.
            const wellFormed = (h, m) => hourOf(h) <= 23 && minuteOf(m) <= 59;
            const endOfDay = hourOf(match[3]) === 24 && minuteOf(match[4]) === 0;
            if (!wellFormed(match[1], match[2]) || (!endOfDay && !wellFormed(match[3], match[4])))
                continue;
            const from = hourOf(match[1]) * 60 + minuteOf(match[2]);
            // `24:00` as the end means the last minute of the day (1440) — the one
            // spelling of "end of day" a wall clock cannot type as 23:60. Every
            // other field keeps its 0-23 / 0-59 range, so 25:00 or 10:60 stays a
            // bad line.
            const to = endOfDay ? 1440 : hourOf(match[3]) * 60 + minuteOf(match[4]);
            if (!Number.isFinite(from) || !Number.isFinite(to))
                continue;
            if (from < 0 || from > 1439 || to < 0 || to > 1440)
                continue;
            out.push({ from, to, text });
        }
        return out;
    }
    /**
     * Whether `minuteOfDay` falls inside any peak window.
     *
     * A window whose start equals its end (`09:00-09:00`) covers the WHOLE day.
     * There is no other way to spell "all day" — the day's own edges need
     * `24:00` for the second one — and a window the user narrowed to a single
     * time is more plausibly meant as "all of it" than as a schedule that
     * silently never applies (the old reading made the profile unkillable except
     * by deleting it, with no error and no sign anything was wrong).
     */
    function insidePeak(windows, minuteOfDay) {
        for (const window of windows) {
            if (window.from === window.to)
                return true; // all day
            if (window.from < window.to) {
                if (minuteOfDay >= window.from && minuteOfDay < window.to)
                    return true;
            }
            else if (minuteOfDay >= window.from || minuteOfDay < window.to) {
                // wraps past midnight
                return true;
            }
        }
        return false;
    }
    /**
     * Parse the extra profiles: named schedules layered over the default lane.
     *
     * Stored as one JSON string so the settings schema stays flat. Each profile
     * is `{ name, windows: ['HH:MM-HH:MM', ...], lane: 'provider/model per line',
     * modelClasses: ['glm', ...], buckets: ['provider:window', ...] }`.
     * ORDER IS PRIORITY, last first: the user only has to ADD a profile to make it
     * win, which is why the common case is one extra peak profile on top of the
     * all-day default rather than a full table of rules.
     *
     * Two optional conditions sit beside the windows:
     *
     *   - `modelClasses` — the profile only applies while the conversation's
     *     current model matches one of them (`routeMatchesClass` below). Empty
     *     or missing means "every model" (the behavior every existing profile
     *     keeps).
     *   - `buckets` — the plan windows (`provider:window`) watched while the
     *     profile is in force. Empty or missing inherits the global
     *     `conversationModeBuckets`; the GLOBAL list being empty still means
     *     "watch nothing" (a profile cannot conjure watch targets the operator
     *     did not configure anywhere).
     *
     * A malformed profile is dropped instead of failing the list: one bad edit
     * must not take the other schedules down with it.
     */
    function parseProfiles(raw) {
        if (typeof raw !== 'string' || raw.trim().length === 0)
            return [];
        var list = [];
        try {
            list = JSON.parse(raw);
        }
        catch (error) {
            return [];
        }
        if (!Array.isArray(list))
            return [];
        const out = [];
        for (const item of list) {
            if (item === null || typeof item !== 'object')
                continue;
            const name = typeof item.name === 'string' && item.name.trim().length > 0
                ? item.name.trim()
                : 'schedule';
            const windows = parsePeakWindows(Array.isArray(item.windows) ? item.windows.join(',') : '');
            if (windows.length === 0)
                continue;
            const lane = parseLane(typeof item.lane === 'string' ? item.lane : '');
            // The lane MAY be empty: an empty profile lane is the wait policy for
            // exactly this profile's windows (the mode is derived, not configured).
            // Tolerant parsing on both conditions: a malformed entry (`42`, objects,
            // empty names) drops itself rather than the whole profile — the windows'
            // own rule, applied to the new fields.
            const classesRaw = Array.isArray(item.modelClasses) ? item.modelClasses : (typeof item.modelClasses === 'string' ? item.modelClasses.split(/[\n,]+/) : []);
            const modelClasses = [];
            for (const entry of classesRaw) {
                if (typeof entry !== 'string')
                    continue;
                const text = entry.trim();
                if (text.length === 0)
                    continue;
                if (modelClasses.some((seen) => seen.toLowerCase() === text.toLowerCase()))
                    continue;
                modelClasses.push(text);
            }
            const bucketsRaw = Array.isArray(item.buckets) ? item.buckets : (typeof item.buckets === 'string' ? item.buckets.split(/[\n,]+/) : []);
            // The same parser the global setting uses, so the two share one shape.
            const buckets = parseBuckets(bucketsRaw.filter((entry) => typeof entry === 'string').join(','));
            out.push({ name, windows, lane, modelClasses, buckets });
        }
        return out;
    }
    /**
     * The lane to use at `minuteOfDay`: the LAST profile whose window matches
     * (and, when the conversation's route is known, whose model classes admit
     * it), otherwise the all-day default.
     *
     * Reverse order is the whole priority model: a profile added later wins, so
     * the page can offer "add one more schedule" without a drag-to-rank table.
     */
    function resolveSchedule(profiles, fallbackLane, minuteOfDay, route) {
        for (let index = profiles.length - 1; index >= 0; index -= 1) {
            const profile = profiles[index];
            if (!insidePeak(profile.windows, minuteOfDay))
                continue;
            if (!profileAppliesToRoute(profile, route))
                continue;
            // A schedule's route list is the HEAD of the chain, not the whole of it:
            // the all-day lane is the fallback the operator already configured, so a
            // shorter schedule must still fall through to whatever it does not
            // mention. Without this a three-member all-day lane silently became two
            // during the peak, and the demote walked off the end into a park while
            // backups were still available — the opposite of what the fallback lane
            // is for. Members the schedule names keep the schedule's order first.
            const seen = new Set(profile.lane.map(routeKey));
            // An EXPLICITLY EMPTY schedule lane is the wait policy for exactly this
            // profile's windows — it must not inherit the all-day tail, or an empty
            // lane could never mean wait. Tail inheritance stays for a lane that
            // names SOME routes and not others (the reviewed shape).
            const tail = profile.lane.length === 0
                ? []
                : fallbackLane.filter((route) => !seen.has(routeKey(route)));
            const lane = [...profile.lane, ...tail];
            return { lane, profile, buckets: profile.buckets, mode: lane.length >= 1 ? 'fallback' : 'pause' };
        }
        return { lane: fallbackLane, profile: null, buckets: [], mode: fallbackLane.length >= 1 ? 'fallback' : 'pause' };
    }
    /**
     * Whether one profile's `modelClasses` admit the conversation's route.
     * An empty list admits everything (the behavior every existing profile
     * keeps); an unknown route is INVISIBLE to the conditions — a probe such as
     * `laneAt(minute)` has no route to match, so it sees the profile the way
     * the all-model default does, and the failure paths answer from the same
     * schedule they would have used without any class configured.
     *
     * A class matches when (case-insensitive):
     *   - the route's provider equals the class (`zai` matches provider `zai`),
     *   - the model name starts with it (`glm` matches `glm-5` and
     *     `glm-5.3-flash`), or
     *   - `provider/model` starts with it (`celestia/deepseek` matches the
     *     provider-prefixed spelling of the same route).
     */
    function profileAppliesToRoute(profile, route) {
        const classes = profile?.modelClasses;
        if (!Array.isArray(classes) || classes.length === 0)
            return true;
        if (route === undefined || route === null)
            return true;
        const provider = typeof route.provider === 'string' ? route.provider.toLowerCase() : '';
        const model = typeof route.model === 'string' ? route.model.toLowerCase() : '';
        if (provider === '' && model === '')
            return true;
        const pair = provider + '/' + model;
        return classes.some((raw) => {
            const cls = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
            if (cls.length === 0)
                return false;
            return provider === cls || model.startsWith(cls) || pair.startsWith(cls);
        });
    }
    /**
     * The lane at `minuteOfDay` (existing callers and the laneAt probe).
     * `resolveSchedule` carries the whole answer; this keeps the lane half
     * under the name every caller already reads.
     */
    function laneFor(profiles, fallbackLane, minuteOfDay) {
        // Route null: the probe asks what the schedule would do, unconditioned.
        return resolveSchedule(profiles, fallbackLane, minuteOfDay, null).lane;
    }
    /** Identity of a route, for de-duplicating a schedule against the all-day lane. */
    function routeKey(route) {
        // provider/model ONLY: `demote()` locates the current route with the same
        // two fields (`laneIndexOf`), so an effort variant of the same route must
        // be treated as the same member — otherwise the inherited chain can carry
        // p/m and p/m/max, and demote bounces between them instead of advancing
        // toward the tail (a reviewer probe: selection stuck, never parked).
        return `${route?.provider ?? ''}/${route?.model ?? ''}`;
    }
    /** Local minute of day (0..1439); the schedule is read in the Host's own zone. */
    function minuteOfDay(now) {
        const at = now instanceof Date ? now : new Date(now);
        return at.getHours() * 60 + at.getMinutes();
    }
    /** Clamp an integer config value into range with a fallback. */
    /**
     * The schedule ONE conversation is governed by.
     *
     * The snapshot in `config()` is conversation-agnostic: it resolves the
     * schedule the same way for every reader, so a conditional profile
     * (`modelClasses`) can say nothing about a conversation it never met. The
     * failure and wake paths read the policy per conversation through this
     * helper: the resolution is judged against the conversation's CURRENT
     * route (a profile whose classes exclude it is skipped, and the next
     * match or the all-day default governs), and the watched buckets ride the
     * answer - the resolved profile's own list when it declares one,
     * otherwise the global setting. Both shapes of "empty" mean "watch
     * nothing": a profile cannot invent watch targets the operator configured
     * nowhere.
     * @param route - the conversation's current route, or null when unknown.
     * @returns `{ lane, mode, profile, buckets }` in force for that conversation.
     */
    function currentSchedule(route) {
        const base = config();
        const resolved = resolveSchedule(base.profiles, base.laneDefault, minuteOfDay(Date.now()), route);
        return {
            lane: resolved.lane,
            mode: resolved.mode,
            profile: resolved.profile,
            buckets: resolved.buckets.length > 0 ? resolved.buckets : base.globalBuckets,
        };
    }
    /**
     * The buckets in force for ONE conversation (its profile's own list, or
     * the global one), read without resolving the lane again. The plan reads
     * that need no lane - health checks, resets, wake rechecks - go through
     * this; a conversation whose current profile declares `buckets` is judged
     * against that list, every other one against `conversationModeBuckets`.
     * Route null: every conversation's answer when no profile carries a
     * buckets list; with one, an unknown route reads the all-model default
     * schedule, so its profile (if any) still names the buckets in force.
     */
    function currentScheduleFor(route) {
        const base = config();
        const resolved = resolveSchedule(base.profiles, base.laneDefault, minuteOfDay(Date.now()), route);
        return { profile: resolved.profile, buckets: resolved.buckets.length > 0 ? resolved.buckets : base.globalBuckets };
    }
    function clampInt(value, min, max, fallback) {
        const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
        if (!Number.isFinite(parsed))
            return fallback;
        return Math.min(max, Math.max(min, Math.trunc(parsed)));
    }
    /**
     * The current route of one conversation, or null when unknown. The
     * route-conditional profile matching reads nothing else: an agent the host
     * has not materialized has no route, and the conditions treat that as
     * "not comparable" (the profile's all-model default applies).
     */
    function agentRoute(sessionId) {
        if (sessionId === undefined || sessionId === null)
            return null;
        const agent = ctx.get('agents')?.get?.(sessionId);
        const route = agent?.model?.current?.();
        return route === undefined || route === null ? null : route;
    }
    /** The live cost-meter snapshot, or undefined when the plugin is absent. */
    async function planState() {
        const meter = ctx.get('costMeter');
        if (meter === undefined || meter === null)
            return undefined;
        try {
            if (typeof meter.getLocalState === 'function')
                return await meter.getLocalState();
        }
        catch (error) {
            logger.warn(`conversation mode: cost meter read failed: ${String(error)}`);
        }
        return undefined;
    }
    /**
     * When does the watched plan come back?
     * @returns the earliest reset among watched plans, or undefined when none is known.
     */
    async function nextResetAt(buckets) {
        const state = await planState();
        if (state === undefined)
            return undefined;
        let earliest = Number.POSITIVE_INFINITY;
        let sawAny = false;
        for (const bucket of buckets) {
            const window = readPlanWindow(state, bucket);
            if (window === undefined)
                continue;
            sawAny = true;
            if (!windowDrained(window))
                continue;
            if (window.resetsAt !== undefined)
                earliest = Math.min(earliest, window.resetsAt);
        }
        if (!sawAny)
            return undefined;
        return Number.isFinite(earliest) ? earliest : undefined;
    }
    /** Record / read the durable per-session state we mirror into the log. */
    function stateOf(sessionId) {
        let entry = sessions.get(sessionId);
        if (entry === undefined) {
            // fallbackRoute: the row's per-session override for WHERE the next
            // demotion lands (null = walk the configured lane as before). It is
            // preference state, not episode state — restore must not clear it.
            entry = { originalRoute: null, demoted: false, demotedSince: null, pausedReason: null, episodeBuckets: null, fallbackRoute: null };
            sessions.set(sessionId, entry);
        }
        return entry;
    }
    /**
     * Read the model the user originally picked for a session.
     *
     * The agent's recorded selection is authoritative; when a session has been
     * demoted we still keep the pre-demotion route in `sessions`, so a restart
     * that loses the in-memory copy falls back to the last recorded selection
     * rather than to a pay-per-token default.
     * @param sessionId - session to inspect.
     * @returns its original route, or undefined when unknown.
     */
    /**
     * The durable demotion record for a session, or null.
     * @param sessionId - session to read.
     * @returns the recorded original route, if one exists.
     */
    function recordedOriginal(sessionId) {
        const agent = ctx.get('agents')?.get?.(sessionId);
        const sessionLog = agent?.session;
        if (sessionLog === undefined || sessionLog === null)
            return null;
        return openDemotionOfEvents(eventsOf(sessionLog));
    }
    /**
     * The open demotion episode over a plain event array — the same fold for the
     * live path and the persisted-snapshot path (a restart recovery scan reads
     * snapshots; both must agree on what an OPEN episode is or a restart would
     * forget or invent one).
     * @param events - ordered session events.
     * @returns the recorded original route, or null when the episode is closed.
     */
    function openDemotionOfEvents(events) {
        let found = null;
        for (const event of events) {
            if (event?.type === DEMOTED_RECORD && event.data?.provider && event.data?.model) {
                found = { ...event.data };
            }
            else if (event?.type === RETIRED_RECORD) {
                // The episode that produced the record is over.
                found = null;
            }
        }
        return found;
    }
    /**
     * The stored fallback TARGET over a plain event array — the cold-start twin
     * of what the row writes through manualEpisode. The LAST record wins, and
     * a record with a null route (or otherwise unusable) IS the durable clear,
     * so the fold answers null from there on — the engine writes exactly two
     * shapes: a full route record and a clear record with a null route.
     * @param events - ordered session events.
     * @returns the recorded target route, or null when none is stored.
     */
    function openFallbackOfEvents(events) {
        let found = null;
        for (const event of events) {
            if (event?.type === FALLBACK_RECORD) {
                // `route: null` (or a record without a usable route) is the durable
                // CLEAR: back to the configured lane. It must be an event of its own,
                // not an absence, or a clear would be overwritten by the record it
                // retires on the next cold read.
                const data = event.data;
                if (data === null || data === undefined || data.route === null
                    || !(typeof data.provider === 'string' && data.provider.length > 0
                        && typeof data.model === 'string' && data.model.length > 0)) {
                    found = null;
                }
                else {
                    found = { ...data };
                }
            }
        }
        return found;
    }
    /**
     * The durable fallback target for a session, or null.
     * @param sessionId - session to read.
     * @returns the recorded target route, if one exists.
     */
    function recordedFallback(sessionId) {
        const agent = ctx.get('agents')?.get?.(sessionId);
        const sessionLog = agent?.session;
        if (sessionLog === undefined || sessionLog === null)
            return null;
        return openFallbackOfEvents(eventsOf(sessionLog));
    }
    /**
     * Re-record the demotion episode with a NEW original route, so the restart
     * adoption reads the route the user just picked instead of the stale one.
     *
     * The cold-start fold (openDemotionOfEvents) keeps the LAST demoted record
     * before any retired marker, so appending a second demoted record carries
     * the newer original forward without touching the closed-episode semantics
     * at all: a retired record still closes, a demoted record still opens. This
     * is the whole persistence for "the user changed the original model from the
     * menu row" — no new record type, nothing for the persistence gate to refuse,
     * and the retirement paths (restore / user-moved / policy off) need no edit.
     * @param sessionId - session whose episode is being re-recorded.
     * @param original - the new original route.
     * @returns whether the record was written.
     */
    function redemoteRecord(sessionId, original) {
        try {
            const session = ctx.get('agents')?.get?.(sessionId)?.session;
            return writePluginRecord(session, DEMOTED_RECORD, {
                provider: original.provider,
                model: original.model,
                ...original.reasoningEffort === undefined ? {} : { reasoningEffort: original.reasoningEffort },
                demotedTo: stateOf(sessionId).demotedTo ?? undefined,
                // This record is ONLY written for the user's explicit original
                // declarations (the row's re-point, and a switch that names an
                // original). The flag rides the fold into a cold adoption, so the
                // restore honors a re-pointed original even when the conversation
                // has since been parked on its fallback arrangement.
                repointed: true,
            }, options.appendPluginRecord);
        }
        catch (error) {
            logger.warn(`conversation mode: could not re-record the demotion: ${String(error)}`);
            return false;
        }
    }
    /**
     * Close the current demotion episode durably, so a cold start does not replay
     * a route the conversation has already left.
     * @param sessionId - session whose episode ended.
     */
    function retireRecord(sessionId) {
        try {
            const session = ctx.get('agents')?.get?.(sessionId)?.session;
            writePluginRecord(session, RETIRED_RECORD, { at: Date.now() }, options.appendPluginRecord);
        }
        catch (error) {
            logger.warn(`conversation mode: could not retire the demotion record: ${String(error)}`);
        }
    }
    /**
     * Write the fallback TARGET record durably (the row's per-session override).
     * Same posture as `redemoteRecord`: the boolean is the contract, a host
     * without the writer answers false instead of throwing.
     * @param sessionId - session whose target is being recorded.
     * @param target - the route the next demotion should land on.
     * @returns whether the record was written.
     */
    function writeFallbackRecord(sessionId, target) {
        try {
            const session = ctx.get('agents')?.get?.(sessionId)?.session;
            return writePluginRecord(session, FALLBACK_RECORD, {
                provider: target.provider,
                model: target.model,
                ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
            }, options.appendPluginRecord);
        }
        catch (error) {
            logger.warn(`conversation mode: could not record the fallback target: ${String(error)}`);
            return false;
        }
    }
    /**
     * Write the durable CLEAR for a session's fallback target: one record
     * carrying `route: null` (the shape openFallbackOfEvents reads as a clear).
     * Without it the next cold read re-adopts the last target record and the
     * override comes back from the dead after a restart. The boolean is the
     * contract, exactly like writeFallbackRecord.
     * @param sessionId - session whose target is being cleared.
     * @returns whether the record was written.
     */
    function clearFallbackRecord(sessionId) {
        try {
            const session = ctx.get('agents')?.get?.(sessionId)?.session;
            return writePluginRecord(session, FALLBACK_RECORD, { route: null }, options.appendPluginRecord);
        }
        catch (error) {
            logger.warn(`conversation mode: could not record the fallback clear: ${String(error)}`);
            return false;
        }
    }
    /** Whether a route is a member of the configured lane. */
    function laneIndexOf(lane, route) {
        if (route === undefined || route === null)
            return -1;
        return lane.findIndex(candidate => candidate.provider === route.provider && candidate.model === route.model);
    }
    /**
     * Whether a route a demoted conversation sits on is its OWN fallback
     * arrangement rather than an unrelated choice: the row's per-session
     * target, or a member of the lane resolved for the route it sits on.
     * The restore sweep reads this to tell "the user set the fallback up by
     * hand" (the arrangement stands, the restore still applies) from "the
     * user moved the conversation somewhere else entirely" (their choice
     * wins, the episode closes). At the host level both are the same
     * `model.select`, but only one of them means the episode should stop.
     * @param route - the route the conversation currently sits on.
     * @param entry - the episode state to judge against.
     * @returns whether the route is part of the episode's fallback arrangement.
     */
    function sitsOnFallbackArrangement(route, entry) {
        if (route === undefined || route === null)
            return false;
        const target = entry.fallbackRoute;
        if (target !== null && target !== undefined
            && target.provider === route.provider && target.model === route.model)
            return true;
        // Either resolution counts: the episode's own lane is not stored, and a
        // `modelClasses` profile can hide a member from the route-conditioned
        // resolution while the unconditioned one still names it. Generosity here
        // only risks an extra restore the off-switch already governs; stinginess
        // re-creates the un-restored episode this file exists to prevent.
        return laneIndexOf(currentSchedule(route).lane, route) >= 0
            || laneIndexOf(currentSchedule(null).lane, route) >= 0;
    }
    /** Send one user message into a session through its agent. */
    const NUDGE_SOURCE = 'conversation-mode';
    /** `running` while the driver owns the session; `idle` when it can accept work. */
    function agentRunning(agent) {
        try {
            const status = typeof agent?.status === 'function' ? agent.status() : agent?.status;
            return status === 'running';
        }
        catch {
            return false;
        }
    }
    /**
     * Our own nudges still sitting in the agent's inbox.
     *
     * `followup` QUEUES: a busy conversation accepts one and fires it later as a
     * stray turn. Two wake passes produced "Continuing." and "Continuing on a
     * backup model." stacked in a conversation that was already working.
     *
     * @returns the pending entries this plugin queued, so a caller can skip or
     *   clear them; `known` is false when the agent exposes no inbox.
     */
    function ourPendingNudges(agent) {
        let inbox = null;
        try {
            inbox = typeof agent?.inbox === 'function' ? agent.inbox() : agent?.inbox;
        }
        catch {
            inbox = null;
        }
        if (inbox === null || inbox === undefined)
            return { known: false, messages: [] };
        const collect = (list) => (Array.isArray(list) ? list : []);
        const all = [...collect(inbox.nextTurn), ...collect(inbox.nextStep)];
        return {
            known: true,
            messages: all.filter((message) => message?.source?.kind === NUDGE_SOURCE),
            // ANOTHER plugin's queued user message (auto-continue sends its own
            // "continue" 3 s after an interrupted turn) is not ours to clear, but it
            // is ours to respect: stacking a second nudge behind it produced two
            // turns for one recovery. `foreign` lets the caller decline instead.
            foreign: all.some((message) => message?.role === 'user' && message?.source?.kind !== NUDGE_SOURCE),
        };
    }
    /**
     * Drop nudges this plugin queued earlier. They are stale the moment the
     * conversation is already working, and left in place each one fires as an
     * extra turn the user never asked for.
     *
     * @returns how many were removed.
     */
    function clearStaleNudges(agent) {
        const pending = ourPendingNudges(agent);
        if (!pending.known || pending.messages.length === 0)
            return 0;
        let removed = 0;
        try {
            const inbox = typeof agent?.inbox === 'function' ? agent.inbox() : agent?.inbox;
            if (inbox !== null && inbox !== undefined && typeof inbox.remove === 'function') {
                for (const message of pending.messages) {
                    try {
                        if (message?.id !== undefined && inbox.remove(message.id))
                            removed += 1;
                    }
                    catch { /* one failed removal must not stop the rest */ }
                }
            }
        }
        catch { /* no inbox face: nothing to clear */ }
        return removed;
    }
    /**
     * Nudge a conversation to continue, or decline.
     *
     * Only ever sent to a conversation that can act on it right now: a running
     * one does not need another "continue", and queueing one is how they stack.
     * A conversation nobody ever started is declined too (unless the caller says
     * the send is the operator's own explicit act): the restore carry-on, the
     * wake passes and the schedule shifts are policy decisions, and starting a
     * brand-new conversation with a "Continuing." the operator never typed was
     * the new-chat bug — the fallback row toggled on and off on a blank
     * composer conversation demoted and restored it, and the restore nudge then
     * RAN it: an untitled conversation with no first message of the operator's
     * (2026-12-28 user report). The two explicit sends are the play key
     * (manualContinue) and the operator-authored brief (injectBrief): both are
     * the operator's own words, deliberately sent.
     */
    function sendInto(sessionId, text, allowUnstarted = false) {
        // A retired engine must never nudge: this is the single choke point every
        // wake/release/restore path goes through, so one check covers them all
        // (a reviewer probe: a dispose landing mid-await still produced a live
        // "Continuing." on an active conversation).
        if (superseded)
            return false;
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        if (agentRunning(agent)) {
            // Already working: drop whatever we queued earlier instead of adding.
            const dropped = clearStaleNudges(agent);
            logger.info(`conversation mode: ${sessionId} is already running${dropped > 0 ? `; dropped ${dropped} stale nudge(s)` : ''}`);
            return false;
        }
        if (!allowUnstarted && !sessionHasTurn(agent?.session)) {
            // The EMPTY SHELLS rule at the choke point: a conversation with no turn
            // boundary has nothing to resume, and nudging one only mints an untitled
            // conversation whose sole content is this continue. The model switch and
            // the episode bookkeeping stay — only the message is refused.
            logger.info(`conversation mode: ${sessionId} has never run a turn; not starting a conversation nobody began`);
            return false;
        }
        const pending = ourPendingNudges(agent);
        if (pending.foreign === true) {
            // Someone else already queued a continue for this conversation.
            logger.info(`conversation mode: ${sessionId} already has a queued message from another plugin`);
            return false;
        }
        if (pending.known && pending.messages.length > 0) {
            // Idle with one of ours waiting: it will fire as the next turn, so a
            // second copy would only produce a duplicate turn.
            logger.info(`conversation mode: ${sessionId} already has a pending nudge`);
            return false;
        }
        try {
            agent.followup(userMessage(text, NUDGE_SOURCE));
            return true;
        }
        catch (error) {
            logger.warn(`conversation mode: could not reach ${sessionId}: ${String(error)}`);
            return false;
        }
    }
    /** What one queued continue says, in the operator's locale (dsh-client-auto-continue's own wording). */
    const CONTINUE_TEXT_ZH = '继续';
    const CONTINUE_TEXT_EN = 'Continue';
    /**
     * The play button's whole surface: queue ONE「请继续」into a conversation.
     *
     * A thin shell over `sendInto` — every guard already lives there, and a
     * second send path would be a second opinion about what counts as "can act
     * right now". The message carries this plugin's own source tag, the same
     * `followup` user message the wake paths send, so it lands in the
     * conversation exactly like this plugin's other continues (the Host draws a
     * queued user row; no new message type is invented here).
     *
     * @param sessionId - conversation to continue.
     * @returns `{ ok }`; `false` covers every decline sendInto answers with
     *   (superseded engine, no agent, running, foreign or own queued message).
     */
    async function manualContinue(sessionId) {
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return { ok: false, reason: 'no-session' };
        const locale = (() => {
            try {
                return ctx.get('settings')?.describe?.()?.find?.((row) => row?.ns === 'base')?.user?.locale;
            }
            catch {
                return undefined;
            }
        })();
        const text = locale === 'en' || locale === 'en-US' ? CONTINUE_TEXT_EN : CONTINUE_TEXT_ZH;
        // The play key is the OPERATOR's own send: an explicit click on "send one
        // continue" is the operator starting the conversation themselves, so the
        // never-started guard does not apply to it. Every policy-driven path keeps
        // the guard.
        const sent = sendInto(sessionId, text, true);
        return sent ? { ok: true } : { ok: false, reason: 'not-queueable' };
    }
    /**
     * The Host's durable archive set, or undefined when the registry is absent.
     *
     * An archived session is hidden from every grouping surface — and, the part
     * that matters here, the Host's own `agent/pre-step` gate REFUSES its turns:
     * `underArchivedSession` answers `{kind:'reject'}`, so the turn a nudge opens
     * closes `blocked` in the same millisecond. The message is consumed, nothing
     * runs, and the conversation goes straight back to idle. That is a wake which
     * reports success and does nothing — measured on the real host: eleven
     * "revived" conversations, eleven one-millisecond `blocked` turns.
     */
    function archivedSet() {
        try {
            const list = ctx.get('workspaceRegistry')?.archivedSessionIds;
            return Array.isArray(list) ? new Set(list) : undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * Drop one session from the archive set so the Host will run it again.
     *
     * Only the manual wake paths call this: archiving is what STOPPED the work
     * (the Host writes the archive set first, so every wake it induces is already
     * blocked), and undoing that is the operator's decision, not a policy one.
     *
     * @returns whether the Host accepted the unarchive.
     */
    async function unarchiveSession(sessionId) {
        const registry = ctx.get('workspaceRegistry');
        if (registry === undefined || registry === null || typeof registry.unarchiveSession !== 'function')
            return false;
        try {
            await registry.unarchiveSession(sessionId);
            return true;
        }
        catch (error) {
            logger.warn(`conversation mode: could not unarchive ${sessionId}: ${String(error)}`);
            return false;
        }
    }
    /**
     * One bounded read of a persisted log.
     *
     * `sessionQuery.readSession` REPLAYS a whole log through the host's
     * projections: on the live host a 10 MB / 6,600-event conversation took
     * longer than eight seconds, and the recovery walk's unbounded read froze
     * the entire restart sweep on exactly such a log (measured: `scanned` stuck
     * at 8 for minutes while the file itself decompressed in 200 ms). Nothing
     * that reads a log may await it without a bound.
     *
     * @returns `{ snapshot }` on success, `{ error }` with the real message on
     *   failure — a caller must be able to report WHY a log was unreadable.
     */
    async function readLogBounded(query, sessionId, budgetMs) {
        let timer = null;
        let timedOut = false;
        const timeout = new Error(`read exceeded ${budgetMs}ms`);
        try {
            const snapshot = await Promise.race([
                query.readSession(sessionId),
                new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(timeout); }, budgetMs); }),
            ]);
            return { snapshot, timedOut: false };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { error: message.slice(0, 160), timedOut };
        }
        finally {
            // `?.` twice: a synchronously throwing face never armed the timer, and
            // the smoke harness's fake clock returns bare ids without unref.
            timer?.unref?.();
            clearTimeout(timer);
        }
    }
    /**
     * How many event-loop turns a wake watches its own nudge before calling it
     * "queued". A refused turn ends inside one or two turns of the loop (the
     * gate answers synchronously), so this is a bound, not a delay.
     */
    const WAKE_OBSERVE_SPINS = 240;
    /**
     * The `turn/end` events a session logged after a position, oldest first.
     *
     * The live Session's own log is the only cheap way to catch a refused turn:
     * a `blocked` end lands in the same millisecond as its `turn/start`, so the
     * agent's status is back to `idle` before any caller could look, and
     * "refused" and "still queued" look identical from the outside.
     */
    function turnEndsSince(agent, from) {
        const log = agent?.session?.log;
        if (!Array.isArray(log))
            return [];
        return log.slice(Math.max(0, from)).filter(event => event?.type === 'turn/end');
    }
    /**
     * Watch the turn a wake just opened.
     * @returns `running`, the turn-end kind the Host wrote, or undefined when
     *   the nudge is still queued behind other work.
     */
    /** Turn-end kinds that mean the wake produced nothing but a failure. */
    const WAKE_FAILED_KINDS = new Set(['blocked', 'error', 'aborted']);
    async function watchWake(agent, from) {
        // Phase is a LIE until the log confirms it: `followup` flips the driver to
        // `running` synchronously, but the turn boundary the pre-step gate writes
        // (`turn/start`, then — for a refused turn — `turn/end{blocked}`) lands a
        // microtask later. Measured on host-shaped fakes: a phase-first check
        // answers "started" for every wake the Host is about to refuse.
        for (let spin = 0; spin < WAKE_OBSERVE_SPINS; spin += 1) {
            const log = Array.isArray(agent?.session?.log) ? agent.session.log : [];
            const fresh = log.slice(Math.max(0, from));
            if (fresh.some(event => event?.type === 'turn/end')) {
                // Hand the END KIND up: the caller decides which kinds count as
                // work (a pre-step that dies `error`/`aborted` inside the window
                // ran nothing the operator cares about).
                return fresh.find(event => event?.type === 'turn/end')?.data?.reason?.kind ?? 'ended';
            }
            if (fresh.some(event => event?.type === 'turn/start'))
                return 'running';
            await new Promise(resolve => setImmediate(resolve));
        }
        // The boundary never landed: still running means the driver owns the
        // session (its turn is between boundaries); idle means the nudge is
        // parked behind other work and will fire when that clears.
        return agentRunning(agent) ? 'running' : undefined;
    }
    /**
     * Wake one conversation and report what the Host actually did with it.
     *
     * `ok` means the Host accepted the wake AND the conversation is working.
     * `started:false` is how this reports "accepted, but nothing is running" — a
     * queued nudge or a turn the Host refused. Callers must treat that as NOT
     * revived: reporting `nudged:true` for it is the lie that made four wake
     * rounds look successful while every conversation stayed idle.
     *
     * @param sessionId - conversation to wake.
     * @param text - the nudge message.
     * @param flags - `unarchive` allows lifting the Host's archive gate.
     */
    async function wakeConversation(sessionId, text, flags) {
        const controller = ctx.get('sessionController');
        if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function') {
            return { id: sessionId, ok: false, started: false, reason: 'no sessionController face' };
        }
        const archived = archivedSet();
        const wasArchived = archived !== undefined && archived.has(sessionId);
        if (wasArchived && flags?.unarchive !== true) {
            return { id: sessionId, ok: false, started: false, archived: true, reason: 'archived' };
        }
        if (wasArchived && !(await unarchiveSession(sessionId))) {
            return { id: sessionId, ok: false, started: false, archived: true, reason: 'unarchive-failed' };
        }
        if (superseded)
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'superseded' };
        const resumedWake = await withBudget('resume', SWEEP_RESUME_MS, () => controller.resolveAgent(sessionId));
        if (resumedWake.error !== undefined) {
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: resumedWake.error };
        }
        if (superseded)
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'superseded' };
        const found = resumedWake.value;
        if (found === undefined || found === null || ('error' in found)) {
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'resolve-refused' };
        }
        // The registry is the authority on the agent a wake drives: resolveAgent
        // also returns an agent it just registered, and nudging a copy the Host
        // never bound would drive nothing.
        const agent = ctx.get('agents')?.get?.(sessionId) ?? found.agent;
        if (agent === undefined || agent === null) {
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'not-attached' };
        }
        if (agentRunning(agent)) {
            armGoalAfterRestart(sessionId);
            return { id: sessionId, ok: true, started: true, archived: wasArchived, reason: 'already-running' };
        }
        const from = Array.isArray(agent?.session?.log) ? agent.session.log.length : 0;
        if (!sendInto(sessionId, text)) {
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'nudge-declined' };
        }
        const outcome = await watchWake(agent, from);
        if (superseded)
            return { id: sessionId, ok: false, started: false, archived: wasArchived, reason: 'superseded' };
        if (outcome === 'running' || (typeof outcome === 'string' && !WAKE_FAILED_KINDS.has(outcome))) {
            // A turn that opened and closed inside the watch window genuinely did
            // work — unless it died to a named failure (pre-step `error`, an
            // immediate `aborted`): the conversation is NOT working.
            armGoalAfterRestart(sessionId);
            return { id: sessionId, ok: true, started: true, archived: wasArchived };
        }
        if (outcome === undefined) {
            // No turn boundary yet: the nudge is parked behind other work and will
            // fire when that clears. Accepted, but NOT working — `ok` still means
            // "nothing refused it", so only `started` claims a revival.
            return { id: sessionId, ok: true, started: false, archived: wasArchived, reason: 'queued' };
        }
        return {
            id: sessionId,
            ok: false,
            started: false,
            archived: wasArchived,
            reason: outcome === 'blocked' ? 'host-refused' : outcome,
        };
    }
    /**
     * Re-arm the goal a restart left disarmed.
     *
     * `armedMemory` is process-local, so after a restart this engine cannot tell
     * "was armed before the crash" from "the operator stopped the loop". A manual
     * revive IS the operator asking for exactly that, so an active-but-disarmed
     * goal is resumed here; a paused or complete goal is left alone, and a goal
     * already armed needs nothing.
     */
    function armGoalAfterRestart(sessionId) {
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        const goals = goalService();
        if (goals === null || typeof goals.resume !== 'function' || typeof goals.get !== 'function')
            return false;
        let now;
        try {
            now = goals.get(agent);
        }
        catch (error) {
            return false;
        }
        // A restart leaves the loop disarmed; a revive is the operator asking to
        // carry on, so the goal is re-armed. A paused or complete goal is left alone.
        if (now === undefined || now === null)
            return false;
        // Only `active` is ours to resume. The host shows `active + disarmed` as the
        // waiting-to-resume goal; `paused` is the OPERATOR having stopped it.
        if (now.phase !== 'active')
            return false;
        if (now.activation === 'armed')
            return true;
        try {
            goals.resume(agent, { id: now.id, revision: now.revision });
            logger.info(`conversation mode: re-armed the goal of a revived conversation (${now.id})`);
            return true;
        }
        catch (error) {
            return false;
        }
    }
    /** The mounted goal service, or null when this deployment has none. */
    function goalService() {
        const goals = ctx.get('goals');
        return goals === undefined || goals === null ? null : goals;
    }
    /**
     * The goal loop is a process-local "armed" flag on top of a durable phase, and
     * the Host clears it on its own failure edges — `agent/error`, before the turn
     * even ends. That is right for a human stopping the loop, and wrong for a model
     * switch this engine makes on the operator's behalf.
     *
     * The disarm therefore happens BEFORE this engine can act, so a snapshot taken
     * at switch time already reads `disarmed`. What is remembered instead is the
     * last time the goal was seen armed, continuously: a disarm this engine did not
     * ask for then has something to restore. A deliberate stop (pause / block /
     * complete / clear) drops the memory, so a goal a human stopped is never
     * resurrected by a later model switch.
     */
    const armedMemory = new Map();
    /**
     * Note the goal as armed whenever it is seen that way.
     *
     * An `edit` does not arm, so this is also where a remembered goal's revision
     * follows an edit made while the goal was disarmed (parked, past max-tokens,
     * rebuilt): without that the next switch would read the new revision, fail
     * the exact-revision gate, and drop a memory that was still owed — the
     * operator edits the objective while waiting, and the goal never comes back.
     * Only an EXISTING memory follows an edit; a disarmed goal never earns one.
     */
    function rememberGoalArmed(sessionId) {
        const goals = goalService();
        if (goals === null || typeof goals.get !== 'function')
            return;
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return;
        try {
            const goal = goals.get(agent);
            if (goal === undefined || goal === null || goal.phase !== 'active')
                return;
            const remembered = armedMemory.get(sessionId);
            if (goal.activation === 'armed')
                armedMemory.set(sessionId, { id: goal.id, revision: goal.revision });
            // Same goal, moved on by an edit: carry the memory to the revision it now
            // carries, and no further (a different goal is not this memory's business).
            else if (remembered !== undefined && remembered.id === goal.id)
                armedMemory.set(sessionId, { id: goal.id, revision: goal.revision });
        }
        catch (error) {
            // A read that fails leaves the memory as it was; say so, or a silent
            // no-op here is indistinguishable from "nothing to remember".
            logger.warn(`conversation mode: could not read the goal to remember it: ${String(error)}`);
        }
    }
    /** A goal the operator stopped on purpose must stay stopped. */
    function forgetGoalArmed(sessionId) {
        armedMemory.delete(sessionId);
        // Deliberately NOT retiring the provisional nudge here. A `block` arrives
        // through this same door, and it is the Host saying it could not queue the
        // round we just armed — the one moment the conversation still owes a nudge.
        // The timer judges for itself at the deadline: it reads the goal and only
        // an active/blocked one is nudged; a paused or completed one is not.
    }
    /** Feed the memory from the session stream: a deliberate stop drops it. */
    function watchGoal(session, event) {
        if (session === undefined || session === null || event === undefined || event === null)
            return;
        const id = session.id;
        if (id === undefined || id === null)
            return;
        if (event.type !== 'goal/change')
            return;
        const operation = event.data?.operation;
        // Only a deliberate stop forgets. An `edit` bumps the revision and keeps the
        // goal armed without any activation edge, so forgetting on it would leave the
        // next model switch unable to restore an armed goal — one edit in the goal
        // panel would silently disable this guard for that goal. Every other
        // operation re-reads and remembers the revision it now carries.
        if (operation === 'pause' || operation === 'block' || operation === 'complete' || operation === 'clear') {
            forgetGoalArmed(id);
            // A deliberate stop also retires the provisional nudge: the operator said
            // stop, so no continuation is owed. `block` is the exception — it is the
            // Host saying it could not queue the round we just armed, which is exactly
            // when the nudge is still owed (the deadline's phase check decides that one).
            if (operation !== 'block')
                noteTurnStarted(id);
        }
        else
            rememberGoalArmed(id);
    }
    // Re-arms whose continuation has not been proven yet: sessionId -> timer.
    const rearmVerify = new Map();
    const REARM_VERIFY_MS = 3000;
    /**
     * The goal loop carries the conversation only if a round driver is installed
     * and able to queue. `resume()` succeeding proves the goal is armed, not that
     * anything will run it — a deployment without the driver (or one unloading it)
     * leaves the conversation armed and idle, which is the stall this engine exists
     * to prevent. So the skipped nudge is provisional: if no turn starts shortly
     * after the switch, send the one the goal loop was supposed to replace.
     */
    function watchRearmContinues(sessionId, text) {
        noteTurnStarted(sessionId); // a second re-arm inside the window retires the first timer
        const timer = setTimeout(() => {
            // Only the timer that is current may clear the slot: an orphan would
            // otherwise delete its successor's entry.
            if (rearmVerify.get(sessionId) !== timer)
                return;
            rearmVerify.delete(sessionId);
            if (superseded)
                return;
            try {
                const current = config();
                if (!current.enabled)
                    return;
                // Parked since the switch: the conversation is now waiting for the plan
                // on purpose, and a nudge here would run one more turn on a drained
                // plan — exactly what parking avoids. The wake loop owns it from here.
                if (waiting.has(sessionId))
                    return;
                // The debt is judged on the goal AS IT IS NOW, not on the memory: the
                // Host writes `block` when it cannot queue the round we just armed, and
                // that path drops the memory — yet that is exactly when the loop did
                // NOT pick the conversation up and the nudge is still owed. A goal that
                // is active (armed or blocked) still owes it; paused/complete/clear do not.
                const agent = ctx.get('agents')?.get?.(sessionId);
                if (agent === undefined || agent === null)
                    return;
                const goals = goalService();
                if (goals === null || typeof goals.get !== 'function')
                    return;
                let now;
                try {
                    now = goals.get(agent);
                }
                catch (error) {
                    return;
                }
                if (now === undefined || now === null || (now.phase !== 'active' && now.phase !== 'blocked'))
                    return;
                sendInto(sessionId, current.resumeText.length > 0 ? current.resumeText : text);
            }
            catch (error) {
                void error;
            }
        }, REARM_VERIFY_MS);
        timer?.unref?.();
        rearmVerify.set(sessionId, timer);
    }
    /** A turn started: whatever was going to happen, the conversation is moving. */
    function noteTurnStarted(sessionId) {
        const timer = rearmVerify.get(sessionId);
        if (timer === undefined)
            return;
        rearmVerify.delete(sessionId);
        clearTimeout(timer);
    }
    /**
     * Put an armed goal back after a switch this engine made. The revision is the
     * one the goal still carries — a disarm does not bump it — so a goal that moved
     * on underneath is left alone rather than resumed against a stale reference.
     *
     * @returns true when the goal loop itself will carry the conversation on.
     */
    function rearmGoalAfterSwitch(sessionId, fallback) {
        const remembered = armedMemory.get(sessionId);
        if (remembered === undefined)
            return false;
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        try {
            const goals = goalService();
            if (goals === null || typeof goals.resume !== 'function' || typeof goals.get !== 'function')
                return false;
            let now;
            try {
                now = goals.get(agent);
            }
            catch (error) {
                // A read that fails is not a refusal: the goal may be perfectly resumable
                // next time, so the memory stays and the warning says what happened.
                logger.warn(`conversation mode: could not read the goal across a model switch: ${String(error)}`);
                return false;
            }
            if (now === undefined || now === null || now.phase !== 'active')
                return false;
            // A goal that is armed right now carries the conversation on its own —
            // this engine re-armed it on the way down and nothing disarmed it since.
            // It needs no resume, but the caller must still not nudge it, or the nudge
            // lands in the driver's idle window and stales the round it just queued.
            if (now.activation === 'armed') {
                watchRearmContinues(sessionId, fallback);
                return true;
            }
            // Only the exact goal that was seen armed is restored; anything else moved on.
            if (now.id !== remembered.id || now.revision !== remembered.revision) {
                forgetGoalArmed(sessionId);
                return false;
            }
            goals.resume(agent, { id: now.id, revision: now.revision });
            watchRearmContinues(sessionId, fallback);
            logger.info(`conversation mode: kept the goal armed across a model switch (${now.id})`);
            return true;
        }
        catch (error) {
            // A goal whose round budget is spent cannot be resumed; that is the
            // operator's stopping point, not a switch failure. The model switch has
            // already happened and must not be reported as failed. The refusal also
            // settles the question: without dropping the memory every later switch
            // would ask again and log the same warning.
            forgetGoalArmed(sessionId);
            logger.warn(`conversation mode: could not keep the goal armed across a model switch: ${String(error)}`);
        }
    }
    /**
     * Put a session back on its original route. Answers four ways: true = switched
     * back; 'reararmed' = switched back and the goal loop carries it on (the caller
     * must not nudge); false = no-op (already there, or the user moved it);
     * null = the switch itself threw.
     */
    function restoreOriginal(sessionId, entry) {
        // Checked at the point of mutation: every caller can be holding a
        // decision made before the user turned the policy off.
        if (!config().enabled)
            return false;
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        const original = entry.originalRoute;
        if (original === null || original === undefined)
            return false;
        // Already on the original route: nothing to switch, and the caller must not
        // announce a switch that did not happen (a restart replays the durable
        // record into exactly this state).
        const live = agent.model?.current?.();
        const sameRoute = (a, b) => a !== undefined && a !== null && b !== undefined && b !== null
            && a.provider === b.provider && a.model === b.model;
        if (sameRoute(live, original)) {
            // Already back where it started: nothing to switch, and no announcement.
            entry.demoted = false;
            entry.demotedSince = null;
            entry.originalRoute = null;
            entry.demotedTo = null;
            retireRecord(sessionId);
            return false;
        }
        if (entry.demotedTo !== null && entry.demotedTo !== undefined && live !== undefined
            && live !== null && !sameRoute(live, entry.demotedTo)) {
            if (original?.repointed === true || sitsOnFallbackArrangement(live, entry)) {
                // Arrangement, not abandonment: the user re-pointed the original
                // through the row (an explicit "the next restore lands here"), or
                // parked the conversation on the episode's own fallback arrangement.
                // The detour is part of the setup; leaving the conversation on a
                // metered route after the plan returned is the exact bill this
                // episode exists to stop, so the restore still applies.
                logger.info(`conversation mode: ${sessionId} sits on its fallback arrangement; restoring the recorded original`);
            }
            else {
                // The user moved the conversation themselves while the episode was
                // open, somewhere the episode does not own. Respect that: close the
                // episode without touching the route.
                logger.info(`conversation mode: ${sessionId} was moved by the user; leaving it alone`);
                entry.demoted = false;
                entry.demotedSince = null;
                // Consumed by the caller's tally: `restoreOriginal` returning false is
                // otherwise indistinguishable from "it was already where it belongs".
                entry.userMoved = true;
                entry.originalRoute = null;
                entry.demotedTo = null;
                retireRecord(sessionId);
                return false;
            }
        }
        try {
            agent.model.select(original);
            const reararmed = rearmGoalAfterSwitch(sessionId, 'Continuing.');
            entry.demoted = false;
            entry.demotedSince = null;
            entry.originalRoute = null;
            retireRecord(sessionId);
            logger.info(`conversation mode: ${sessionId} back on ${original.provider}/${original.model}`);
            // 'reararmed' rather than true: the caller must not nudge a conversation
            // the goal loop is already going to continue.
            return reararmed ? 'reararmed' : true;
        }
        catch (error) {
            logger.warn(`conversation mode: could not restore ${sessionId}: ${String(error)}`);
            return null;
        }
    }
    /**
     * Step a failed session down to the next lane member.
     * @param absolute - `true` for the callers that LAND the row's target
     *   whatever it is (the manual switch; the wake-all pass; the schedule-shift
     *   recompute). `false` — the failure-driven path — walks instead whenever
     *   landing would go nowhere or backwards.
     */
    function demote(sessionId, entry, lane, absolute = false) {
        // The fallback row's per-session override first: a route the user picked
        // for THIS conversation is where the demotion lands — an ABSOLUTE target,
        // not a re-ranked lane. Three callers, three answers:
        //   - `absolute` (manual switch, wake-all, schedule shift): the target
        //     lands as-is, INCLUDING when the session already sits on it. For the
        //     switch the row displays that model and the episode must open; for
        //     the transfer passes "target == current" means the conversation is
        //     already on the user's chosen fallback and walking it away would
        //     drop it onto the very plan that is drained (an adversarial probe:
        //     the operator's row target kept vs the lane head stolen).
        //   - failure-driven, episode OPEN: the target does not apply at all —
        //     steps belong to the lane. A target at the head would bounce every
        //     failure between two routes (probe: `deepseek → glm → deepseek →
        //     glm`, the third member and the park never reached) instead of
        //     advancing down the lane.
        //   - failure-driven, episode OPENING: the target is the landing, except
        //     when it IS the route that just failed — re-selecting it would loop
        //     on the drained model forever, never reaching the lane or the park
        //     (2026-12-21 live trace: `demoted glm→glm`, and the row picker
        //     offers no way out while demoted).
        const target = entry.fallbackRoute;
        if (target !== null && target !== undefined) {
            if (absolute === true)
                return demoteToTarget(sessionId, entry, target);
            if (entry.demoted === true)
                return demoteWithLane(sessionId, entry, lane);
            const current = agentRoute(sessionId);
            const sameAsCurrent = current !== null && current !== undefined
                && current.provider === target.provider && current.model === target.model;
            if (sameAsCurrent)
                return demoteWithLane(sessionId, entry, lane);
            return demoteToTarget(sessionId, entry, target);
        }
        return demoteWithLane(sessionId, entry, lane);
    }
    /**
     * Demote onto ONE named route, absolutely. The shared body of the row's
     * override branch and the manual switch's lane-head landing: the episode
     * bookkeeping (buckets stamp, original capture, durable record, goal
     * re-arm) is written exactly like the walk's, so a restart replays both
     * alike. The target is landed on directly — INCLUDING when it is the route
     * the session already sits on. Walking a named target through the lane
     * logic would read head === current as a bounce (laneIndexOf ignores
     * effort, so currentIndex is always 0 here) and refuse; but a named target
     * is the row's whole point: the displayed model must be the one in effect.
     */
    function demoteToTarget(sessionId, entry, target) {
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        // The episode buckets are stamped on the same rule as the walk below.
        entry.episodeBuckets = currentScheduleFor(agentRoute(sessionId)).buckets;
        const current = agent.model?.current?.();
        if (entry.originalRoute === null && current !== undefined && current !== null) {
            entry.originalRoute = {
                provider: current.provider,
                model: current.model,
                ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
            };
        }
        const carry = target.reasoningEffort !== undefined
            ? target.reasoningEffort
            : current?.reasoningEffort;
        try {
            try {
                agent.model.select({ provider: target.provider, model: target.model,
                    ...(carry !== undefined && carry !== null ? { reasoningEffort: carry } : {}) });
            }
            catch (error) {
                // The same effort-tolerance as the walk: a backup that does not
                // offer that effort is still usable, so drop it rather than leave
                // the conversation stuck on the failed route.
                if (carry === undefined || carry === null)
                    throw error;
                logger.warn(`conversation mode: ${sessionId} rejected effort ${String(carry)}; stepping down without it`);
                agent.model.select({ provider: target.provider, model: target.model });
            }
            const reararmed = rearmGoalAfterSwitch(sessionId, 'Continuing on a backup model.');
            entry.demoted = true;
            entry.demotedSince = Date.now();
            entry.userMoved = false;
            entry.demotedTo = { provider: target.provider, model: target.model };
            // Durable twin, identical to the walk's record: original on top,
            // the landed route as demotedTo.
            try {
                const session = agent.session;
                writePluginRecord(session, DEMOTED_RECORD, {
                    provider: entry.originalRoute.provider,
                    model: entry.originalRoute.model,
                    ...entry.originalRoute.reasoningEffort === undefined
                        ? {} : { reasoningEffort: entry.originalRoute.reasoningEffort },
                    demotedTo: { provider: target.provider, model: target.model },
                }, options.appendPluginRecord);
            }
            catch (error) {
                logger.warn(`conversation mode: could not record the demotion durably: ${String(error)}`);
            }
            logger.info(`conversation mode: ${sessionId} stepped down to ${target.provider}/${target.model} (fallback target)`);
            return reararmed ? 'reararmed' : true;
        }
        catch (error) {
            logger.warn(`conversation mode: could not demote ${sessionId}: ${String(error)}`);
            return false;
        }
    }
    /** The lane walk demote() always was: head first from an off-lane route,
     *  the next member down from an on-lane one, park when exhausted. */
    function demoteWithLane(sessionId, entry, lane) {
        // The buckets in force for THIS conversation when the episode opens -
        // read BEFORE the route changes: the restore sweep judges the episode
        // against them (its own plan), not against whatever the schedule
        // resolves for no route.
        entry.episodeBuckets = currentScheduleFor(agentRoute(sessionId)).buckets;
        const agent = ctx.get('agents')?.get?.(sessionId);
        if (agent === undefined || agent === null)
            return false;
        const current = agent.model?.current?.();
        const currentIndex = laneIndexOf(lane, current);
        // Off-lane: start at the head. On-lane: the next member down. Stepping
        // onto `lane[0]` from an off-lane route is right in general, but if the
        // head IS the route that just failed, the caller falls through to parking
        // instead of bouncing back onto it.
        const atHead = currentIndex < 0 && current !== undefined && current !== null
            && lane[0] !== undefined && lane[0].provider === current.provider && lane[0].model === current.model;
        const next = atHead ? undefined : (currentIndex >= 0 ? lane[currentIndex + 1] : lane[0]);
        if (next === undefined) {
            // Two dead ends worth telling apart in the log: an EMPTY lane has no
            // member at all (nothing was configured), an exhausted one means the
            // session already sits on the last member. Neither surfaces as a row
            // reason any more — the manual switch lands on the lane head instead of
            // walking — but the automatic paths still park on both, and the log is
            // where the difference has to stay readable.
            if (lane.length === 0)
                logger.warn(`conversation mode: ${sessionId} has no fallback lane to walk (the lane is empty)`);
            else
                logger.warn(`conversation mode: ${sessionId} exhausted the lane`);
            return false;
        }
        // Within ONE episode the first route wins: a second step down the lane
        // must still return to the model the user was on before the episode began,
        // not to the intermediate lane member.
        //
        // Across episodes it must NOT: `restoreOriginal` clears `demoted` AND
        // `originalRoute`, so the next failure re-reads whatever is live then. That
        // is what stops a restore-then-deliberate-switch from being undone on the
        // following failure.
        if (entry.originalRoute === null && current !== undefined && current !== null) {
            entry.originalRoute = {
                provider: current.provider,
                model: current.model,
                ...current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort },
            };
        }
        // Carry the effort the conversation is running at onto the backup route.
        // A lane entry names one only when the user wrote `provider/model/effort`;
        // otherwise stepping down used to drop the effort entirely and the Host
        // fell back to that model's default — a demotion silently changed how hard
        // the conversation was thinking, not just which model answered.
        const target = { provider: next.provider, model: next.model };
        const carry = next.reasoningEffort !== undefined
            ? next.reasoningEffort
            : current?.reasoningEffort;
        if (carry !== undefined && carry !== null)
            target.reasoningEffort = carry;
        try {
            try {
                agent.model.select(target);
            }
            catch (error) {
                // A backup that does not offer that effort must still be usable: drop
                // it rather than leaving the conversation stuck on the failed route.
                if (target.reasoningEffort === undefined)
                    throw error;
                const fallback = { provider: target.provider, model: target.model };
                logger.warn(`conversation mode: ${sessionId} rejected effort ${String(target.reasoningEffort)}; stepping down without it`);
                agent.model.select(fallback);
            }
            // Both switch branches are done: give the conversation back its goal loop.
            // The outcome rides out on the return value so the caller can tell a
            // continuation the goal loop will make from one somebody must send.
            const reararmed = rearmGoalAfterSwitch(sessionId, 'Continuing on a backup model.');
            entry.demoted = true;
            // When this episode opened, for the status page's ordering and its
            // "oldest first" wording. Stamped here and NOT in restoreOriginal: only
            // the demotion creates an episode.
            entry.demotedSince = Date.now();
            // A new episode starts with a clean user-moved mark: the flag is a
            // message from `restoreOriginal` to this pass's tally, and a stale one
            // from an earlier episode would mislabel this one.
            entry.userMoved = false;
            // What we put it on. A restore only applies if the conversation is still
            // there; if the user has moved it since, their choice must win.
            entry.demotedTo = { provider: next.provider, model: next.model };
            // Durable twin of the in-memory record: `model/selection` alone only
            // says where we ARE, never where we came from, so without this a
            // restart would leave the conversation on the metered model forever.
            try {
                const session = agent.session;
                // Never a bare append here: an un-namespaced, non-ignorable event
                // makes the host refuse the whole log on the next read.
                writePluginRecord(session, DEMOTED_RECORD, {
                    provider: entry.originalRoute.provider,
                    model: entry.originalRoute.model,
                    ...entry.originalRoute.reasoningEffort === undefined
                        ? {} : { reasoningEffort: entry.originalRoute.reasoningEffort },
                    demotedTo: { provider: next.provider, model: next.model },
                }, options.appendPluginRecord);
            }
            catch (error) {
                logger.warn(`conversation mode: could not record the demotion durably: ${String(error)}`);
            }
            logger.info(`conversation mode: ${sessionId} stepped down to ${next.provider}/${next.model}`);
            return reararmed ? 'reararmed' : true;
        }
        catch (error) {
            logger.warn(`conversation mode: could not demote ${sessionId}: ${String(error)}`);
            return false;
        }
    }
    /** Park a session until a deadline (or indefinitely while `until` is unknown). */
    function park(sessionId, until, why) {
        const entry = stateOf(sessionId);
        entry.pausedReason = why;
        // The wait CEILING, independent of any advertised reset: a broken quota
        // source must not wedge a conversation forever. It is a backstop, never a
        // claim that the plan came back — `release` picks neutral wording when the
        // plan was not observed healthy.
        const deadline = Date.now() + MAX_WAIT_MS;
        // `byplan` decides whether plan health may release this waiter; it is
        // derived from the reason so a caller cannot leave it ambiguous.
        const byplan = why === 'plan exhausted' || why === 'backup models exhausted';
        // The buckets THIS conversation's plan wait is judged against, resolved
        // from ITS route at park time (its profile's own list, or the global
        // one). The wake tick reads the row's list, not a global one: a waiter
        // parked under profile A must not be released because profile B's plan
        // recovered (and a demoted conversation's own plan must be able to pull
        // it back even while another watched plan is still drained).
        const buckets = currentScheduleFor(agentRoute(sessionId)).buckets;
        waiting.set(sessionId, { until, deadline, since: Date.now(), entry, byplan, buckets });
        // Start the paced wake here rather than leaning on the 15 s sweep: the
        // cadence is this loop's job, and an unrelated timer being load-bearing
        // is how it silently stops later.
        armWake();
        logger.info(`conversation mode: ${sessionId} waiting (${why}${until === undefined ? '' : ` until ${new Date(until).toISOString()}`})`);
    }
    /** Release one parked session and tell it to carry on. */
    /**
     * @param sessionId - waiter to resume.
     * @param reason - why it is being released.
     * @param healthObserved - whether THIS tick actually saw the watched plan
     *   healthy. The announcement may only claim the plan came back when it did:
     *   the ceiling and a rate-limit backoff both release without ever observing
     *   plan health, and saying "The plan is back" then is a lie the user acts on.
     */
    function release(sessionId, reason, healthObserved = false) {
        const parked = waiting.get(sessionId);
        if (parked === undefined)
            return false;
        waiting.delete(sessionId);
        parked.entry.pausedReason = null;
        const current = config();
        const wasDemoted = parked.entry.demoted;
        const restored = wasDemoted ? restoreOriginal(sessionId, parked.entry) : false;
        if (!wasDemoted)
            parked.entry.demoted = false;
        // A re-armed goal loop queues its own round; nudging on top of it would be a
        // second message and a second turn for one recovery. `release` is the main
        // automatic way back (demote -> park -> plan healthy), so missing it here
        // left the regression in the most-travelled path.
        if (restored !== 'reararmed' && !sendInto(sessionId, current.resumeText.length > 0
            ? current.resumeText
            : restored && healthObserved
                ? 'The plan is back. Continuing on the original model.'
                : 'Continuing.')) {
            // The release did not carry on (a foreign continue, or a throwing
            // agent): no turn will open, so no turn/end will clear a lane claim.
            // Drop it here or the operator's wake-all skips this conversation
            // forever (same shape as the demote branch).
            recovery.bootRevived.delete(sessionId);
            return false;
        }
        // A released conversation is carried on: re-arm the goal. demote()'s own
        // re-arm rides the process-local `armedMemory`, which is EMPTY after a
        // restart — so without this the main automatic way back (drained plan ->
        // park -> plan healthy -> release) nudged the conversation but left its
        // goal at "waiting to resume" (a reviewer probe).
        if (restored !== 'reararmed')
            armGoalAfterRestart(sessionId);
        logger.info(`conversation mode: ${sessionId} resumed (${reason})`);
        return true;
    }
    /**
     * Paced wake: release at most `wakeBatch` conversations per interval, oldest
     * wait first. The burst is what platform rate limiters punish, so the pacing
     * belongs here and not at the retry site.
     */
    async function wakeTick() {
        // Mark this tick as owning the loop. A `park()` during the await below may
        // arm a fresh timer; only the tick that still owns the stamp may re-arm,
        // otherwise two timers double the release cadence.
        const generation = ++wakeGeneration;
        wakeTimer = null;
        wakeInterval = 0;
        if (waiting.size === 0)
            return;
        const current = config();
        // The master switch must stop releases too, not just new failures:
        // otherwise turning the policy off still resumes and re-routes every
        // conversation already queued.
        if (!current.enabled)
            return;
        const now = Date.now();
        // A plan may come back EARLY — a recharge finishes before the advertised
        // reset, or the reset lands sooner than the stamp taken at park time.
        // Re-read the live plan state each tick so "restored" means restored, not
        // "the clock reached the value we guessed".
        // Per-waiter plan health: each waiter is judged against the buckets
        // stamped on ITS row at park time (its profile's own list, or the global
        // one) — never against a route-agnostic aggregate. One conversation's
        // plan recovering must not release another's waiter onto a still-drained
        // plan, and a demoted conversation's own plan must be able to pull it
        // back while another watched plan is still down.
        const restoredFor = new Set();
        if (waiting.size > 0) {
            try {
                const state = await planState();
                if (state !== undefined) {
                    for (const [waiterId, parked] of waiting.entries()) {
                        const buckets = Array.isArray(parked.buckets) ? parked.buckets : currentScheduleFor(null).buckets;
                        if (buckets.length === 0)
                            continue;
                        const healthy = buckets.some(bucket => {
                            const window = readPlanWindow(state, bucket);
                            return window !== undefined && !windowDrained(window);
                        });
                        if (healthy)
                            restoredFor.add(waiterId);
                    }
                }
            }
            catch (error) {
                logger.warn(`conversation mode: plan recheck failed: ${String(error)}`);
            }
        }
        // Release rules, in order of precedence:
        //   - the plan is healthy          → every waiter is ready
        //   - a known deadline has passed  → that waiter is ready
        //   - no deadline AND no watched plan (nothing to wait for) → ready
        // A waiter whose plan is drained and whose reset time is unknown must NOT
        // be released: an `undefined` deadline used to match every tick, which
        // turned "pause until the quota returns" into a 4-second retry storm that
        // burned quota on a drained plan.
        const ready = [...waiting.entries()]
            .filter(([waiterId, parked]) => {
            // This waiter's OWN buckets (stamped at park; a legacy row without
            // one falls back to the no-route resolution).
            const buckets = Array.isArray(parked.buckets) ? parked.buckets : currentScheduleFor(null).buckets;
            // No watched bucket means nothing will ever report a reset, so the
            // no-deadline clause is the only way such a waiter can ever leave.
            const trackNoPlan = buckets.length === 0;
            return (restoredFor.has(waiterId) && parked.byplan === true)
                // A plan waiter whose stamp passed is only released if the plan is
                // ALSO observed healthy; otherwise a lagging meter or a stamp that
                // passed while the plan stayed drained would resume onto it.
                || (parked.byplan !== true && parked.until !== undefined && parked.until <= now)
                // The WAIT CEILING always applies: a wedged waiter must not hang for
                // ever, and `release` chooses neutral wording when health was never
                // observed.
                || (parked.deadline !== undefined && parked.deadline <= now)
                || (trackNoPlan && parked.until === undefined);
        })
            .sort((left, right) => left[1].since - right[1].since);
        let released = 0;
        for (const [sessionId] of ready) {
            if (released >= current.wakeBatch)
                break;
            // Only a release driven by OBSERVED plan health may claim recovery.
            const viaPlan = restoredFor.has(sessionId) && (waiting.get(sessionId)?.byplan === true);
            if (release(sessionId, 'wake', viaPlan))
                released += 1;
        }
        if (waiting.size > 0 && generation === wakeGeneration) {
            wakeInterval = current.wakeIntervalMs;
            wakeTimer = setTimeout(() => { void wakeTick(); }, current.wakeIntervalMs);
            wakeTimer?.unref?.();
        }
    }
    /**
     * The human title of one session, when the host can name it.
     *
     * A status table keyed by `session-6e93d665-…` is unreadable; the title is
     * what makes a row recognisable. Optional by design: a deployment without
     * the title service (or a session nobody titled yet) yields undefined and
     * the page falls back to the short id.
     * @param sessionId - session to name.
     * @returns its title, or undefined when unavailable.
     */
    function titleOf(sessionId) {
        try {
            const titles = ctx.get('sessionTitle');
            if (titles === undefined || titles === null || typeof titles.get !== 'function')
                return undefined;
            const agent = ctx.get('agents')?.get?.(sessionId);
            const session = agent?.session;
            if (session === undefined || session === null)
                return undefined;
            const snapshot = titles.get(session);
            return typeof snapshot?.title === 'string' && snapshot.title.length > 0 ? snapshot.title : undefined;
        }
        catch {
            // A title is decoration; a failure here must never break the status page.
            return undefined;
        }
    }
    /**
     * What the demotion state machine is doing right now, for the status page.
     *
     * The engine already answered "is the policy on" and "who is waiting"; what a
     * reader could not see is the RESTORE half — which conversations are still
     * parked on a metered model, which of those a batch may move versus which
     * are parked on the wake queue, and how long each episode has been open.
     * That is the observable surface the manual batch button acts on, so it is
     * served from the same place as the rest of the state instead of being
     * reconstructed from three numbers in the page. The snapshot deliberately
     * carries NO "next batch at" timestamp: the sweep is a repeating interval
     * that may fire early, and an approximate countdown would be an invented
     * fact.
     *
     * @returns counts, plus one row per open episode.
     */
    function restoreSnapshot() {
        const current = config();
        const rows = [];
        for (const [sessionId, entry] of sessions.entries()) {
            if (!entry.demoted)
                continue;
            rows.push({
                sessionId,
                title: titleOf(sessionId) ?? null,
                original: entry.originalRoute,
                demotedTo: entry.demotedTo ?? null,
                // A parked conversation is the wake loop's: the sweep skips it, and so
                // does a manual batch. Reporting it as "pending restore" would promise
                // a switch the button will not make.
                waiting: waiting.has(sessionId),
                since: entry.demotedSince ?? null,
            });
        }
        rows.sort((left, right) => (left.since ?? 0) - (right.since ?? 0));
        return {
            pending: rows.filter(row => !row.waiting).length,
            parked: rows.filter(row => row.waiting).length,
            batchSize: current.wakeBatch,
            rows,
        };
    }
    /**
     * Adopt open episodes from the session logs, once per process.
     *
     * After a restart the in-memory map is empty while the durable records are
     * not. A session is adopted only once, and ONLY from its durable record —
     * never from the live `current()`, which would freeze the user's present
     * model as "the original" and undo a later deliberate switch (F1).
     */
    function seedFromRecords() {
        try {
            for (const agent of ctx.get('agents')?.list?.() ?? []) {
                const id = agent?.session?.id;
                if (typeof id !== 'string')
                    continue;
                const known = sessions.get(id);
                if (known !== undefined && (known.demoted || known.seedChecked))
                    continue;
                const recorded = recordedOriginal(id);
                const entry = stateOf(id);
                entry.seedChecked = true;
                // The fallback TARGET is preference state: it is read from the same
                // log on every cold pass, alongside (not behind) the episode adoption,
                // so a restart forgets neither.
                const storedFallback = recordedFallback(id);
                if (storedFallback !== null)
                    entry.fallbackRoute = storedFallback;
                if (recorded === null)
                    continue;
                entry.originalRoute = recorded;
                // Both halves travel with the record, so a cold engine can still tell
                // "the conversation is where we left it" from "the user moved it".
                // No stamp is written here: stateOf() initializes `demotedSince` to
                // null (unknown), and every seeded episode is CLOSED by this same
                // sweep before any snapshot read — both close branches write null
                // themselves — so a written stamp could never be observed. (An
                // independent review round mutated this line three ways with the
                // whole suite green; removed rather than pinned.)
                entry.demotedTo = recorded.demotedTo ?? null;
                entry.demoted = true;
            }
        }
        catch (error) {
            logger.warn(`conversation mode: cold-session seed failed: ${String(error)}`);
        }
    }
    /**
     * One restore batch: put up to `batchSize` demoted conversations back on
     * their original route.
     *
     * The automatic sweep and the manual button are the SAME pass — the only
     * difference is where the plan freshness comes from and how many may move.
     * Writing a second implementation for the button is how the two would drift
     * apart (one respecting the parked-session carve-out, the other not, say).
     *
     * @param options.batchSize - ceiling for this pass; `wakeBatch` unless a
     *   manual run asked for more.
     * @param options.healthSeen - whether THIS pass observed the plan healthy.
     *   Only an observed-healthy pass may claim the plan came back: a manual run
     *   over a drained plan restores what it can and says nothing about recovery.
     * @returns what moved, so a caller can report it rather than guess.
    */
    function restoreBatch({ batchSize, healthSeen, episodeHealthy }) {
        // A manual click may have asked for a one-off count. It arrives on a
        // module-scope field rather than a third argument so this helper keeps the
        // exact signature both callers (and the pins) already depend on; the field
        // is consumed and cleared here, so the automatic sweep can never inherit it.
        const asked = manualRunSize;
        manualRunSize = 0;
        const cap = asked > 0 ? asked : batchSize;
        const current = config();
        const demoted = [...sessions.entries()].filter(([, entry]) => entry.demoted);
        let restored = 0;
        let alreadyThere = 0;
        let movedByUser = 0;
        let failed = 0;
        for (const [sessionId, entry] of demoted) {
            // The cap counts REAL switches only: a run of no-op rows (already back,
            // user moved on) is free, because it puts nothing on the wire — the burst
            // `batchSize` bounds is the `model.select` + follow-up pair, not the
            // bookkeeping. Rows past the cap are simply left pending for the next
            // batch; they are not even inspected, which is why `pending` afterwards
            // can exceed zero.
            if (restored >= cap)
                break;
            // The switch may have been turned off mid-pass.
            if (!config().enabled)
                break;
            // A parked session is handled by the wake loop, not here.
            // A demoted session can ALSO be parked (quota demote, then the lane
            // runs out). The wake loop owns it; restoring here would send one
            // resume and then a second one when its turn comes.
            if (waiting.has(sessionId))
                continue;
            // The episode own plan must read healthy (or watch nothing) before
            // this conversation is pulled back - an episode whose own plan is
            // still drained stays pending for the next sweep.
            if (typeof episodeHealthy === "function") {
                const verdict = episodeHealthy(entry);
                if (!verdict.usable)
                    continue;
            }
            // `restoreOriginal` answers four ways (see its doc); 'reararmed' counts as a
            // restore and is not nudged. false =
            // no-op (already on the original route — exactly the case after a
            // restart, where the durable record is replayed but the session was
            // never demoted in this process (F2), so sending a resume would inject
            // a spurious turn — or the user moved it away, marked on the entry);
            // null = the switch itself THREW.
            const wasMoved = restoreOriginal(sessionId, entry);
            if (wasMoved === null) {
                // The episode stays open (both in memory and on the log): the
                // conversation is still on the metered model, so counting it as
                // "already there" would make the page tell the user nothing is
                // pending while quota keeps burning. It stays pending for the next
                // batch or sweep.
                failed += 1;
                continue;
            }
            if (wasMoved === false) {
                // `restoreOriginal` closed the episode itself; it changed nothing on
                // the wire, so this is not a restore to count against the budget.
                entry.demoted = false;
                entry.demotedSince = null;
                if (entry.userMoved === true) {
                    movedByUser += 1;
                    entry.userMoved = false;
                }
                else {
                    alreadyThere += 1;
                }
                continue;
            }
            restored += 1;
            // A restore is also a "carry on": a goal the episode disarmed must go
            // back to driving, or the conversation sits on the original model with
            // its goal still marked as waiting to resume.
            armGoalAfterRestart(sessionId);
            // Tell it, so the switch is not silent mid-conversation — but only claim
            // the plan recovered when this pass actually observed it healthy. The same
            // rule as the demote path: a goal that was re-armed queues its own round,
            // and a nudge on top of it would be a second turn for one recovery.
            if (wasMoved !== 'reararmed') {
                if (!sendInto(sessionId, current.resumeText.length > 0
                    ? current.resumeText
                    : healthSeen
                        ? 'The plan is back. Continuing on the original model.'
                        : 'Continuing.')) {
                    // No turn will open, so no turn/end clears the lane claim: drop it
                    // or the operator's wake-all skips this conversation forever.
                    recovery.bootRevived.delete(sessionId);
                }
            }
        }
        return { restored, alreadyThere, movedByUser, failed };
    }
    /**
     * Whether the watched plan reads healthy right now.
     * @returns false when there is nothing to watch or the meter cannot be read:
     *   an unobservable plan is never reported as recovered.
     */
    async function planHealthy() {
        const current = config();
        const buckets = currentScheduleFor(null).buckets;
        if (buckets.length === 0)
            return false;
        try {
            const state = await planState();
            if (state === undefined)
                return false;
            return buckets.some((bucket) => {
                const window = readPlanWindow(state, bucket);
                return window !== undefined && !windowDrained(window);
            });
        }
        catch (error) {
            logger.warn(`conversation mode: plan health read failed: ${String(error)}`);
            return false;
        }
    }
    // ---- schedule-shift recompute ---------------------------------------------
    //
    // The mode is read off the lane in force, and the lane in force changes with
    // the schedule. A conversation caught mid-episode across such a boundary would
    // otherwise live by a rule nobody configured any more: a waiting one would sit
    // out a period that HAS a lane for it, and a demoted one would keep burning a
    // metered model through a period that waits instead. The tick below detects
    // the boundary and runs this pass ONCE per change, over IDLE conversations
    // only — the primitives (demote / park / restoreOriginal) are the same ones
    // every other path uses, so there is no second state machine to drift.
    /** Idle-bookkeeping key of the policy in force: schedule + resolved lane. */
    function scheduleShiftKey() {
        const current = config();
        const buckets = current.buckets.length > 0 ? current.buckets.join(',') : '-';
        return (current.activeProfile === null
            ? 'all-day:' + current.lane.map(routeKey).join('>')
            : current.activeProfile + ':' + current.lane.map(routeKey).join('>'))
            + ':' + buckets;
    }
    /** Key at the last tick; the tick compares it and fires the recompute once. */
    let lastScheduleKey = null;
    /**
     * One recompute pass over the idle conversations after a schedule change.
     *
     * PARKED waiters (the wake queue): a waiter parked because the plan was
     * drained under an EMPTY lane is demoted onto the new lane the moment the
     * new policy has one — the plan is STILL drained, so a plain release would
     * send it back to its plan model only to fail again. The demote primitive
     * opens the restore episode and walks the lane; whatever it cannot switch
     * to goes back on the wake queue untouched for the next pass. The pass is
     * paced at `wakeBatch`: this is the burst the gradual wake exists to pace.
     *
     * DEMOTED conversations NOT in the wake queue (their metered turns succeed):
     * when the new policy has no lane, they go back to their plan model and park
     * there for the plan to recover — continuing on the metered model through a
     * wait period is the exact bill the schedule was drawn to avoid. A restore
     * that throws (`null`) leaves the episode open for the next pass, exactly
     * like the sweep treats it.
     *
     * Conversations with a turn in flight are skipped on BOTH branches: their
     * NEXT turn already resolves under the new policy, and double-acting on them
     * is how nudges stack.
     *
     * @param options.profile - the shift key this pass recomputes FOR, from the
     *   tick. A stale tick (a newer boundary already latched) is inert.
     * @returns what the pass demoted and parked, for the log and the tests.
     */
    async function recomputeSchedule(options = {}) {
        const current = config();
        if (!current.enabled)
            return { demoted: 0, parked: 0 };
        if (typeof options.profile === 'string' && options.profile !== lastScheduleKey) {
            // A stale tick (a newer boundary already superseded this one) must not
            // run a second pass over the same conversations.
            return { demoted: 0, parked: 0 };
        }
        const cap = Math.max(1, current.wakeBatch);
        let demoted = 0;
        let parked = 0;
        // 1. Waiting on the plan under the OLD (empty) policy: demote onto the new
        //    lane ONLY when the new policy actually has one. Re-reads the queue
        //    every round so the waiters a demote parks again (the lane can be
        //    exhausted on arrival) are left to the NEXT pass instead of spinning
        //    inside this one.
        let progressed = current.lane.length > 0;
        while (progressed && demoted < cap) {
            progressed = false;
            for (const [waiterId, parkedEntry] of [...waiting.entries()]) {
                if (demoted >= cap)
                    break;
                if (parkedEntry?.byplan !== true)
                    continue;
                const agent = ctx.get('agents')?.get?.(waiterId);
                if (agent === undefined || agent === null)
                    continue;
                if (agentRunning(agent))
                    continue; // running: leave it alone
                // The plan is STILL drained — that is why it is parked — so the
                // waiter is handed to the fallback policy with the SAME primitive a
                // fresh quota failure uses: demote onto the new lane. A plain
                // release would send it back to its drained plan model, and its
                // next turn would fail on the same quota.
                const entry = parkedEntry.entry;
                waiting.delete(waiterId);
                const moved = demote(waiterId, entry, current.lane, true);
                if (moved) {
                    demoted += 1;
                    progressed = true;
                    if (moved !== 'reararmed') {
                        sendInto(waiterId, current.resumeText.length > 0 ? current.resumeText : 'Continuing on a backup model.');
                    }
                    break;
                }
                // The demotion found nothing to switch to: the waiter is NOT evicted
                // — it goes back on the wake queue exactly as it was and the next
                // pass retries. (Spec: a demotion that fails keeps waiting.)
                entry.pausedReason = 'plan exhausted';
                waiting.set(waiterId, parkedEntry);
                progressed = false;
                break;
            }
        }
        // 2. Demoted, still working (NOT parked): a lane-less policy must not let
        //    them keep burning the metered model — send them home and park them.
        if (current.lane.length === 0) {
            for (const [sessionId, entry] of [...sessions.entries()]) {
                if (!entry.demoted)
                    continue;
                if (waiting.has(sessionId))
                    continue;
                const agent = ctx.get('agents')?.get?.(sessionId);
                if (agent === undefined || agent === null)
                    continue;
                if (agentRunning(agent))
                    continue;
                const restored = restoreOriginal(sessionId, entry);
                if (restored === null)
                    continue; // the next pass retries the episode
                if (entry.userMoved === true) {
                    // restoreOriginal answers false TWO ways; only the user-moved one
                    // sets this flag. The user chose that route: parking it under the
                    // policy's "plan exhausted" reason would misreport their choice as
                    // a quota wait — leave the conversation alone and let the next
                    // genuine failure (handleFailure) govern it.
                    entry.userMoved = false;
                    continue;
                }
                // The other false — already back on the original route (a restart
                // replayed the episode closed) — still parks: the lane is gone, so
                // wait-for-the-plan is exactly right for it.
                // The reset is awaited so the parked row carries the OBSERVED reset,
                // not a promise-shaped placeholder the wake tick cannot compare.
                const reset = await nextResetAt(currentScheduleFor(null).buckets);
                if (superseded)
                    return { demoted, parked };
                park(sessionId, reset, 'plan exhausted');
                parked += 1;
                if (restored !== 'reararmed') {
                    sendInto(sessionId, current.resumeText.length > 0 ? current.resumeText : 'Continuing.');
                }
            }
        }
        if (demoted > 0 || parked > 0) {
            logger.info(`conversation mode: schedule shift recomputed (${demoted} demoted onto the new lane, ${parked} parked)`);
        }
        return { demoted, parked };
    }
    /**
     * Restore one batch right now, from the status page's button.
     *
     * This is the SAME pass the automatic sweep runs (`restoreBatch`), invoked on
     * demand and capped at `wakeBatch` so a click cannot turn into the burst the
     * gradual wake exists to prevent. It is deliberately independent of the wake
     * interval: the button's whole point is "do not wait for the next tick".
     *
     * A manual run restores even when the plan reads drained — that is the user
     * deciding their plan has recovered before the meter noticed — but it then
     * claims nothing about recovery in the resume text.
     *
     * @returns the pass result plus what is still pending afterwards.
     */
    /**
     * Arm the one-off restore settings for the next manual pass.
     *
     * The route hands its request body here rather than through `restoreNow`'s
     * arguments: the pinned call shape `reply(await engine.restoreNow())` is what
     * the host route is asserted on, and a route that silently stopped calling
     * `restoreNow` is exactly the regression that pin exists to catch.
     */
    function setManualRun(options) {
        const asked = options !== null && typeof options === 'object' ? options : {};
        manualRunOverride = asked.all === true ? Number.MAX_SAFE_INTEGER : clampInt(asked.batchSize, 1, 20, 0);
    }
    async function restoreNow(options) {
        // A manual run may ask for a specific count instead of the cadence:
        // "switch back these 5 now". The ceiling stays 1..20 (the same range
        // wakeBatch itself is clamped to), so a hand-typed number cannot turn one
        // click into a burst the gradual wake exists to prevent. `all: true` means
        // "every pending episode" and is only bounded by the queue itself.
        const requested = options !== null && typeof options === 'object' ? options : {};
        const armed = manualRunOverride;
        manualRunOverride = 0;
        const override = requested.all === true
            ? Number.MAX_SAFE_INTEGER
            : requested.batchSize !== undefined
                ? clampInt(requested.batchSize, 1, 20, 0)
                : armed;
        if (!config().enabled) {
            // `pending` is computed, not hardcoded: a disabled policy can still have
            // open episodes (nothing is governing them, but they exist), and telling
            // the page "0 pending" would paint a queue that is not empty as empty.
            return {
                ok: false, reason: 'disabled', restored: 0,
                pending: restoreSnapshot().pending,
                batchSize: override > 0 ? override : config().wakeBatch,
            };
        }
        seedFromRecords();
        // Asked BEFORE moving anything, and awaited: a stale or unreadable meter
        // must not let the resume text claim the plan came back.
        const healthSeen = await planHealthy();
        // `await` yielded; the switch may have been turned off meanwhile — and the
        // batch size may have changed with it, so the cap is read once, here, and
        // is the same number the pass actually runs with and the answer reports.
        const batchSize = config().wakeBatch;
        // A one-off run may ask for a different count: "switch back these 5 now".
        // `override` is already clamped to 1..20, and `all` means the whole queue
        // (bounded by the queue itself, not by this cap). The automatic sweep never
        // passes an override, so it keeps reading the cadence verbatim.
        if (!config().enabled) {
            return { ok: false, reason: 'disabled', restored: 0, pending: restoreSnapshot().pending, batchSize };
        }
        manualRunSize = override;
        // A manual run releases regardless of plan health; no per-episode
        // filter applies (undefined = no filter in restoreBatch).
        const result = restoreBatch({ batchSize, healthSeen, episodeHealthy: undefined });
        const after = restoreSnapshot();
        logger.info(`conversation mode: manual restore batch restored ${result.restored} (${after.pending} still pending)`);
        // Report the cap the pass actually ran with. Returning the cadence alone
        // told the page "at most 1 per batch" right after two were restored.
        // (`all` has no cap of its own, so it reports how many it moved.) The
        // pinned `batchSize,` line keeps its verbatim shape for T66.
        const reported = override > 0
            ? (override === Number.MAX_SAFE_INTEGER ? result.restored : override)
            : batchSize;
        return {
            ok: true,
            ...result,
            pending: after.pending,
            batchSize,
            effectiveBatchSize: reported,
        };
    }
    /**
     * Return every demoted conversation to its original route once the plan is
     * healthy again.
     *
     * The parked queue is not the whole story: a demoted conversation whose
     * metered turns succeed never parks, so without this sweep it would keep
     * burning pay-per-token quota forever while the plan sat unused. That
     * happy path — demote, keep working, plan returns — is the headline case.
     * Restores are paced through the same wake budget as resumes.
     */
    async function restoreSweep() {
        const current = config();
        if (!current.enabled)
            return;
        seedFromRecords();
        if (![...sessions.values()].some(entry => entry.demoted))
            return;
        // Only once the watched plan reports healthy: restoring onto a drained
        // plan would just fail again. With NO watched bucket there is nothing to
        // observe, so the sweep may still restore (that is the user's
        // configuration) but it must not CLAIM recovery — `healthSeen` stays false
        // and the announcement is the neutral one.
        // Per-EPISODE plan health: each demoted conversation is judged against
        // the buckets in force when ITS episode opened (stamped at demote time;
        // a legacy entry without the stamp falls back to the no-route
        // resolution). One watched plan recovering must not pull a conversation
        // whose OWN plan is still drained back onto the metered lane, and a
        // conversation whose own plan IS healthy must come back even while
        // another watched plan is still down.
        let healthSeen = false;
        let meterState;
        if ([...sessions.values()].some(entry => entry.demoted)) {
            try {
                meterState = await planState();
            }
            catch (error) {
                logger.warn('conversation mode: restore sweep recheck failed: ' + String(error));
            }
        }
        const episodeHealthy = (entry) => {
            const buckets = Array.isArray(entry?.episodeBuckets) && entry.episodeBuckets.length > 0
                ? entry.episodeBuckets
                : currentScheduleFor(null).buckets;
            if (buckets.length === 0) {
                // Nothing to observe: the user's configuration; do not CLAIM recovery.
                return { usable: true, healthy: false };
            }
            if (meterState === undefined)
                return { usable: false, healthy: false };
            const healthy = buckets.some(bucket => {
                const window = readPlanWindow(meterState, bucket);
                return window !== undefined && !windowDrained(window);
            });
            return { usable: healthy, healthy };
        };
        // A pass may run when at least ONE episode's own plan is healthy (or
        // an episode watches nothing - nothing to wait for there).
        let anyUsable = false;
        for (const entry of sessions.values()) {
            if (!entry.demoted)
                continue;
            const verdict = episodeHealthy(entry);
            if (verdict.healthy)
                healthSeen = true;
            if (verdict.usable)
                anyUsable = true;
        }
        if (!anyUsable)
            return;
        // The state read yielded; the switch may have been turned off.
        if (!config().enabled)
            return;
        restoreBatch({ batchSize: config().wakeBatch, healthSeen, episodeHealthy });
    }
    /**
     * Restart recovery: find interrupted conversations the event-driven path
     * cannot see, and hand them back to the policy.
     *
     * The engine's event subscription and wake queue live in memory. A Host
     * restart drops both, so conversations whose last turn was cut off by the
     * restart itself stay interrupted FOREVER unless something reads their
     * stored logs — the state this sweep exists to fix (measured after a real
     * restart: `agents.list()` held 4 live sessions while dozens of interrupted
     * ones sat unloaded).
     *
     * The sweep walks the persisted corpus newest-first, a bounded batch per
     * tick, reading each log through the Host's query face WITHOUT making the
     * session live (`sessionQuery.readSession`). A log is a RECOVERY CANDIDATE
     * when its last turn is interrupted/failed, or when it carries an open
     * demotion record (an episode the restart orphaned; adopting it returns the
     * conversation to its original model instead of leaving it on the metered
     * lane). Candidates are MATERIALIZED through the session controller's
     * resolve face — the same "resolve or resume" the client's open path uses —
     * paced at `wakeBatch` per tick, and then the ordinary wake pass applies the
     * configured rule to them like any live conversation.
     *
     * The walk is once-per-process and covers the WHOLE corpus — no cap: the
     * conversations a restart interrupted are often OLD creations that have
     * been running for days (measured: a newest-created cap of 300 queued zero
     * candidates while 34 interrupted sessions sat in the same corpus), so
     * completion takes as many budgeted ticks as the corpus needs. Each session
     * is read at most once.
     */
    // Process-start timestamp: the reference point for "active before the
    // restart". Captured once at install.
    // When this process started: the revive window is measured from here.
    // Lives on the recovery book (not a bare const) so a smoke can age it.
    let bootAt = Date.now();
    const recovery = {
        done: false,
        bootRevived: new Set(),
        get bootAt() { return bootAt; },
        set bootAt(value) { bootAt = value; },
        /** The boot fast lane ran this process. */
        fastLaneDone: false,
        /** The running lane, so a tick that arrives mid-lane waits instead of sweeping. */
        laneInFlight: null,
        /** The in-flight corpus read, shared by concurrent callers. */
        recordsInFlight: null,
        /** What the fast lane did: considered candidates, sessions it started. */
        fastLane: null,
        /** Logs replayed by the recovery walk in this process. */
        reads: 0,
        readFailures: 0,
        lastReadError: '',
        cursor: 0,
        records: [],
        scanned: new Set(),
        /**
         * Conversations the walk classified: subagent runs and already-live
         * sessions are excluded. The page reports THIS — a sidebar of twenty
         * conversations read "scanned 100" while the count was the raw record
         * set, subagent runs included.
         */
        conversations: 0,
        /**
         * The recovery QUEUE: every candidate the walk found, in discovery order.
         * Materialization DRAINS this queue across ticks — a per-step candidate
         * array discarded whatever exceeded the step cap, so on a restart-shaped
         * corpus (nearly all interrupted, wakeBatch 1) 36 of 40 candidates were
         * lost forever while the walk reported done. Measured, then restructured.
         */
        queue: [],
        resumed: new Set(),
        /** Resume attempts per session; transient failures retry, bounded. */
        attempts: new Map(),
        materialized: 0,
        /** Re-entrancy lock: a tick fires every 15s, one step may run longer. */
        sweeping: false,
        /** A non-failure yield note (budget), kept off the read-error field. */
        note: '',
        /** Budget-timeout retries per record; one retry, then the skip stands. */
        readRetries: new Map(),
    };
    /** A candidate stops being retried after this many failed resumes. */
    const RECOVERY_MAX_ATTEMPTS = 3;
    /** Budget for one recovery log read; a big log replays slowly, not never. */
    const WALK_READ_MS = 15000;
    /**
     * How many logs ONE boot may replay while looking for interrupted conversations.
     *
     * The corpus has no cheap last-active stamp: listSessions hands back only
     * {header, live, persisted, formatStatus}, so telling an idle old conversation
     * from one that was running means replaying its log. On a thousand-session
     * corpus that is hours, and an unbounded walk reads as still-sweeping forever.
     * The walk therefore stops here and says so; manual revive is the escape hatch.
     */
    const WALK_MAX_READS = 120;
    /** Budget for one RESUME: it re-reads the log through the host's replay. */
    const SWEEP_RESUME_MS = 30000;
    /** Budget for one corpus listing; the walk and both routes share it. */
    const CORPUS_LIST_MS = 20000;
    /** How often a budget-timed-out record is retried before the skip stands. */
    const READ_RETRIES = 1;
    /**
     * Bound any wire-crossing await (log read, corpus list, resume). A timer can
     * only fire between awaits — a fully synchronous segment cannot be
     * interrupted — so this bounds AWAITED stalls and caps each step's damage; a
     * pure CPU tail is the host read API's own limit (no abort signal).
     *
     * @returns `{ value }` on success, `{ error }` with the reason on failure.
     */
    async function withBudget(label, budgetMs, run) {
        let timer = null;
        let timedOut = false;
        const timeout = new Error(`${label} exceeded ${budgetMs}ms`);
        try {
            const value = await Promise.race([
                run(),
                new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(timeout); }, budgetMs); }),
            ]);
            return { value, timedOut: false };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { error: message.slice(0, 160), timedOut };
        }
        finally {
            timer?.unref?.();
            clearTimeout(timer);
        }
    }
    /**
     * Wall-clock budget for one sweep step — strictly BELOW the 15s tick, so a
     * step ends before the next sweep is even attempted. The per-STEP record cap
     * bounds how many records are examined, but a single slow read inside the
     * step must not hold the tick: past this the step yields and the next tick
     * continues. Worst case is still budget + one read (a read already in
     * flight when the budget lapses is not abandoned mid-await).
     */
    const SWEEP_STEP_MS = 10000;
    /** Newest-first persisted corpus snapshot, taken once per process. */
    async function recoveryRecords() {
        if (recovery.records.length > 0 || recovery.done)
            return recovery.records;
        // Defence in depth: a second caller arriving while the cold list is in
        // flight shares it instead of paying the 20 s again. Today the sweep
        // already waits for the lane, so this memo has no load-bearing caller — it
        // is kept so a new caller cannot reintroduce the double list.
        if (recovery.recordsInFlight !== null)
            return recovery.recordsInFlight;
        recovery.recordsInFlight = readRecoveryRecords();
        return recovery.recordsInFlight;
    }
    async function readRecoveryRecords() {
        const query = ctx.get('sessionQuery');
        if (query === undefined || query === null || typeof query.listSessions !== 'function'
            || typeof query.readSession !== 'function') {
            // The Host exposes no corpus face: recovery is unavailable, and the page
            // says so instead of pretending a sweep is running.
            recovery.done = true;
            return [];
        }
        try {
            // The WHOLE corpus, no cap: listSessions orders by CREATED date, and the
            // conversations a restart interrupted are often OLD creations that have
            // been running for days — a newest-created cap silently walked past them
            // (measured on the real host: cap 300 queued ZERO candidates while an
            // mtime-ordered probe found 34 interrupted sessions in the same corpus).
            // The per-tick budget keeps the walk's cost bounded instead; completion
            // simply takes proportionally longer on a large corpus.
            const records = await query.listSessions();
            recovery.records = Array.isArray(records) ? records : [];
        }
        catch (error) {
            logger.warn(`conversation mode: recovery corpus read failed: ${String(error)}`);
            recovery.done = true;
        }
        finally {
            recovery.recordsInFlight = null;
        }
        return recovery.records;
    }
    /**
     * One budgeted recovery step. Runs OUTSIDE the tick callback (the reads are
     * async and replay-validate whole logs), never materializes more than
     * `wakeBatch` sessions per step, and stops entirely once the corpus is
     * covered or the policy is off.
     * @returns a progress snapshot for the status page.
     */
    /**
     * Boot fast lane: start the newest conversations before the log walk catches up.
     *
     * The walk below reads one whole log per record to prove which conversations
     * were interrupted. That is exact but it takes `WALK_READ_MS` per record, so on
     * a thousand-session host the first revival lands long after the operator gave
     * up. This lane needs no reads: it takes the newest REVIVE_BATCH MAIN,
     * unarchived, not-running conversations and hands them to the same
     * `wakeConversation` the manual button uses.
     *
     * It deliberately does NOT touch the recovery counters or queue: those belong
     * to the walk, whose progress model the page shows. Its result is reported
     * separately in `recovery.fastLane`, and anything it starts is put in
     * `recovery.bootRevived` so the walk never starts the same session twice.
     *
     * The trade is explicit and bounded: a conversation that ended cleanly right
     * before a restart may collect one extra continue. Newest-first is the
     * cheapest honest proxy for most likely to have been running.
     */
    async function bootFastLane() {
        if (superseded)
            return 0;
        // fastLaneDone is set when the lane FINISHES, not when it starts: set at
        // entry it made the next tick (15 s later) run the sweep while this lane
        // was still awaiting a cold listSessions, and the sweep listed the corpus
        // a second time — the very cost the shared snapshot exists to avoid. While
        // in flight, later ticks await laneInFlight instead of starting a sweep.
        const laneRun = laneBody();
        recovery.laneInFlight = laneRun;
        // Clear the in-flight marker when the lane settles, success or not: a
        // stuck cold list must not wedge the sweep forever (the walk budgets
        // that exact list at 20 s).
        laneRun.catch(() => { }).then(() => { if (recovery.laneInFlight === laneRun)
            recovery.laneInFlight = null; });
        return laneRun;
    }
    async function laneBody() {
        const current = config();
        if (current.bootFastLane !== true)
            return 0;
        if (!current.enabled || current.reviveWindowMin <= 0)
            return 0;
        if (Date.now() - bootAt > current.reviveWindowMin * 60000)
            return 0;
        // Share the walk's corpus snapshot instead of listing again: on the real
        // host (1062 records) a cold `listSessions` took longer than the 20 s list
        // budget, the lane gave up before writing its report, and the one feature
        // this PR ships for restarts never ran there (measured: fastLane null,
        // walk scanned 4). `recoveryRecords()` is the once-per-process read the
        // walk needs anyway — one cost, two consumers — and it has no budget, so
        // a slow first list delays the lane instead of killing it.
        const records = await recoveryRecords();
        // Re-check AFTER the await: dispose() can land while the cold list is
        // pending (a settings re-install does exactly that), and a retired lane
        // must not go on to resolve, select and nudge live sessions — that walked
        // the lane one member deeper than the surviving engine would (a reviewer
        // probe: disposed engine1 still select+followup'd after DISPOSE).
        if (superseded)
            return 0;
        if (records.length === 0)
            return 0;
        const archived = archivedSet();
        const newest = records
            .filter(record => typeof record?.header?.id === 'string' && record.header.id.length > 0)
            .filter(record => record.header?.origin !== 'subagent')
            .filter(record => record.live !== true)
            .filter(record => archived === undefined || !archived.has(record.header.id))
            .sort((left, right) => (right.header?.createdAt ?? 0) - (left.header?.createdAt ?? 0))
            .map(record => record.header.id)
            .filter(id => !recovery.bootRevived.has(id))
            .filter(id => !agentRunning(ctx.get('agents')?.get?.(id)))
            .slice(0, REVIVE_BATCH);
        recovery.fastLane = { considered: newest.length, started: 0, parked: 0, demoted: 0, skipped: 0 };
        const report = recovery.fastLane;
        if (newest.length === 0)
            return 0;
        // The wake pass only sees LIVE agents, so the batch is materialized first:
        // resolveAgent brings each conversation in (the same call the walk's
        // materialize step makes). A conversation that cannot be resolved is NOT
        // claimed, so the walk and the manual button can still reach it.
        const controller = ctx.get('sessionController');
        if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function')
            return 0;
        const resolved = new Set();
        for (const id of newest) {
            const answer = await withBudget('lane resolve', SWEEP_RESUME_MS, () => controller.resolveAgent(id));
            if (superseded)
                return 0;
            // `withBudget` folds a throw or a timeout into `{ error }` and leaves
            // `value` undefined, so the `found` check below already covers it; this
            // line is kept only to say so and to short-circuit before reading.
            if (answer.error !== undefined)
                continue;
            const found = answer.value;
            if (found === undefined || found === null || ('error' in found))
                continue;
            resolved.add(id);
        }
        // dispose() may have landed inside one of those resolves (each has its own
        // budget); a retired engine must not go on to select or nudge.
        if (superseded)
            return 0;
        if (resolved.size === 0)
            return 0;
        // The lane does NOT nudge on its own. It hands the batch to the wake pass,
        // which runs the full policy on each: a drained plan demotes or parks, a
        // user-cancelled or host-blocked turn is left alone, and only a healthy
        // plan gets a plain continue. (The first draft nudged directly and put
        // cancelled, blocked and drained conversations straight back on the
        // metered model.) The batch counts as boot-active without the log walk's
        // stamp — that is what makes the lane read-free — but the log still
        // decides cancelled/blocked.
        const pass = await wakeAllAbnormal({ only: resolved });
        report.started = pass.submitted ?? 0;
        report.parked = pass.parked ?? 0;
        report.demoted = pass.demoted ?? 0;
        report.skipped = pass.skipped ?? 0;
        if (report.started > 0) {
            logger.info(`conversation mode: boot fast lane: ${report.started} resumed, ${report.demoted} demoted, ${report.parked} parked, ${report.skipped} left alone`);
        }
        recovery.fastLaneDone = true;
        return report.started;
    }
    async function recoverySweep() {
        // A lane still in flight owns the corpus snapshot: a sweep that starts now
        // would list the corpus a second time (the cold list the lane is waiting
        // on). Every caller gets the wait, not only the tick.
        if (recovery.laneInFlight !== null)
            await withBudget('lane wait', CORPUS_LIST_MS, () => recovery.laneInFlight).catch(() => { });
        // A retired engine must stay retired: the boot lane chains the sweep on a
        // promise, and that promise can settle AFTER a settings re-install
        // disposed this engine. Without this gate the retired engine ran one
        // more sweep against whatever faces the NEW engine had been handed
        // (measured in the smoke: rec-b resumed by a disposed engine).
        if (superseded || recovery.done) {
            return { scanned: recovery.conversations, matched: recovery.queue.length, materialized: recovery.materialized, done: true, readFailures: recovery.readFailures, lastReadError: recovery.lastReadError, note: recovery.note };
        }
        // One sweep at a time: an overlapping sweep would double-resume the same
        // candidates and burn the retry budget in one tick (reviewer probe:
        // 22 materialized for 8 conversations).
        if (recovery.sweeping) {
            return { scanned: recovery.conversations, matched: recovery.queue.length, materialized: recovery.materialized, done: recovery.done, readFailures: recovery.readFailures, lastReadError: recovery.lastReadError, note: recovery.note };
        }
        recovery.sweeping = true;
        try {
            return await sweepStep();
        }
        finally {
            recovery.sweeping = false;
        }
    }
    async function sweepStep() {
        recovery.note = '';
        const snapshot = { scanned: recovery.conversations, matched: recovery.queue.length, materialized: recovery.materialized, done: recovery.done, readFailures: recovery.readFailures, lastReadError: recovery.lastReadError, note: recovery.note };
        // `superseded` needs no entry check here: dispose() sets `done` too, and
        // the materialize loop below carries its own live superseded gate.
        if (recovery.done)
            return snapshot;
        if (!config().enabled)
            return snapshot;
        const query = ctx.get('sessionQuery');
        if (query === undefined || query === null)
            return snapshot;
        const listed = await withBudget('corpus list', CORPUS_LIST_MS, () => recoveryRecords());
        if (listed.error !== undefined) {
            recovery.readFailures += 1;
            recovery.lastReadError = listed.error;
            logger.warn(`conversation mode: recovery corpus list failed: ${listed.error}`);
            return snapshot;
        }
        const records = listed.value;
        if (recovery.done)
            return snapshot;
        // The Host's archive gate, read once per step: every candidate below is
        // measured against it, and a stale copy would only cost a refused turn.
        const refused = archivedSet() ?? new Set();
        const budget = RECOVERY_SCAN_BUDGET;
        let scannedThisStep = 0;
        const stepStartedAt = Date.now();
        while (recovery.cursor < records.length && scannedThisStep < budget) {
            // The done/superseded check is the lifecycle boundary (dispose mid-step
            // must not keep pulling the corpus); the budget below is the normal
            // bound. T146 pins the composition (served-after-dispose = 0 with both
            // layers present); T146b alone pins this guard on fast-ish reads.
            if (recovery.done || superseded)
                break;
            if (Date.now() - stepStartedAt > SWEEP_STEP_MS) {
                recovery.note = `step yielded after ${scannedThisStep} records (budget)`;
                break;
            }
            const record = records[recovery.cursor];
            recovery.cursor += 1;
            scannedThisStep += 1;
            const id = record?.header?.id;
            if (typeof id !== 'string' || id.length === 0)
                continue;
            if (recovery.scanned.has(id))
                continue;
            recovery.scanned.add(id);
            // Subagent-owned sessions are governed through their parent's routing;
            // the controller's resume face refuses them and waking one directly
            // would bypass that governance. The marker is header.origin — the Host
            // documents that parentSession alone marks ORDINARY FORKS too, so only
            // origin==='subagent' classifies (dsh-session/src/types.ts:118-122).
            // They are runs, not conversations, so they never reach the counter.
            if (record.header?.origin === 'subagent')
                continue;
            // Live sessions belong to the ordinary passes (wake-all / restore
            // sweep) — the WAKE pass carries the boot revival for them, so the
            // walk skips live records as before.
            if (record.live === true)
                continue;
            // Claimed by the boot fast lane: started already, so neither read nor
            // enqueued here. (The list snapshot predates the lane, so the record
            // still reads as idle even though a turn is now in flight.)
            if (recovery.bootRevived.has(record.header.id))
                continue;
            recovery.conversations += 1;
            // Archived conversations are not revival targets: the Host hides them
            // behind the archive set (no compression is coupled to archiving), so an
            // archived conversation cannot have been "running when the process
            // died" — its last turn ended before the archive stopped it. Skip BEFORE
            // reading: the walk's budget must go to real targets, and a skipped
            // record costs nothing.
            if (refused.has(id))
                continue;
            // Proving that an old conversation was idle requires replaying its whole
            // log, which is exactly what made this walk crawl (measured on the live
            // host: 1062 records, one root conversation scanned in 25 minutes). There
            // is NO cheap stamp to prefilter on: `listSessions` records carry no
            // last-write time (verified against the host's SessionRecord type), so the
            // only honest bound is a ceiling on reads. The boot fast lane is what
            // gets the newest conversations moving without paying this cost at all.
            // Bounded: one enormous log used to freeze the whole sweep here.
            // Honest ceiling: stop replaying logs, and say so rather than spinning.
            if (recovery.reads >= WALK_MAX_READS) {
                recovery.note = `stopped after ${recovery.reads} logs (no cheap last-write stamp in the corpus)`;
                recovery.done = true;
                break;
            }
            recovery.reads += 1;
            const read = await readLogBounded(query, id, WALK_READ_MS);
            if (read.error !== undefined) {
                recovery.readFailures += 1;
                recovery.lastReadError = read.error;
                logger.warn(`conversation mode: recovery read failed for ${id}: ${read.error}`);
                // A budget timeout gets ONE retry (the stall may clear); anything
                // else — or a second timeout — is a counted, visible skip. The rewind
                // un-counts the conversation too: the retry re-classifies it and the
                // page's scanned must not overshoot.
                if (read.timedOut === true && (recovery.readRetries.get(id) ?? 0) < READ_RETRIES) {
                    recovery.readRetries.set(id, (recovery.readRetries.get(id) ?? 0) + 1);
                    recovery.scanned.delete(id);
                    recovery.conversations -= 1;
                    recovery.cursor -= 1;
                }
                continue;
            }
            const events = read.snapshot?.events ?? [];
            const demotion = openDemotionOfEvents(events);
            const turnState = lastTurnStateOfEvents(events);
            // THE USER'S CRITERION (2026-12-10): every conversation that was
            // active before the restart is in scope, not only ones whose last
            // turn errored. The exclusions guard the WHOLE candidacy — a record
            // carrying an open demotion episode is still materialized unless the
            // user cancelled it or the Host's own gate blocked it (a reviewer
            // probe: the demotion term bypassed both guards and spent a real
            // resume per boot).
            const suppressedByUser = lastTurnUserCancelled(events)
                || lastTurnEndKind(events) === 'blocked';
            const activeBefore = !suppressedByUser && activeBeforeRestart(events);
            const isCandidate = !suppressedByUser
                && (demotion !== null || turnState === 'stuck' || activeBefore);
            if (!isCandidate)
                continue;
            // No enqueue-dedup guard: `scanned.add(id)` above precedes every push
            // and the corpus snapshot is taken once per process, so an id can reach
            // this push exactly once. (A mutation deleting a dedup guard here kept
            // every assertion green — the definition of dead code, removed rather
            // than pinned.)
            recovery.queue.push({ id, demotion });
            // Adopt an orphaned episode into the in-memory map so the status page
            // shows it and the ordinary passes govern it from here on.
            if (demotion !== null) {
                // Adoption writes into a FRESH entry (see stateOf): an in-memory entry
                // cannot survive its own session's unload (session/disposed deletes
                // it) nor a Host restart, so no already-demoted guard and no stamp
                // reset are needed here either — same disposition as the seed path.
                const entry = stateOf(id);
                // No stamp reset is needed and none is written: the replayed record
                // carries no timestamp, and a FRESH entry is guaranteed — an in-memory
                // entry cannot survive its own session's unload (the engine's
                // `session/disposed` subscription deletes it) nor a Host restart (the
                // whole map dies with the process). One earlier review probe measured
                // a stale stamp surviving adoption, but its precondition — a map entry
                // outliving the agent's own disposal — contradicts that cleanup, so
                // the probe measured an impossible state. If a corpus face ever
                // reports `live:false` for a session still live HERE, revisit this.
                entry.originalRoute = {
                    provider: demotion.provider,
                    model: demotion.model,
                    ...demotion.reasoningEffort === undefined ? {} : { reasoningEffort: demotion.reasoningEffort },
                    // The fold carried the re-point flag; the adoption must honor it
                    // exactly like the seed path, or a re-pointed original loses its
                    // restore for every episode the recovery walk materializes.
                    ...(demotion.repointed === true ? { repointed: true } : {}),
                };
                entry.demotedTo = demotion.demotedTo ?? null;
                entry.demoted = true;
            }
        }
        snapshot.scanned = recovery.conversations;
        // No matched update here: the only mid-sweep consumer asserts scanned and
        // done, and the full return plus inspect() recompute matched fresh.
        // Materialize from the PERSISTENT QUEUE, paced: resolveAgent is a RESUME —
        // bursting a hundred of them is exactly what the gradual wake exists to
        // prevent. The queue survives across ticks, so candidates beyond this
        // step's cap wait for the next one instead of dying with the step (the
        // per-step-array draft lost 36 of 40 candidates on a restart-shaped
        // corpus — measured, then restructured).
        const controller = ctx.get('sessionController');
        const cap = Math.max(1, config().wakeBatch);
        // The cap counts ATTEMPTS, not successes: resolveAgent's refusals
        // (writer-held, subagent-owned, not-found) are real work crossing the
        // wire, and counting successes only let a failing stretch burst past
        // wakeBatch (measured: 10 refusals in one step at wakeBatch 5).
        let attemptsThisStep = 0;
        let materializedThisStep = 0;
        for (const item of recovery.queue) {
            if (attemptsThisStep >= cap)
                break;
            if (recovery.resumed.has(item.id))
                continue;
            if ((recovery.attempts.get(item.id) ?? 0) >= RECOVERY_MAX_ATTEMPTS)
                continue;
            if (!config().enabled || superseded)
                break;
            if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function')
                break;
            attemptsThisStep += 1;
            recovery.attempts.set(item.id, (recovery.attempts.get(item.id) ?? 0) + 1);
            // The resume re-reads the log through the host's replay — the very cost
            // the scan bounds — so it is bounded too, and a stuck resume releases
            // the sweep lock instead of freezing every later tick.
            const resumed = await withBudget('resume', SWEEP_RESUME_MS, () => controller.resolveAgent(item.id));
            if (resumed.error !== undefined) {
                logger.warn(`conversation mode: recovery resume failed for ${item.id}: ${resumed.error}`);
                continue;
            }
            const found = resumed.value;
            if (found !== undefined && found !== null && !('error' in found)) {
                recovery.resumed.add(item.id);
                recovery.materialized += 1;
                materializedThisStep += 1;
            }
            else {
                logger.warn(`conversation mode: recovery could not resume ${item.id}`);
            }
        }
        // Whatever materialized THIS step is now live — the ordinary wake pass
        // applies the configured rule to them (resume if the plan is healthy,
        // demote or park otherwise) with its own pacing. Gated per step: coupling
        // this to the lifetime counter skipped the pass on every later tick.
        if (materializedThisStep > 0) {
            try {
                await wakeAllAbnormal();
            }
            catch (error) {
                logger.warn(`conversation mode: recovery wake pass failed: ${String(error)}`);
            }
        }
        // Done only when the corpus is exhausted AND the queue is fully drained
        // (every candidate resumed or permanently failed) — computed AFTER this
        // step's materialization, so a step that finishes the work latches in that
        // step instead of one tick later.
        const queueSettled = recovery.queue.every(item => recovery.resumed.has(item.id) || (recovery.attempts.get(item.id) ?? 0) >= RECOVERY_MAX_ATTEMPTS);
        if (recovery.cursor >= records.length && queueSettled)
            recovery.done = true;
        return {
            scanned: recovery.conversations,
            matched: recovery.queue.length,
            materialized: recovery.materialized,
            done: recovery.done,
            readFailures: recovery.readFailures,
            lastReadError: recovery.lastReadError,
            note: recovery.note,
        };
    }
    /** Re-arm the paced wake loop. */
    function armWake() {
        // Idempotent per interval, not forever: the configured interval can change
        // between parks, and a timer armed for the OLD interval would delay every
        // newly parked conversation by it. Re-arm whenever the interval differs.
        // The interval travels beside the handle (a host timer handle is opaque,
        // and a test double may be a plain number).
        const current = config();
        if (wakeTimer !== null && wakeInterval === current.wakeIntervalMs)
            return;
        if (wakeTimer !== null)
            clearTimeout(wakeTimer);
        wakeInterval = current.wakeIntervalMs;
        wakeTimer = setTimeout(() => { void wakeTick(); }, current.wakeIntervalMs);
        wakeTimer?.unref?.();
    }
    /**
     * Decide what a failed turn means.
     * @param sessionId - session whose turn failed.
     * @param failure - structured failure from the turn end reason.
     */
    async function handleFailure(sessionId, failure) {
        if (superseded)
            return;
        const current = config();
        if (!current.enabled)
            return;
        const code = String(failure?.code ?? '').toUpperCase();
        const message = String(failure?.message ?? '');
        const quota = code === 'QUOTA' || code === 'ACCOUNT_QUOTA'
            || /quota|credit|plan|套餐|额度|上限/i.test(message);
        const rateLimited = code === 'RATE_LIMIT'
            || /rate[ _-]?limit|too many requests|429/i.test(message);
        if (!quota && !rateLimited)
            return;
        const entry = stateOf(sessionId);
        if (!quota && rateLimited) {
            // Backoff, not a fixed cadence: a storm slows itself down.
            park(sessionId, Date.now() + nextRateLimitDelay(sessionId, current.wakeIntervalMs), 'rate limited');
            armWake();
            return;
        }
        // The mode and lane are read per CONVERSATION: a profile with
        // modelClasses that exclude this session's route must not govern it —
        // the resolution falls through to the next match (or the all-day lane).
        const schedule = currentSchedule(agentRoute(sessionId));
        if (schedule.mode === 'pause') {
            const until = quota
                ? await nextResetAt(schedule.buckets)
                : Date.now() + current.wakeIntervalMs;
            if (superseded)
                return;
            park(sessionId, until, quota ? 'plan exhausted' : 'rate limited');
            armWake();
            return;
        }
        // fallback: step down the lane; when it is exhausted, park until the plan
        // comes back so the conversation is not left silently dead.
        // The await above can span a dispose: a retired engine must neither step
        // the lane down nor nudge (same rule as the pause branch before it).
        if (superseded)
            return;
        // A cold engine must not walk the lane ignoring the row's stored target:
        // the first failure after a restart adopts the durable override (and any
        // open episode) exactly once, the same guard seedFromRecords uses, so a
        // hot path pays one log fold per session per process at most.
        if (sessions.get(sessionId)?.seedChecked !== true)
            seedFromRecords();
        const moved = quota ? demote(sessionId, entry, schedule.lane) : false;
        if (moved) {
            // When the goal loop was re-armed it queues its own round; a nudge here
            // would be a second user message and a second turn for the same failure.
            if (moved !== 'reararmed') {
                sendInto(sessionId, current.resumeText.length > 0 ? current.resumeText : 'Continuing on a backup model.');
            }
            return;
        }
        // Lane exhausted. A QUOTA wait must never be given a fabricated deadline:
        // a drained plan with no known reset has to stay parked until plan health
        // is OBSERVED (or the wait ceiling), or the release would restore onto the
        // still-drained plan and claim it came back. Only a plain rate-limit wait
        // gets the computed backoff — and it must not inflate the rate-limit
        // streak, which is what a quota park used to do here.
        if (quota) {
            const exhaustedUntil = await nextResetAt(currentSchedule(agentRoute(sessionId)).buckets);
            if (superseded)
                return;
            park(sessionId, exhaustedUntil, 'backup models exhausted');
        }
        else {
            park(sessionId, Date.now() + nextRateLimitDelay(sessionId, current.wakeIntervalMs), 'rate limited');
        }
        armWake();
    }
    // ---- wiring -------------------------------------------------------------
    ctx.inject(['agents'], (scopedAgents) => {
        const agents = scopedAgents.get('agents');
        if (agents === undefined || agents === null)
            return;
        // The goal's armed flag is process-local; both signals are watched so the
        // memory tracks it without polling. Owned by this installation's context so
        // dispose() removes it.
        ctx.effect(() => subscribe('goal/activation-changed', ({ sessionId }) => rememberGoalArmed(sessionId)));
        // Observe every committed session event: turn failures drive the policy,
        // and a recovered plan is noticed without polling the whole corpus.
        // The reaction must NOT run inside the observer callback.
        //
        // `Session.commit()` holds `entry.appending = true` for the whole
        // `session/event` dispatch (dsh-session/src/index.ts:975-988) and
        // `append()` throws "session append cannot reenter while another append
        // is being published" (:960-962). Everything this engine does to act on a
        // failure — `agent.model.select()` (a `model/selection` append) and
        // `agent.followup()` (an `agent/inbox/spliced` append) — is an append, so
        // running it synchronously here would throw on every real host and leave
        // the engine inert while logging a plausible-looking warning.
        //
        // Defer one macrotask: the tick queue drains after commit returns, so the
        // guard is released by the time the policy runs.
        const pending = [];
        let flushScheduled = false;
        const flushPending = () => {
            flushScheduled = false;
            const batch = pending.splice(0, pending.length);
            for (const item of batch) {
                // `void` alone would leak a rejection: handleFailure is async, so the
                // failure surfaces on its promise, not in this try/catch.
                Promise.resolve(handleFailure(item.sessionId, item.failure)).catch((error) => {
                    logger.warn(`conversation mode: deferred policy failed: ${String(error)}`);
                });
            }
        };
        ctx.effect(() => subscribe('session/event', (session, event) => {
            // The goal's armed flag rides the same stream, so no second listener.
            try {
                watchGoal(session, event);
            }
            catch (error) {
                void error;
            }
            if (event?.type === 'turn/start') {
                try {
                    noteTurnStarted(session.id);
                }
                catch (error) {
                    void error;
                }
            }
            // The boot lane's claim is only "a nudge is in flight": once the turn
            // lands the conversation is ordinary again and the operator's wake-all
            // must reach it if it goes stuck later. Without this the claim was a
            // lifetime ban for the whole process (a reviewer probe).
            if (event?.type === 'turn/end') {
                try {
                    recovery.bootRevived.delete(session.id);
                }
                catch (error) {
                    void error;
                }
            }
            // A Stop is the operator's answer, not a failure: the goal must not come
            // back on the next switch. The engine already reads that signal this way
            // for wake-all (lastTurnUserCancelled); a memory that outlived it would
            // arm a goal the operator just stopped.
            if (event?.type === 'turn/end') {
                try {
                    if (isUserStop(event.data?.reason)) {
                        forgetGoalArmed(session.id);
                        // A Stop inside the 3 s window must not be followed by the
                        // provisional nudge: the operator stopped, so nothing is owed.
                        noteTurnStarted(session.id);
                    }
                }
                catch (error) {
                    void error;
                }
            }
            try {
                if (event?.type !== 'turn/end')
                    return;
                const reason = event.data?.reason;
                if (reason?.kind !== 'error') {
                    // A turn got through: the retry backoff starts over, so the first
                    // failure after a healthy stretch is prompt again. Synchronous and
                    // append-free, so this stays clear of the host's commit guard.
                    clearStreak(session.id);
                    return;
                }
                pending.push({ sessionId: session.id, failure: reason.error });
                if (flushScheduled)
                    return;
                flushScheduled = true;
                const timer = setTimeout(flushPending, 0);
                timer?.unref?.();
            }
            catch (error) {
                logger.warn(`conversation mode: event handling failed: ${String(error)}`);
            }
        }), 'conversationMode.sessionEvents');
        // Periodic sweep: a plan that comes back while nothing is failing must
        // still wake the parked conversations.
        tickTimer = setInterval(() => {
            try {
                const current = config();
                if (!current.enabled) {
                    // The policy is off: no episode is being governed, so close any open
                    // one durably. Leaving it open would let a later re-enable replay a
                    // stale route over whatever the user chose in the meantime.
                    //
                    // ONLY for LIVE sessions: a recovery-adopted episode whose session
                    // is still unloaded has no live route to protect — clearing it here
                    // wrote no durable retire (retireRecord needs the agent) and left
                    // the conversation on the metered model with NO row and NO record,
                    // permanently. The adopted entry survives the toggle; its durable
                    // record stays authoritative, and the ordinary passes govern it on
                    // re-enable.
                    for (const [id, entry] of [...sessions.entries()]) {
                        if (!entry.demoted)
                            continue;
                        const liveAgent = ctx.get('agents')?.get?.(id);
                        if (liveAgent === undefined || liveAgent === null)
                            continue;
                        // Retire once, then stop tracking: without clearing the flag the
                        // 15 s tick would append another retired record for every open
                        // episode, forever, while the policy stayed off.
                        retireRecord(id);
                        entry.demoted = false;
                        entry.demotedSince = null;
                        entry.userMoved = false;
                        entry.originalRoute = null;
                        entry.demotedTo = null;
                    }
                    return;
                }
                // Restore demoted-but-not-parked conversations first; that is the
                // normal path, not an edge case.
                void restoreSweep().catch((error) => {
                    logger.warn(`conversation mode: restore sweep failed: ${String(error)}`);
                });
                // Then the restart-recovery walk, a bounded batch per tick until the
                // corpus is covered.
                // The fast lane goes FIRST and is awaited: it must claim the newest
                // conversations before the walk classifies them, or the two race on
                // the same idle session and each send it a continue.
                const sweep = () => recoverySweep().catch((error) => {
                    logger.warn(`conversation mode: recovery sweep failed: ${String(error)}`);
                });
                if (recovery.fastLaneDone) {
                    // lane already ran (or is off): the walk starts at once, as before
                    void sweep();
                }
                else if (recovery.laneInFlight !== null) {
                    // the lane is still running (a cold list can outlast a tick): wait
                    void recovery.laneInFlight.catch(() => { }).then(sweep);
                }
                else {
                    void bootFastLane()
                        .catch((error) => {
                        logger.warn(`conversation mode: boot fast lane failed: ${String(error)}`);
                    })
                        .then(sweep);
                }
                // Drive the wake pass EVERY tick for the whole REVIVAL PERIOD: the
                // walk's own materialization gate buys one pass per unloaded
                // candidate, and `recovery.done` only says the CORPUS was walked —
                // not that every boot-active conversation has had its turn at the
                // wakeBatch=few budget. Gating on `done` therefore starved the
                // remainder (measured 1-of-3 at the shipped wakeBatch=1). The
                // period is bounded: once a full window of uptime has passed, the
                // restart is ancient history and the pass stops running.
                const inRevivalPeriod = current.reviveWindowMin > 0
                    && Date.now() - bootAt <= current.reviveWindowMin * 60000;
                // The DRIVE is bounded by the revival period alone — NOT by
                // `recovery.done`. Tying it to the walk reintroduced a full unfiltered
                // pass on the tick that latched `done` (a reviewer caught the OR), and
                // the walk's own materialization hook already runs the full rule for
                // whatever it revived. This pass is ALWAYS boot-revival-only, so a
                // stuck conversation is never re-nudged every tick.
                if (inRevivalPeriod) {
                    void wakeAllAbnormal({ bootRevivalOnly: true }).catch((error) => {
                        logger.warn(`conversation mode: boot-revival wake pass failed: ${String(error)}`);
                    });
                }
                // Schedule shift: the policy is derived from the lane in force, so a
                // boundary between schedule periods changes the policy. Compare the
                // (schedule, resolved lane) key with the last tick's and recompute the
                // idle conversations ONCE per change — recomputing under the same key
                // would re-release and re-park on every tick (never idempotent).
                const shiftKey = scheduleShiftKey();
                // Latch FIRST: the recompute awaits (the observed plan reset), and a
                // settings write landing inside that await would make a post-pass latch
                // record the NEW key — silently swallowing THIS boundary's recompute,
                // whose pass just ran against the OLD one. The key itself does not
                // change during the pass (recomputeSchedule only moves conversations),
                // so the pre-await reading is the one that describes it. The
                // `profile` guard inside keeps a stale tick inert.
                const changed = lastScheduleKey !== null && shiftKey !== lastScheduleKey;
                lastScheduleKey = shiftKey;
                if (changed) {
                    void recomputeSchedule({ profile: shiftKey }).catch((error) => {
                        logger.warn(`conversation mode: schedule-shift recompute failed: ${String(error)}`);
                    });
                }
                if (waiting.size > 0)
                    armWake();
            }
            catch (error) {
                logger.warn(`conversation mode: wake sweep failed: ${String(error)}`);
            }
        }, TICK_MS);
        tickTimer.unref?.();
        ctx.effect(() => () => {
            if (tickTimer !== null)
                clearInterval(tickTimer);
            if (wakeTimer !== null)
                clearTimeout(wakeTimer);
            tickTimer = null;
            wakeTimer = null;
            waiting.clear();
        }, 'conversationMode.timers');
        logger.info('conversation mode: engine installed');
    });
    // No subagent routing is published here, and that is deliberate: see the
    // note above the failure pipeline. The host's `allowedModels` is a
    // membership allowlist consulted only for an explicit selection, so no
    // ordering of it could make dispatch follow the lane, and writing it could
    // displace the operator's own first-wins list.
    //
    // `session/disposed` is its own event; retained bookkeeping for a gone
    // session is a leak on a long-lived host.
    ctx.effect(() => subscribe('session/disposed', (session) => {
        forgetGoalArmed(session?.id);
        try {
            const id = session?.id;
            if (typeof id !== 'string')
                return;
            sessions.delete(id);
            rateLimitStreak.delete(id);
            waiting.delete(id);
        }
        catch (error) {
            logger.warn(`conversation mode: dispose cleanup failed: ${String(error)}`);
        }
    }), 'conversationMode.sessionDisposed');
    /**
     * Classify one session's last turn from its own log.
     *
     * The Host appends `turn/start` when a turn OPENS, so a turn that is still
     * running is the one with no `turn/end` — that is "busy", never "stuck".
     * A turn that was cut off is closed on the next read with
     * `interruptedTurnClosers`, whose reason kind is `interrupted`. So the
     * markers are the opposite of the obvious guess:
     *
     *   no `turn/end`            -> 'running': for a LIVE session this means
     *                               the turn may be orphaned (the Host died
     *                               mid-turn) — the wake pass discriminates
     *                               with the agent's live status; for a
     *                               persisted log, readSession's balancing
     *                               closes it as `interrupted` instead.
     *   kind === 'interrupted'   -> the conversation was cut off: wake it
     *   kind === 'error'         -> the turn failed: wake it
     *   kind === 'aborted'       -> sub-cause-dependent: a deliberate USER
     *                               cancel (or legacy / sub-cause-less) leaves
     *                               it alone; a supervisor-stop dispose is the
     *                               restart-interrupted shape and is revived by
     *                               the boot-revival fold (lastTurnUserCancelled)
     *   kind === 'completed'     -> it finished cleanly
     *
     * @returns `'running' | 'stuck' | 'done'`, or `null` when the log says nothing.
     */
    function lastTurnState(session) {
        return lastTurnStateOfEvents(session === undefined || session === null
            ? []
            : eventsOf(session));
    }
    /** True when a turn ended because the operator stopped it (not a failure). */
    function isUserStop(reason) {
        if (reason === undefined || reason === null || reason.kind !== 'aborted')
            return false;
        const cause = reason.reason?.kind;
        return cause === 'user' || cause === 'legacy' || cause === undefined;
    }
    /**
     * Was the session's LAST turn cancelled BY THE USER? The Host writes
     * `turn/end{kind:'aborted', reason:{kind:'disposed'}}` on a supervisor
     * stop — the restart-interrupted shape this revival exists for — while a
     * deliberate user cancel is `reason:{kind:'user'}` (or the legacy /
     * sub-cause-less form). A live-corpus census (two independent rounds)
     * measured `disposed` as the overwhelming majority of aborted turns and
     * `user` as a small minority — the exact digits differ with the slice, so
     * the code keys on the cause, not on a count.
     */
    function lastTurnUserCancelled(events) {
        let open = false;
        let endReason = null;
        for (const event of events) {
            if (event?.type === 'turn/start') {
                open = true;
                endReason = null;
                continue;
            }
            if (event?.type === 'turn/end') {
                open = false;
                endReason = event.data?.reason ?? null;
            }
        }
        if (open)
            return false;
        return isUserStop(endReason);
    }
    /**
     * The turn-state fold over a plain event array — shared by the live-session
     * path and the persisted-log path (a recovery scan reads a snapshot, not a
     * live Session, and both must judge identically or a restart changes the
     * policy's answer).
     * @param events - ordered session events.
     * @returns `'running' | 'stuck' | 'done' | null`.
     */
    function lastTurnStateOfEvents(events) {
        let open = false;
        let endReason = null;
        for (const event of events) {
            if (event?.type === 'turn/start') {
                open = true;
                endReason = null;
                continue;
            }
            if (event?.type === 'turn/end') {
                open = false;
                endReason = event.data?.reason ?? null;
            }
        }
        if (open)
            return 'running';
        if (endReason === null)
            return null;
        if (endReason.kind === 'interrupted' || endReason.kind === 'error')
            return 'stuck';
        // max-tokens: the turn ended because a step hit its output-token
        // ceiling — the work was TRUNCATED, not finished. Same class as
        // interrupted. (`blocked` stays 'done': it is the host's own gate
        // refusing to run — archived-session / goal-round limits — and
        // reviving would only fight the gate again.)
        if (endReason.kind === 'max-tokens')
            return 'stuck';
        return 'done';
    }
    /**
     * The events of a live Session, in sequence order (a snapshot path passes
     * its own array instead).
     * @param session - live Session.
     * @returns the events.
     */
    function eventsOf(session) {
        const events = [];
        scanSession(session, (event) => { events.push(event); });
        return events;
    }
    /**
     * Run the configured rule, once, over every conversation whose last turn did
     * not finish cleanly.
     *
     * The rule is whatever the settings say — never a third behaviour: a drained
     * watched plan either steps the conversation down the lane or parks it, and a
     * conversation whose plan is fine is simply resumed.
     *
     * @returns what it considered and what it did with each.
     */
    /**
     * Run the configured rule over the abnormal conversations.
     *
     * @param options - `bootRevivalOnly` restricts the pass to the boot-revival
     *   criterion (pre-restart activity). The every-tick revival drive uses it:
     *   a full pass every 15s would re-nudge an already-handled STUCK
     *   conversation once per tick for the whole revive window (a reviewer
     *   probe measured 21 followups in 20 ticks under the "watch nothing"
     *   setting), while a boot-active one is protected by `bootRevived`.
     */
    async function wakeAllAbnormal(options) {
        // A retired engine must stay retired: this pass awaits plan state and
        // resolves agents, so a dispose can land mid-pass.
        if (superseded)
            return { enabled: false, live: 0, considered: 0, submitted: 0, demoted: 0, parked: 0, skipped: 0, failed: 0 };
        const bootRevivalOnly = options?.bootRevivalOnly === true;
        // The boot fast lane hands its batch here instead of nudging itself, so
        // every policy rule below (drained -> demote/park, cancelled/blocked ->
        // skip) still applies. `only` restricts the pass to that batch; those ids
        // count as boot-active WITHOUT the log walk's stamp, which is what makes
        // the lane read-free — but the log still decides cancelled/blocked.
        const only = options?.only instanceof Set ? options.only : null;
        const current = config();
        const summary = { enabled: current.enabled, live: 0, considered: 0, submitted: 0, demoted: 0, parked: 0, skipped: 0, failed: 0 };
        if (!current.enabled)
            return summary;
        // OPERATOR-TRIGGERED RELEASE: a conversation that is already on the backup
        // (episode open) and parked is NOT waiting for anything — the drained plan
        // does not govern it. The automatic tick deliberately holds such waiters
        // (a release could land on a still-drained plan), but an explicit wake-all
        // is the operator saying "come back now", so it releases them first.
        // The lane's batch pass is NOT an operator release: `only` is set, so the
        // parked-release block below (which walks the WHOLE parked set) must not
        // run — it would un-park conversations outside the batch (measured by a
        // reviewer: 5 parked, batch of 1, all 5 nudged).
        // ONLY the operator's explicit "wake everything" releases parked
        // conversations. The automatic paths used to fall through to the release
        // block because they pass no `only` (the sweep's wake pass nudged a parked
        // conversation and re-parked it in the same pass — a reviewer probe). An
        // explicit flag beats "no other option set": it cannot be reached by
        // accident from a new automatic caller.
        const operatorRelease = options?.operator === true;
        // ONE budget for every policy ACTION in this pass — a plain continue, a
        // demote, a park, a parked release — not only for the continue. Declared
        // before the release block because that block acts too (measured: 8
        // parked released at wakeBatch 1). Whatever does not fit stays UNMARKED
        // so the next tick picks it up.
        let resumesLeft = Math.max(1, current.wakeBatch);
        if (operatorRelease && current.mode === 'fallback') {
            // The operator asked for "wake everything": in fallback mode a parked
            // conversation is un-parked and resumed ON ITS CURRENT ROUTE. It is
            // deliberately NOT restored to the original model — the original is the
            // drained plan, and restoring here would walk it straight back onto the
            // model that just refused. The automatic tick keeps its own (reviewed)
            // hold semantics; this is the explicit override.
            const refusedParked = archivedSet();
            for (const waitingId of [...waiting.keys()]) {
                // An archived conversation is refused by the Host's gate; waking it
                // here would write a `blocked` turn and count it as submitted. It
                // must not spend the budget either, or a parked archive starves the
                // live ones of this call's one slot.
                if (refusedParked !== undefined && refusedParked.has(waitingId)) {
                    waiting.delete(waitingId);
                    summary.archivedHold = (summary.archivedHold ?? 0) + 1;
                    continue;
                }
                if (resumesLeft <= 0)
                    break;
                resumesLeft -= 1;
                const parked = waiting.get(waitingId);
                waiting.delete(waitingId);
                // A subagent is governed through its parent's routing — the same rule
                // the corpus face applies. Releasing one here spliced a continue into a
                // RUN: the backup-model wave was all sessions whose birth (a parent
                // creating the subagent) predates the splice by seconds. MUT:ghost-subagent-release
                if (ctx.get('agents')?.get?.(waitingId)?.session?.header?.origin === 'subagent') {
                    continue;
                }
                if (parked !== undefined)
                    parked.entry.pausedReason = null;
                // Arm HERE: the release spends the pass budget, so the stuck loop
                // below has no budget left to reach this conversation (at wakeBatch 1
                // it never does). A released park is a carry-on all the same.
                if (sendInto(waitingId, current.resumeText.length > 0
                    ? current.resumeText
                    : 'Continuing on a backup model.')) {
                    summary.submitted += 1;
                    armGoalAfterRestart(waitingId);
                }
                else {
                    // The release did not carry on: no turn, so no turn/end — the claim
                    // would outlive the attempt and hide the conversation from later
                    // wake-alls (same shape as the demote branch).
                    recovery.bootRevived.delete(waitingId);
                }
            }
        }
        const agents = ctx.get('agents');
        if (agents === undefined || agents === null || typeof agents.list !== 'function')
            return summary;
        let list = [];
        try {
            list = agents.list() ?? [];
        }
        catch {
            return summary;
        }
        // One plan read for the whole pass, not one per session.
        let drained = false;
        if (currentScheduleFor(null).buckets.length > 0) {
            try {
                const state = await planState();
                if (state !== undefined) {
                    drained = currentScheduleFor(null).buckets.some((bucket) => {
                        const window = readPlanWindow(state, bucket);
                        return window !== undefined && windowDrained(window);
                    });
                }
            }
            catch (error) {
                logger.warn(`conversation mode: wake-all plan read failed: ${String(error)}`);
            }
        }
        if (superseded)
            return summary;
        summary.live = list.length;
        // `resumesLeft` (the pass budget) was declared before the parked-release
        // block above; the remaining sessions are picked up by the next tick.
        // The Host's archive gate, read once: a nudge into an archived
        // conversation is refused in the same millisecond, so holding these back
        // is the difference between "submitted" and "actually working".
        const refused = archivedSet();
        for (const agent of list) {
            const session = agent?.session;
            const id = session?.id;
            if (typeof id !== 'string')
                continue;
            if (waiting.has(id)) {
                summary.skipped += 1;
                continue;
            }
            // SUBAGENTS: governed through their parent's routing; a direct continue
            // here bypasses the parent and spends quota on a run, not a talk.
            if (session?.header?.origin === 'subagent') {
                summary.skipped += 1;
                continue;
            }
            // EMPTY SHELLS: a session with NO turn boundary has nothing to resume.
            // Waking one only mints an untitled conversation whose sole content is
            // this continue — measured: the lane batch carried untitled drafts and
            // the boot revival pass turned each into exactly such a ghost
            // (bootActive's inLaneBatch arm fired with zero activity). MUT:ghost-empty-skip
            const passEvents = eventsOf(session);
            const hasTurn = Array.isArray(passEvents)
                && passEvents.some((e) => e?.type === 'turn/start' || e?.type === 'turn/end');
            if (!hasTurn) {
                summary.skipped += 1;
                continue;
            }
            if (refused !== undefined && refused.has(id)) {
                summary.archivedHold = (summary.archivedHold ?? 0) + 1;
                summary.skipped += 1;
                continue;
            }
            // Judge the LAST TURN, not the wire: a log ending inside an open turn
            // reads as 'running', but an OPEN turn on an agent that is NOT actively
            // streaming is an ORPHANED turn — the Host process died (or was
            // restarted) mid-turn, and the conversation has been dead ever since.
            // Measured on a real restarted host: dozens of interrupted conversations
            // all sat in exactly this shape (open turn, idle agent) while both the
            // wake pass and the recovery walk reported zero candidates. An agent
            // that IS running is genuinely streaming and must not be nudged.
            const turnState = lastTurnState(session);
            const orphanedOpenTurn = turnState === 'running' && !agentRunning(agent);
            // A conversation the boot lane already handled is left alone WHILE its
            // nudge is in flight (it looks like an orphaned open turn until the turn
            // lands, and a second nudge would double it). The entry is cleared on
            // `turn/end` (the session/event subscription), so this is not a lifetime ban: once the
            // conversation has run again it is an ordinary one and the operator's
            // explicit wake-all reaches it (base semantics).
            if (recovery.bootRevived.has(id)) {
                summary.skipped += 1;
                continue;
            }
            // THE USER'S CRITERION (2026-12-10): every conversation that was
            // active before the restart is in scope, not only ones whose last
            // turn errored. LAST TURN WINS: an earlier user-cancelled (aborted)
            // turn does not exclude a conversation the user kept using afterwards —
            // the most recent activity defines the state. A cleanly-ended turn whose LAST ACTIVITY happened
            // within the revive window before process start was interrupted by
            // the restart — same governance as a stuck conversation: the policy
            // split below decides resume vs demote vs park (a drained plan must
            // NOT get a plain resume onto the metered model).
            // Anything the boot fast lane already started is off limits to the walk,
            // for EVERY classification, not only bootActive: a session the lane just
            // nudged looks like an orphaned open turn until its turn lands, and the
            // walk would send it a second continue.
            // A lane batch member is boot-active on the lane's say-so; the log
            // still decides cancelled/blocked (the user's own stops win).
            const inLaneBatch = only !== null && only.has(id);
            if (only !== null && !inLaneBatch) {
                summary.skipped += 1;
                continue;
            }
            const bootActive = !agentRunning(agent)
                && !lastTurnUserCancelled(eventsOf(session))
                && lastTurnEndKind(eventsOf(session)) !== 'blocked'
                && (inLaneBatch || activeBeforeRestart(eventsOf(session)));
            const isStuck = turnState === 'stuck' || orphanedOpenTurn || bootActive;
            // Boot-revival-only passes ignore the stuck fold entirely: those
            // conversations belong to the ordinary passes (the recovery tick and
            // the materialize follow-up), which are paced.
            if (bootRevivalOnly && !bootActive) {
                summary.skipped += 1;
                continue;
            }
            if (!isStuck) {
                // An aborted or completed conversation outside the window was
                // cancelled or finished on purpose — no nudge.
                summary.skipped += 1;
                continue;
            }
            // BOOT REVIVAL MUST NOT RE-PARK A CONVERSATION THAT IS ALREADY SERVED:
            // the revival pass finds a pre-restart-active conversation, sees the
            // plan drained, and would push it through demote-or-park — but if it is
            // ALREADY on the backup (episode open), there is nothing to do and
            // parking it is what left eleven conversations stuck on 「等待套餐」 in
            // fallback mode, the opposite of what that mode promises.
            // The skip is for a conversation that is merely PRE-RESTART-ACTIVE, not
            // for one that is genuinely broken: an orphaned open turn or a stuck
            // turn means the conversation died mid-turn, and `bootActive` is only
            // one of the three ways to be stuck. Skipping those left a metered
            // backup session silently unreachable - no turn was opened, so no
            // `turn/end` would ever change its classification, and the operator's
            // explicit wake-all hit this same line (reviewer probe, head vs base).
            // The claim is not recorded either: this branch never nudges, so no
            // turn will ever land to clear it (r18 S1).
            const genuinelyStuck = orphanedOpenTurn || turnState === 'stuck';
            if (bootActive && !genuinelyStuck && stateOf(id).demoted) {
                summary.skipped += 1;
                continue;
            }
            summary.considered += 1;
            const entry = stateOf(id);
            try {
                if (!drained) {
                    // Nothing is exhausted, so the only thing wrong is that the turn
                    // never continued.
                    if (resumesLeft <= 0) {
                        // Budget deferral: the session stays UNMARKED, so a later pass
                        // still revives it (a reviewer probe proved marking before the
                        // budget starves sessions 2..N forever at the shipped
                        // wakeBatch=1 — the exact failure the revival exists to prevent).
                        summary.skipped += 1;
                        continue;
                    }
                    // The marker lands when the followup is ACCEPTED BY THE AGENT
                    // (queued, not declined) — a later pass that drops a stale nudge
                    // is a fault path, not the normal one.
                    const sent = sendInto(id, current.resumeText.length > 0 ? current.resumeText : 'Continuing.');
                    // Mark a boot-active conversation HANDLED on two outcomes only:
                    // (a) the send was accepted — the nudge is queued; (b) the send was
                    // declined BY OUR OWN PENDING NUDGE — the conversation is already
                    // being handled. A throw or any other decline leaves it unmarked,
                    // so a later pass retries (a followup throw marking it handled
                    // would permanently abandon the conversation — a reviewer probe
                    // measured followed=0 forever after).
                    const declinedByPending = (() => {
                        const pending = ourPendingNudges(agent);
                        return pending.known && pending.messages.length > 0;
                    })();
                    if (sent) {
                        summary.submitted += 1;
                        resumesLeft -= 1;
                        armGoalAfterRestart(id);
                    }
                    else if (!declinedByPending) {
                        summary.skipped += 1;
                    }
                    if (bootActive && (sent || declinedByPending))
                        recovery.bootRevived.add(id);
                    continue;
                }
                // Every branch below is a policy action and shares the pass budget.
                if (resumesLeft <= 0) {
                    // Budget deferral: stay UNMARKED so a later pass still acts.
                    summary.skipped += 1;
                    continue;
                }
                resumesLeft -= 1;
                if (current.mode === 'pause') {
                    const pauseUntil = await nextResetAt(currentScheduleFor(null).buckets);
                    if (superseded)
                        return summary;
                    park(id, pauseUntil, 'plan exhausted');
                    armWake();
                    summary.parked += 1;
                    if (bootActive)
                        recovery.bootRevived.add(id);
                    continue;
                }
                // fallback: step down the lane when there is somewhere to go, otherwise
                // hold the conversation until the plan reports healthy.
                const moved = demote(id, entry, current.lane, true);
                if (moved) {
                    // The demote itself is durable and has already switched the model —
                    // the conversation IS handled either way. The mark fires here
                    // unconditionally: gating it on the followup send let a declined
                    // send (our nudge already queued) re-demotion-walk the fallback
                    // lane one member per tick and flip the durable record to a deeper
                    // backup than the backups ever failing (measured by a reviewer
                    // with a 2-deep lane: backup/m1 → backup/m2 → parked in ~30s).
                    if (bootActive)
                        recovery.bootRevived.add(id);
                    // Same rule as the other switch paths: a re-armed goal carries the
                    // conversation itself.
                    if (moved !== 'reararmed') {
                        const sent = sendInto(id, current.resumeText.length > 0 ? current.resumeText : 'Continuing on a backup model.');
                        if (sent) {
                            // The backup route is a carry-on: re-arm the goal. demote() own
                            // re-arm rides the process-local `armedMemory`, which is EMPTY
                            // after a restart — so a conversation demoted by the boot pass
                            // got the backup route and a nudge but kept its goal at
                            // "waiting to resume" (a reviewer probe).
                            armGoalAfterRestart(id);
                        }
                        if (!sent) {
                            summary.skipped += 1;
                            // The demote is durable, but the conversation was NOT carried on: a foreign plugin queued continue blocked ours, or the agent threw. No turn will open, so no turn/end will ever clear the claim — and the operator wake-all would skip it forever (a reviewer probe: demoted, zero turns, claimed). Release the claim unless OUR nudge is the one pending (that case is handled: it fires as the next turn).
                            const pending = ourPendingNudges(agent);
                            if (!(pending.known && pending.messages.length > 0))
                                recovery.bootRevived.delete(id);
                        }
                    }
                    summary.demoted += 1;
                    continue;
                }
                const drainUntil = await nextResetAt(currentScheduleFor(null).buckets);
                if (superseded)
                    return summary;
                park(id, drainUntil, 'backup models exhausted');
                armWake();
                if (bootActive)
                    recovery.bootRevived.add(id);
                summary.parked += 1;
            }
            catch (error) {
                summary.failed += 1;
                logger.warn(`conversation mode: wake-all could not act on ${id}: ${String(error)}`);
            }
        }
        return summary;
    }
    /**
     * The model menu row's own surface: turn a session's fallback episode on,
     * off, or point its original route somewhere else.
     *
     * on:true   — demote NOW onto the lane the policy would use at this minute
     *             (the resolved lane, schedules included), recording the route
     *             given as the original (default: wherever the session sits).
     *             This is the manual twin of the quota demote, not a new rule:
     *             it reuses demote(), so the durable record, the goal re-arm and
     *             the effort carry-over behave exactly like an automatic step.
     * on:false  — restore the recorded original and retire the episode durably.
     *             The parked queue is also released: an episode being switched
     *             off manually cannot leave the session waiting for a plan it
     *             was just pulled out of.
     * original  — point the episode at a different original route and RE-RECORD
     *             it durably, so the next restore (or a restart adoption) lands
     *             on the new choice. No switch happens here.
     *
     * @param sessionId - conversation to act on.
     * @param request - `{ on, original }`.
     * @returns `{ ok, reason?, restored?, moved? }`.
     */
    async function manualEpisode(sessionId, request) {
        const asked = request !== null && typeof request === 'object' ? request : {};
        const seed = () => { try {
            seedFromRecords();
        }
        catch { /* a cold read must not break the route */ } };
        // ---- no `on`: pick where the next demotion lands, or re-point the episode
        //     `fallback` — set (or, with null, clear) the per-session fallback
        //     TARGET the next demotion lands on. Works in ANY state — before an
        //     episode opens (the row's picker is usable at all times), while one
        //     is open (steps land on the override), and after it closes (a
        //     preference, not episode state). No switch happens here.
        //     `original` — the open-episode re-point, exactly as before.
        //     Both keys may be absent; the two are handled independently.
        if (asked.on === undefined) {
            if (asked.fallback !== undefined) {
                seed();
                const target = asked.fallback;
                if (target === null || target === undefined) {
                    // Clearing is a first-class answer: back to walking the lane.
                    const cleared = stateOf(sessionId);
                    cleared.fallbackRoute = null;
                    // The durable twin of the CLEAR: one record with a null route, the
                    // fold reads it as a clear (see openFallbackOfEvents). `persisted`
                    // answers honestly: a host without the writer loses the clear and
                    // the last target record will re-adopt on the next cold read.
                    const persisted = clearFallbackRecord(sessionId);
                    return { ok: true, moved: false, persisted };
                }
                if (typeof target.provider !== 'string' || target.provider === ''
                    || typeof target.model !== 'string' || target.model === '') {
                    return { ok: false, reason: 'fallback route requires provider and model' };
                }
                const entry = stateOf(sessionId);
                entry.fallbackRoute = {
                    provider: target.provider,
                    model: target.model,
                    ...(target.reasoningEffort === undefined || target.reasoningEffort === null
                        ? {} : { reasoningEffort: target.reasoningEffort }),
                };
                // The durable twin: a target record is the fold's last word, so a
                // restart (and the quota path's cold read) lands on this choice.
                const recorded = writeFallbackRecord(sessionId, entry.fallbackRoute);
                // A request may carry BOTH keys (the row writes one at a time, but the
                // route is a single surface): an `original` alongside the target is
                // applied below, and this answer reports the target half.
                if (!recorded || asked.original === undefined) {
                    return { ok: true, moved: false, persisted: recorded };
                }
            }
            const original = asked.original;
            if (original === undefined || original === null
                || typeof original.provider !== 'string' || original.provider === ''
                || typeof original.model !== 'string' || original.model === '') {
                return { ok: false, reason: 'original route requires provider and model' };
            }
            seed();
            const entry = stateOf(sessionId);
            if (entry.demoted !== true) {
                return { ok: false, reason: 'not-demoted', moved: false };
            }
            entry.originalRoute = {
                provider: original.provider,
                model: original.model,
                ...(original.reasoningEffort === undefined || original.reasoningEffort === null
                    ? {} : { reasoningEffort: original.reasoningEffort }),
                repointed: true,
            };
            // The durable twin: an appended demoted record is the last word of the
            // fold, so both the live restore and the cold adoption read this route.
            const recorded = redemoteRecord(sessionId, entry.originalRoute);
            if (!recorded)
                return { ok: false, reason: 'no-durable-writer', moved: false };
            return { ok: true, moved: true };
        }
        // ---- on: true — demote now --------------------------------------------
        if (asked.on === true) {
            if (!config().enabled)
                return { ok: false, reason: 'disabled' };
            const agent = ctx.get('agents')?.get?.(sessionId);
            if (agent === undefined || agent === null)
                return { ok: false, reason: 'no-session' };
            if (stateOf(sessionId).demoted === true)
                return { ok: false, reason: 'already-demoted' };
            const original = asked.original;
            if (original !== undefined && original !== null) {
                if (typeof original.provider !== 'string' || original.provider === ''
                    || typeof original.model !== 'string' || original.model === '') {
                    return { ok: false, reason: 'original route requires provider and model' };
                }
                // Land the switch FIRST, so the first-step guard does not read the
                // deliberate route: the record below is what pins it afterwards.
                const carried = original.reasoningEffort === undefined || original.reasoningEffort === null
                    ? {} : { reasoningEffort: original.reasoningEffort };
                try {
                    agent.model.select({ provider: original.provider, model: original.model, ...carried });
                }
                catch (error) {
                    return { ok: false, reason: String(error).slice(0, 120) };
                }
            }
            seed();
            const entry = stateOf(sessionId);
            // demote() reads the LIVE route as the original; the deliberate step above
            // has already been erased by its own selection write.
            //
            // The switch lands on the fallback the ROW DISPLAYS — the same source
            // the snapshot's `fallbacks` projection reads (the per-session override
            // when one is set, otherwise the resolved schedule's head). The head
            // goes in as an ABSOLUTE target, not through the walk: the walk steps
            // one member DOWN from wherever the session sits, so a session already
            // on the lane — at the head, or at the last tier — either bounced or ran
            // off the end and answered a blanket "lane unavailable" while the lane
            // was fully configured. A switch is not a walk: the displayed model must
            // be the one in effect.
            let moved = null;
            if (entry.fallbackRoute === null || entry.fallbackRoute === undefined) {
                const head = currentSchedule(agentRoute(sessionId)).lane[0];
                if (head === undefined || head === null) {
                    // No member anywhere in the resolved lane and no override: the ONE
                    // case the "lane is empty" message names truthfully. (After the
                    // absolute landing above, walking off the end can no longer happen
                    // on this surface — the last tier lands on the head instead.)
                    return { ok: false, reason: 'lane-empty' };
                }
                moved = demoteToTarget(sessionId, entry, head);
            }
            else {
                moved = demote(sessionId, entry, config().lane, true);
            }
            if (moved !== true && moved !== 'reararmed')
                return { ok: false, reason: 'switch-failed' };
            if (original !== undefined && original !== null) {
                // demote() wrote the switched-onto route as the original; the episode
                // belongs to the USER's choice, so overwrite it and re-record.
                entry.originalRoute = {
                    provider: original.provider,
                    model: original.model,
                    ...(original.reasoningEffort === undefined || original.reasoningEffort === null
                        ? {} : { reasoningEffort: original.reasoningEffort }),
                    repointed: true,
                };
                redemoteRecord(sessionId, entry.originalRoute);
            }
            return { ok: true, moved: true };
        }
        // ---- on: false — switch back now ---------------------------------------
        if (!config().enabled)
            return { ok: false, reason: 'disabled' };
        seed();
        const entry = stateOf(sessionId);
        if (entry.demoted !== true)
            return { ok: false, reason: 'not-demoted', restored: false };
        // Un-park first: a waiter released by restoreOriginal would then be nudged
        // by BOTH the wake loop and this pass — one continue per recovery.
        if (waiting.has(sessionId)) {
            waiting.delete(sessionId);
            entry.pausedReason = null;
        }
        const how = restoreOriginal(sessionId, entry);
        if (how === null)
            return { ok: false, reason: 'switch-failed', restored: false };
        if (how === false)
            return { ok: true, restored: false };
        // A restored conversation is a carry-on (the same rule the automatic
        // restore batch applies), but a re-armed goal loop queues its own round
        // and a nudge on top would be a second turn for one recovery.
        // A conversation still RUNNING a turn gets the route back and nothing
        // else: sendInto queues a user message behind the live turn, injecting
        // an extra turn the operator's off-switch never asked for. The idle
        // case is the only one this switch wakes.
        const agent = ctx.get('agents')?.get?.(sessionId);
        const openTurn = lastTurnState(agent?.session) === 'running';
        if (how !== 'reararmed' && !agentRunning(agent) && !openTurn) {
            const text = config().resumeText.length > 0 ? config().resumeText : 'Continuing.';
            if (sendInto(sessionId, text))
                armGoalAfterRestart(sessionId);
        }
        return { ok: true, restored: true };
    }
    return {
        manualEpisode,
        manualContinue,
        wakeAllAbnormal,
        /**
         * The operator's session list for the revive confirmation UI: every
         * NON-subagent session, newest-CREATED first (the sidebar's own order;
         * titles let the operator cross-reference activity by recency), with a
         * TITLE and a status dot state matching the main UI's own vocabulary
         * (running / waiting / error / done). Each entry costs one readSession
         * (title + last-turn fold) — acceptable for an on-demand confirmation
         * click.
         */
        async sessionList() {
            const query = ctx.get('sessionQuery');
            if (query === undefined || query === null || typeof query.listSessions !== 'function') {
                return { ok: false, reason: 'no sessionQuery face', sessions: [] };
            }
            const agents = ctx.get('agents');
            const agentRunning = (id) => {
                try {
                    const agent = agents?.get?.(id);
                    if (agent === undefined || agent === null)
                        return false;
                    const status = typeof agent.status === 'function' ? agent.status() : agent?.status;
                    return status === 'running';
                }
                catch {
                    return false;
                }
            };
            // Titles for one corpus observation, not one per session. A persisted
            // log is a zstd decompress: reading them one at a time is what made this
            // route hang, and the fold is LIVE-PREFERRED, so a running conversation's
            // writer lock is never touched.
            const TITLE_LIMIT = 60;
            const STATE_LIMIT = 20;
            // COLD-CORPUS BUDGET, measured on a real host: a title fold over sixty
            // sessions and a burst of twenty concurrent log reads both blew a 2.5s
            // cap on a freshly booted corpus of 885 sessions — every row came back
            // "unknown" and untitled (while the un-capped recovery walk read the
            // same logs with zero failures). 8s is still a bound; the route answers.
            const TITLE_FOLD_MS = 8000;
            const STATE_READ_MS = 8000;
            try {
                const listed = await withBudget('corpus list', CORPUS_LIST_MS, () => query.listSessions());
                if (listed.error !== undefined)
                    throw new Error(listed.error);
                const records = listed.value ?? [];
                const archived = archivedSet();
                const mains = (Array.isArray(records) ? records : [])
                    .filter(record => typeof record?.header?.id === 'string' && record.header.id.length > 0
                    && record.header?.origin !== 'subagent')
                    .sort((left, right) => (right.header?.createdAt ?? 0) - (left.header?.createdAt ?? 0));
                const titles = new Map();
                if (typeof query.readTitleSnapshots === 'function') {
                    const ids = mains.slice(0, TITLE_LIMIT).map(record => record.header.id);
                    if (ids.length > 0) {
                        // Hard budget + cooperative abort: the abort asks the host to stop
                        // between awaits, the budget answers even when it cannot.
                        const controller = new AbortController();
                        const folded = await withBudget('title fold', TITLE_FOLD_MS, () => query.readTitleSnapshots(ids, controller.signal));
                        if (folded.error !== undefined)
                            controller.abort(new Error(folded.error));
                        else {
                            for (const row of Array.isArray(folded.value) ? folded.value : []) {
                                const text = row?.status === 'fulfilled' ? row?.value?.title?.title : undefined;
                                if (typeof text === 'string' && text !== '')
                                    titles.set(row.sessionId, text);
                            }
                        }
                    }
                }
                // The last turn's outcome is only knowable from the log, so the newest
                // few COLD conversations pay for it; everything else keeps metadata
                // plus its title. A live conversation's state is in memory and its log
                // is being written, so this never reads one (that read is what made the
                // route answer an empty body).
                const stateOf = async (record) => {
                    let endKind = 'none';
                    try {
                        const read = await readLogBounded(query, record.header.id, STATE_READ_MS);
                        if (read.error !== undefined)
                            throw new Error(read.error);
                        const snapshotLog = read.snapshot;
                        let open = false;
                        let endReason = null;
                        for (const event of snapshotLog?.events ?? []) {
                            if (event?.type === 'turn/start') {
                                open = true;
                                endReason = null;
                                continue;
                            }
                            if (event?.type === 'turn/end') {
                                open = false;
                                endReason = event.data?.reason ?? null;
                            }
                        }
                        endKind = open ? 'open' : (endReason?.kind ?? 'none');
                    }
                    catch (error) {
                        endKind = 'unreadable';
                    }
                    const id = record.header.id;
                    const isLive = record.live === true;
                    if (isLive && agentRunning(id))
                        return 'running';
                    if (waiting.has(id))
                        return 'waiting';
                    if (endKind === 'unreadable')
                        return 'unknown';
                    if (endKind === 'open' || endKind === 'interrupted' || endKind === 'error' || endKind === 'max-tokens')
                        return 'error';
                    if (isLive)
                        return 'idle';
                    return 'done';
                };
                // The state reads of the newest COLD rows run CONCURRENTLY: serial
                // awaits here were the original hang's shape (twenty rows × a slow
                // read each). The subset is bounded by STATE_LIMIT either way.
                const pending = new Map();
                for (const record of mains) {
                    if (record.live !== true && pending.size < STATE_LIMIT)
                        pending.set(record.header.id, stateOf(record));
                }
                const sessions = [];
                for (const record of mains) {
                    const id = record.header.id;
                    const isLive = record.live === true;
                    let state;
                    if (isLive)
                        state = agentRunning(id) ? 'running' : (waiting.has(id) ? 'waiting' : 'idle');
                    else if (pending.has(id))
                        state = await pending.get(id);
                    else
                        state = 'done';
                    // The goal as the Host sees it right now, so the page (and an
                    // operator) can tell "running but its goal is waiting to resume"
                    // from a conversation that is genuinely progressing. Read only for
                    // a live session: a cold record has no agent to ask.
                    let goal = null;
                    if (isLive) {
                        const goals = goalService();
                        const agent = ctx.get('agents')?.get?.(id);
                        if (goals !== null && agent !== undefined && agent !== null) {
                            try {
                                const seen = goals.get(agent);
                                if (seen !== undefined && seen !== null) {
                                    goal = { phase: seen.phase, activation: seen.activation === undefined ? null : seen.activation };
                                }
                            }
                            catch (error) {
                                goal = null;
                            }
                        }
                    }
                    sessions.push({
                        id,
                        title: titles.get(id) ?? id.slice(0, 24),
                        live: isLive,
                        archived: archived !== undefined && archived.has(id),
                        createdAt: record.header?.createdAt,
                        state,
                        goal,
                    });
                }
                sessions.sort((left, right) => right.createdAt - left.createdAt);
                return { ok: true, sessions };
            }
            catch (error) {
                // The message alone: String(error) would double-prefix the budget
                // failures rethrown above ("Error: Error: corpus list exceeded …").
                return {
                    ok: false,
                    reason: error instanceof Error ? error.message : String(error).slice(0, 120),
                    sessions: [],
                };
            }
        },
        async reviveByIds(ids, flags) {
            const wanted = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id.length > 0) : [];
            const controller = ctx.get('sessionController');
            if (controller === undefined || controller === null
                || typeof controller.resolveAgent !== 'function') {
                return { ok: false, reason: 'no sessionController face', results: [] };
            }
            const text = config().resumeText !== '' ? config().resumeText : 'Continuing.';
            const results = [];
            for (const id of wanted) {
                try {
                    // A direct revival: the caller has already decided this session
                    // needs to come back — no stuck/activity gating applies.
                    results.push(await wakeConversation(id, text, flags));
                    if (superseded)
                        break;
                }
                catch (error) {
                    results.push({ id, ok: false, started: false, reason: String(error).slice(0, 120) });
                }
            }
            return { ok: true, results, revived: countStarted(results) };
        },
        /**
         * Wake EVERY non-subagent conversation that is not already running.
         *
         * Bounded per call (a resume reads a session log) and paced by a retry
         * cooldown, so consecutive calls walk the corpus instead of grinding the
         * same newest twelve: a conversation that lands back in `idle` — the Host
         * refused it, the plan is still drained, the operator switched the policy
         * off — must not be retried before the ones never tried at all.
         *
         * @param flags - `unarchive` lifts the Host's archive gate. Manual wakes
         *   only: an automatic sweep must never undo the operator's archive
         *   decision, and every turn it opened there would be refused anyway.
         */
        async reviveAll(flags) {
            const query = ctx.get('sessionQuery');
            const controller = ctx.get('sessionController');
            if (query === undefined || query === null || typeof query.listSessions !== 'function') {
                return { ok: false, reason: 'no sessionQuery face', results: [] };
            }
            if (controller === undefined || controller === null
                || typeof controller.resolveAgent !== 'function') {
                return { ok: false, reason: 'no sessionController face', results: [] };
            }
            const listed = await withBudget('corpus list', CORPUS_LIST_MS, () => query.listSessions());
            if (superseded)
                return { ok: false, reason: 'superseded', results: [] };
            if (listed.error !== undefined) {
                return { ok: false, reason: listed.error, results: [] };
            }
            let records = listed.value ?? [];
            const archived = archivedSet();
            const now = Date.now();
            const idle = (Array.isArray(records) ? records : [])
                .filter(record => typeof record?.header?.id === 'string' && record.header.id.length > 0
                && record.header?.origin !== 'subagent')
                .sort((left, right) => (right.header?.createdAt ?? 0) - (left.header?.createdAt ?? 0))
                .map(record => record.header.id)
                .filter(id => !agentRunning(ctx.get('agents')?.get?.(id)));
            // Archived conversations are held back rather than attempted when the
            // caller does not ask to lift the archive: every turn the Host opens for
            // one is refused, so an attempt only writes a `blocked` turn into the log.
            const lift = flags?.unarchive === true;
            const hidden = archived === undefined ? 0 : idle.filter(id => archived.has(id)).length;
            const candidates = (lift ? idle : idle.filter(id => archived === undefined || !archived.has(id)))
                // A recently attempted conversation waits behind ones never tried:
                // without this the newest twelve were retried on every call forever and
                // nothing older was ever reached (`remaining` never decreased).
                .filter(id => {
                const at = reviveAttempts.get(id);
                return at === undefined || now - at > REVIVE_RETRY_MS;
            });
            // resolveAgent RESUMES a session — it reads the log and builds a Session,
            // which is expensive. A few hundred serial resumes take minutes and the
            // HTTP client gives up long before, so each call handles a bounded batch
            // and reports what is left for the next one.
            const todo = candidates.slice(0, REVIVE_BATCH);
            const remaining = candidates.length - todo.length;
            const text = config().resumeText !== '' ? config().resumeText : 'Continuing.';
            const results = [];
            for (const id of todo) {
                reviveAttempts.set(id, Date.now());
                try {
                    results.push(await wakeConversation(id, text, flags));
                    if (superseded)
                        break;
                }
                catch (error) {
                    results.push({ id, ok: false, started: false, reason: String(error).slice(0, 120) });
                }
                // An un-parked conversation that is demoted keeps its backup route; no
                // restoreOriginal here (the original plan may still be drained). Only
                // a wake that truly started the work (or queued it) may release the
                // park: a refused one would leave the conversation unparked, demoted
                // and managed by nobody.
                const last = results[results.length - 1];
                if (last !== undefined && last.ok === true)
                    waiting.delete(id);
            }
            return {
                ok: true,
                results,
                revived: countStarted(results),
                remaining,
                // Not attempted this call, whichever gate held it back (archive,
                // retry cooldown, batch remainder) — one count that cannot go
                // negative, with the archive share named separately.
                cooling: idle.length - todo.length,
                archived: hidden,
            };
        },
        /** Run one restore batch on demand (the status page's button). */
        restoreNow,
        setManualRun,
        /**
         * Hot archive/unarchive through the host registry — no stop window, no
         * file edit (the direct workspace.json edit is overwritten by the
         * registry's own saves; measured twice on the live host).
         */
        async archiveSessions(ids) {
            const wanted = [];
            const junk = [];
            for (const x of Array.isArray(ids) ? ids : []) {
                if (typeof x === 'string' && x.length > 0)
                    wanted.push(x);
                else
                    junk.push(x);
            }
            const registry = ctx.get('workspaceRegistry');
            if (registry === undefined || registry === null || typeof registry.archiveSession !== 'function') {
                return { ok: false, reason: 'no workspaceRegistry face', results: [] };
            }
            const results = [];
            for (const id of wanted) {
                try {
                    await registry.archiveSession(id);
                    results.push({ id, ok: true });
                }
                catch (error) {
                    results.push({ id, ok: false, reason: String(error).slice(0, 120) });
                }
            }
            for (const id of junk)
                results.push({ id: String(id), ok: false, reason: 'not a session id' });
            return { ok: true, results, archived: results.filter(r => r.ok).length };
        },
        async unarchiveSessions(ids) {
            const wanted = [];
            const junk = [];
            for (const x of Array.isArray(ids) ? ids : []) {
                if (typeof x === 'string' && x.length > 0)
                    wanted.push(x);
                else
                    junk.push(x);
            }
            const registry = ctx.get('workspaceRegistry');
            if (registry === undefined || registry === null || typeof registry.unarchiveSession !== 'function') {
                return { ok: false, reason: 'no workspaceRegistry face', results: [] };
            }
            const results = [];
            for (const id of wanted) {
                try {
                    await registry.unarchiveSession(id);
                    results.push({ id, ok: true });
                }
                catch (error) {
                    results.push({ id, ok: false, reason: String(error).slice(0, 120) });
                }
            }
            for (const id of junk)
                results.push({ id: String(id), ok: false, reason: 'not a session id' });
            return { ok: true, results, unarchived: results.filter(r => r.ok).length };
        },
        /** Rename a conversation through the host's session-title service. */
        async renameSession(sessionId, title) {
            if (typeof title !== 'string' || title.trim() === '')
                return { ok: false, reason: 'empty title' };
            const controller = ctx.get('sessionController');
            if (controller === undefined || controller === null || typeof controller.rename !== 'function') {
                return { ok: false, reason: 'no sessionController face' };
            }
            try {
                const accepted = await controller.rename({ sessionId, title });
                return { ok: true, title: accepted.title, seq: accepted.seq };
            }
            catch (error) {
                return { ok: false, reason: String(error).slice(0, 120) };
            }
        },
        /** Inject a task brief into an attached conversation (user-message turn). */
        async injectBrief(sessionId, text) {
            if (typeof text !== 'string' || text.trim() === '')
                return { ok: false, reason: 'empty text' };
            // The Host refuses every turn of an archived conversation, so a brief
            // aimed at one is consumed and does nothing - reporting ok would be the
            // same lie wakeConversation stopped telling.
            const archivedNow = archivedSet();
            if (archivedNow !== undefined && archivedNow.has(sessionId)) {
                return { ok: false, archived: true, reason: 'archived' };
            }
            const controller = ctx.get('sessionController');
            if (controller === undefined || controller === null || typeof controller.resolveAgent !== 'function') {
                return { ok: false, reason: 'no sessionController face' };
            }
            try {
                // resolveAgent resumes (it replays the log) - bounded like every
                // other resume site in this file.
                const resumed = await withBudget('resume', SWEEP_RESUME_MS, () => controller.resolveAgent(sessionId));
                if (superseded)
                    return { ok: false, reason: 'superseded' };
                if (resumed.error !== undefined)
                    return { ok: false, reason: resumed.error };
                const found = resumed.value;
                if (found === undefined || found === null || ('error' in found)) {
                    return { ok: false, reason: 'resolve-refused' };
                }
                // The brief is the OPERATOR's own text: sending one into a blank
                // conversation is the operator starting it deliberately — the same
                // explicit-send class as the play key, never a policy decision.
                const delivered = sendInto(sessionId, text, true);
                // A delivered wake is a "carry on": re-arm the goal the restart
                // disarmed. (Only here and in the explicit revive/restore branches —
                // NOT inside sendInto, whose model-switch callers must never resurrect
                // a goal the operator paused; T162 pins that.)
                if (delivered)
                    armGoalAfterRestart(sessionId);
                return { ok: delivered, reason: delivered ? undefined : 'nudge-declined' };
            }
            catch (error) {
                return { ok: false, reason: String(error).slice(0, 120) };
            }
        },
        /** Retire this installation; the host has installed a newer engine. */
        dispose() {
            superseded = true;
            // Unhook this installation's listeners: the host calls dispose() on every
            // settings re-install while the fiber lives, so relying on fiber teardown
            // alone leaves each retired engine still reacting.
            for (const off of subscriptions.splice(0, subscriptions.length)) {
                try {
                    off();
                }
                catch { /* a gone listener is not worth failing over */ }
            }
            waiting.clear();
            sessions.clear();
            rateLimitStreak.clear();
            reviveAttempts.clear();
            for (const timer of rearmVerify.values())
                clearTimeout(timer);
            rearmVerify.clear();
            if (tickTimer !== null)
                clearInterval(tickTimer);
            if (wakeTimer !== null)
                clearTimeout(wakeTimer);
            tickTimer = null;
            wakeTimer = null;
            recovery.done = true;
        },
        /**
         * Debug face for the smoke test and the status page.
         *
         * Three blocks, in the order the page reads them: the policy, the wait
         * queue, and the restore half. The restore half is a SNAPSHOT
         * (`restoreSnapshot`) rather than a bare list, because the page has to
         * state how many are pending and which rows a batch may actually move —
         * facts it would otherwise have to re-derive from the list.
         */
        inspect() {
            // ONE snapshot for the whole answer: config() re-reads the settings
            // and re-parses the lane + schedules, and this method used to call it
            // five times per request while the page polls every five seconds.
            const current = config();
            return {
                enabled: current.enabled,
                mode: current.mode,
                lane: current.lane,
                // Schedules, so the page can name the profile that is live right now.
                laneDefault: current.laneDefault,
                profiles: current.profiles.map(profile => ({
                    name: profile.name,
                    windows: profile.windows.map(window => window.text),
                    lane: profile.lane,
                    // The two profile conditions, as declared: modelClasses empty or
                    // missing means every model; buckets empty or missing means the
                    // global `conversationModeBuckets` list governs while the profile
                    // is in force. The page and the smoke read both.
                    modelClasses: profile.modelClasses,
                    buckets: profile.buckets,
                })),
                activeProfile: current.activeProfile,
                // The buckets watched RIGHT NOW: the active profile's own list when
                // it declares one, otherwise the global setting (empty = watch
                // nothing). The page reads this instead of re-deriving it from the
                // profile list, so the two can never disagree.
                buckets: current.buckets,
                // Projected as provider/model strings: the chain is what demote() walks,
                // and effort variants of the same route are the same member to it.
                laneAt: (minute) => laneFor(current.profiles, current.laneDefault, minute)
                    .map(entry => entry.provider + '/' + entry.model),
                // Pure probe: the lane this policy would use at a given minute of
                // the day, with no clock read. A cross-midnight window can only be
                // tested honestly through a surface like this — asserting that the
                // window *parsed* says nothing about whether it ever matches.
                // No route is passed: the probe asks what the SCHEDULE would do,
                // and a schedule cannot be conditional on a conversation it never
                // met (the route-conditional paths run per conversation through
                // currentSchedule instead). Signature kept for existing readers.
                wakeBatch: current.wakeBatch,
                // So the page can SAY whether the boot lane is on: the flag lives in
                // the settings but was not part of the snapshot, and `fastLane` being
                // null looks the same whether the lane is off or never got to run.
                bootFastLane: current.bootFastLane,
                wakeIntervalMs: current.wakeIntervalMs,
                waiting: [...waiting.entries()].map(([sessionId, parked]) => ({
                    sessionId,
                    until: parked.until ?? null,
                    since: parked.since,
                    why: parked.entry.pausedReason,
                    // Whether plan health (rather than a rate-limit backoff) is what
                    // releases this waiter: the page shows them as different waits.
                    byplan: parked.byplan === true,
                    original: parked.entry.originalRoute,
                })),
                restore: restoreSnapshot(),
                // Restart-recovery progress, so the page can show a sweep that is
                // walking the corpus instead of a silent gap.
                recovery: {
                    scanned: recovery.conversations,
                    queued: recovery.queue.length,
                    pending: recovery.queue.filter(item => !recovery.resumed.has(item.id)
                        && (recovery.attempts.get(item.id) ?? 0) < RECOVERY_MAX_ATTEMPTS).length,
                    materialized: recovery.materialized,
                    done: recovery.done,
                    readFailures: recovery.readFailures,
                    lastReadError: recovery.lastReadError,
                    note: recovery.note,
                    // what the boot fast lane did, separately from the walk
                    fastLane: recovery.fastLane,
                },
                // Kept for any older reader of the flat list; `restore` is the one the
                // page uses.
                demoted: [...sessions.entries()]
                    .filter(([, entry]) => entry.demoted)
                    .map(([sessionId, entry]) => ({
                    sessionId,
                    original: entry.originalRoute,
                    demotedTo: entry.demotedTo ?? null,
                    since: entry.demotedSince ?? null,
                })),
                // What each session's fallback row should show as its TARGET while
                // nothing is demoted: the per-session override when one is set, the
                // resolved lane's head otherwise (the first member the next demotion
                // would use; an empty lane carries null — there is nothing to land on
                // and the row's picker is still usable to set an override).
                fallbacks: [...sessions.entries()].map(([sessionId, entry]) => ({
                    sessionId,
                    route: entry.fallbackRoute ?? currentSchedule(agentRoute(sessionId)).lane[0] ?? null,
                })),
            };
        },
        // Test-only faces (the recovery book, the parked set, the two boot passes).
        // They expose MUTABLE internals — `engine._recovery.done = true` would switch
        // restart recovery off — so they are mounted only when the installer says so.
        // A production install passes `{ appendPluginRecord }` and never `test`.
        ...(options.test === true ? {
            _recovery: recovery,
            _waiting: waiting,
            _bootFastLane: bootFastLane,
            _recoverySweep: recoverySweep,
            _restoreSweep: restoreSweep,
            // The shift pass, exactly as the tick calls it — the tick's boundary
            // check lives in an interval the fake-clock harness drives manually, and
            // a shift probe must be able to run the SAME pass (stale-key guard and
            // all) without timing-courtesy between the clock and the interval.
            _recomputeSchedule: recomputeSchedule,
            /** Test hook: what the tick would compare now. */
            _shiftKey: () => scheduleShiftKey(),
            /** Test hook: latch a key as the tick would (first tick latches null). */
            _latchShiftKey: (key) => { lastScheduleKey = key; },
            _wakeTick: wakeTick,
            _superseded: () => superseded,
        } : {}),
        /** Test hook: run one failure through the policy. */
        handleFailure,
    };
}
