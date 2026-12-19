/**
 * dsh-understudy — host half.
 *
 * This plugin owns ONE subject: what happens when a coding plan runs out.
 * Everything else that used to live beside it (phone-side chrome, the restart
 * row, the connection card, the list watchdog) is a different plugin's
 * business and is not here.
 *
 * The policy itself is the engine in ./conversation-mode.ts. This file is the
 * host half around it: the Config schema the Host renders (and the engine
 * reads), the install block, and the routes the settings page calls.
 *
 * Routes (all under /plugins/dsh-understudy):
 *   GET  /conversation-mode/models          the lane editor's model picker
 *   GET  /conversation-mode/state           engine snapshot (read-only)
 *   POST /conversation-mode/manual          the model-menu row: episode on/off, original re-pointed
 *   POST /conversation-mode/continue        the row's auto-continue: one queued「请继续」
 *   GET  /conversation-mode/sessions        the batch-revive candidate list
 *   POST /conversation-mode/wake-all        run the policy over stuck sessions
 *   POST /conversation-mode/restore-batch   return one batch to its plan model
 *   POST /conversation-mode/revive-all      wake every idle conversation, once
 *   POST /conversation-mode/revive          wake an explicit id list
 *   POST /conversation-mode/archive         hot archive
 *   POST /conversation-mode/unarchive       hot unarchive
 *   POST /conversation-mode/rename          rename through the title service
 *   POST /conversation-mode/brief           inject a brief into a conversation
 *
 * Routes run on the host's own web server, so they are fenced through the
 * connection service's `requestRejection` — the same authority check and
 * browser-session check the host's gateway applies (403 for an untrusted
 * authority, 401 without a valid browser session). When that face is not
 * available the routes fall back to the deployment's own gate (reverse-proxy
 * basic auth, loopback binding, ...) and a warning is logged.
 */
import { createRequire } from 'node:module';
// Await the host's ESM dependency graph during concurrent plugin loading.
// Requiring its CJS entry can race with cosmokit's in-flight ESM import.
import z from '@deepseek-ai/schemastery';
import { installConversationMode } from './conversation-mode.js';
export const name = 'dsh-understudy';
/** HTTP prefix every route of this plugin is served under. */
const ROUTE_PREFIX = `/plugins/${name}`;
/**
 * The route below this plugin's prefix, or null when the request is not ours
 * at all.
 * @param pathname - request path.
 * @returns '' for the prefix itself, or the '/…' remainder.
 */
function subRoute(pathname) {
    if (pathname === ROUTE_PREFIX)
        return '';
    if (pathname.startsWith(`${ROUTE_PREFIX}/`))
        return pathname.slice(ROUTE_PREFIX.length);
    return null;
}
// The host's own packages are resolved from wherever this module actually
// lives: next to this package when installed normally, or in the running dsh
// install when the plugin is symlinked from outside (process.argv[1] is dsh's
// bin). Used for `@deepseek-ai/dsh-session` (`appendPluginRecord`).
function hostRequire(id) {
    const parents = [import.meta.url, process.argv[1], process.execPath];
    for (const parent of parents) {
        if (!parent)
            continue;
        try {
            return createRequire(parent)(id);
        }
        catch { }
    }
    throw new Error(`cannot resolve ${id} from the dsh install`);
}
/**
 * Packages the durable record writer may be exported from, in try order.
 * `@deepseek-ai/dsh-session-store` is where the 0.3 host tree lives (its own
 * forge-session plugin imports `appendPluginRecord` from there);
 * `@deepseek-ai/dsh-session` is the pre-0.3 id this plugin originally
 * resolved, kept so an older host still gets durability without a rebuild.
 */
const RECORD_WRITER_IDS = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'];
/**
 * Resolve the host's package-level `appendPluginRecord` from the first
 * candidate that actually exports it as a function.
 * @param ids - package ids to try, in order.
 * @param require_ - the host-side require used to reach them.
 * @returns the writer, or null when no candidate carries one (the caller
 *   warns and the engine answers `persisted: false` instead of writing a
 *   bare, non-ignorable event the persistence gate would refuse).
 */
function resolveAppendRecord(ids, require_) {
    for (const id of ids) {
        try {
            const candidate = require_(id)?.appendPluginRecord;
            if (typeof candidate === 'function')
                return candidate;
        }
        catch { /* a missing package is the next candidate's problem */ }
    }
    return null;
}
// The native Settings → Plugins form on dsh >= 0.2. `Config` is what cordis
// and dsh read; the `schema` alias remains for older consumers.
/** Conversation-mode fields: one global policy, edited as plain values. */
const MODE_FIELDS = {
    /** Master switch for the exhaustion policy. */
    conversationModeEnabled: z.boolean().default(true).description('Apply the plan-exhaustion policy to every conversation (main sessions and subagents)'),
    // NOTE: there is no strategy field. The mode is read off the lane in force:
    // a non-empty lane (all-day or within a schedule's window) is fallback; an
    // empty one is pause — wait for the plan. The all-day lane may be empty.
    /** Candidate routes, highest priority first, one `provider/model[/effort]` per line. */
    conversationModeLane: z.string().default('zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017')
        .description('Fallback lane (highest priority first, one provider/model[/effort] per line)'),
    /**
     * Extra schedules layered over the all-day lane, as JSON:
     * `[{ name, windows: ['HH:MM-HH:MM', ...], lane: 'provider/model per line' }]`.
     * The LAST entry wins, so adding one profile is enough to carve peak hours
     * out of the default lane. Each profile may carry two optional conditions
     * beside its windows: `modelClasses` (the profile applies only while the
     * conversation's current model matches one of them — provider equal, or
     * model or `provider/model` starting with the class, case-insensitive;
     * empty = every model) and `buckets` (the `provider:window` list watched
     * while the profile is in force, replacing the global list; empty =
     * inherit the global list). A window whose start equals its end is ALL
     * DAY, and an end of `24:00` is the day's last minute.
     */
    conversationModeProfiles: z.string().default('')
        .description('Extra schedules over the all-day lane (JSON: name, windows, lane, optional modelClasses and buckets; the last matching one wins)'),
    /** Start the newest conversations first at boot, without reading their logs. */
    conversationModeBootFastLane: z.boolean().default(true)
        .description('At boot, start the newest conversations first instead of waiting for the log walk'),
    /** Watched plan buckets, one `provider:window` per line. */
    conversationModeBuckets: z.string().default('zai:fiveHour')
        .description('Plans to watch for a reset (one provider:window per line)'),
    /** Parked conversations released per interval — the gradual wake. */
    conversationModeWakeBatch: z.natural().default(1)
        .description('Conversations released per wake interval (gradual wake)'),
    /** Wake interval in milliseconds. */
    conversationModeWakeIntervalMs: z.natural().default(4000)
        .description('Milliseconds between gradual-wake batches'),
    /** Text sent when a parked or demoted conversation carries on. */
    conversationModeResumeText: z.string().default('')
        .description('Text sent when a conversation resumes (blank = built-in wording)'),
    /** Boot-revival window in minutes: conversations whose last activity
     * happened within this window before a Host restart are revived once. */
    conversationModeReviveWindowMin: z.natural().max(10080).default(720)
        .description('Minutes before a restart: conversations active in this window are revived on boot (0 disables; at most 7 days)'),
};
export const Config = z.object({
    ...Object.fromEntries(Object.entries(MODE_FIELDS).map(([key, field]) => [
        key,
        typeof field.volatile === 'function' ? field.volatile() : field,
    ])),
}).description('Plan-exhaustion policy');
export const schema = Config;
/** Read a Config field that is a volatile ref on dsh >= 0.2, a plain value before. */
function toggleValue(value) {
    return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}
// ---- legacy namespace takeover ---------------------------------------------
//
// This plugin is the new home of the plan-exhaustion policy, and until now the
// same keys were saved under dsh-mobile-upgrade's settings namespace. A profile
// that installs this plugin while the old entry still holds them would run two
// engines over the same conversations — both demoting and both releasing — so
// the first boot (the one that finds no policy key on this plugin's row yet)
// imports the old keys and every boot switches the old policy off.
const LEGACY_NAMESPACE = 'dsh-mobile-upgrade';
const POLICY_KEYS = Object.keys(Config.dict);
/** A fresh takeover record, one per plugin activation. */
function freshTakeover() {
    return { at: 0, imported: [], disabledOld: false, note: 'not run yet' };
}
/** The settings rows the Host reports, keyed by namespace. */
function rowsByNamespace(settings) {
    return new Map(settings.describe({ redactSecrets: true }).map((row) => [row.ns, row]));
}
/** One settings row by namespace, or undefined when the Host has no such row. */
function rowOf(settings, ns) {
    return rowsByNamespace(settings).get(ns);
}
/**
 * Whether the named field is GONE from the old row — not merely unset — or
 * false when the row cannot say.
 *
 * The old plugin retired the whole policy: dsh-mobile-upgrade 0.14.1 dropped
 * `conversationModeEnabled` from its schema, so the Host stops serving the
 * field and every write refuses with `Config field ... is not volatile` — a
 * permanent boot error with no behavior behind it. The row itself says so:
 * `user` carries only keys the Host still projects, and `schema` is the
 * volatile form the Host serializes per row (schemastery's `{ uid, refs }`
 * JSON, whose root dict declares every field a write would accept). A key in
 * neither place is a field that no longer exists, not one left unset. No
 * schema face (a test double, an older host) answers false: the write is then
 * attempted, exactly as before.
 */
function legacyFieldGone(row, key) {
    if (row === undefined || row === null)
        return false;
    if (row.user !== null && typeof row.user === 'object' && row.user[key] !== undefined)
        return false;
    const schema = row.schema;
    if (schema === null || typeof schema !== 'object')
        return false;
    let root = schema;
    if (schema.refs !== null && typeof schema.refs === 'object')
        root = schema.refs[schema.uid];
    if (root === null || typeof root !== 'object'
        || root.dict === null || typeof root.dict !== 'object')
        return false;
    return Object.prototype.hasOwnProperty.call(root.dict, key) === false;
}
/**
 * Write one settings row with a single retry on a revision conflict.
 *
 * @param settings - the Host's settings service.
 * @param ns - the row to write.
 * @param pick - the patch for the row as it is now, or null when nothing is to be written.
 * @returns whether a write happened.
 */
async function writeRow(settings, ns, pick) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const row = rowOf(settings, ns);
        if (row === undefined)
            return false;
        const patch = pick(row);
        if (patch === null)
            return false;
        try {
            await settings.update(ns, patch, row.revision);
            return true;
        }
        catch (error) {
            if (attempt === 0 && error?.code === 'SETTINGS_CONFLICT')
                continue;
            throw error;
        }
    }
    throw new Error('the settings row kept conflicting');
}
/**
 * Take the policy over from dsh-mobile-upgrade.
 *
 * The import happens only while this plugin's row holds no policy key at all
 * (its first boot in a profile): every key the old row has set is copied,
 * and from then on nothing is ever imported again, so a key cleared here
 * stays cleared. Switching the old policy off runs on every boot and is a
 * no-op once it is off. A failed import leaves the old plugin running — an
 * old engine that still sees a plan stays on the plan rather than disappearing
 * half-migrated — and is reported, not thrown.
 *
 * @param settings - the Host's settings service.
 * @returns what the takeover did: the keys imported, whether the old policy
 * was switched off, and the error that stopped it, if any.
 */
export async function takeOverLegacySettings(settings) {
    const result = { imported: [], disabledOld: false, error: null };
    if (rowOf(settings, name) === undefined || rowOf(settings, LEGACY_NAMESPACE) === undefined)
        return result;
    const own = rowOf(settings, name);
    if (POLICY_KEYS.every((key) => own.user?.[key] === undefined)) {
        try {
            const written = await writeRow(settings, name, (row) => {
                const legacy = rowOf(settings, LEGACY_NAMESPACE);
                if (legacy === undefined)
                    return null;
                const patch = Object.fromEntries(POLICY_KEYS
                    .filter((key) => legacy.user?.[key] !== undefined)
                    .map((key) => [key, legacy.user[key]]));
                return Object.keys(patch).length === 0 ? null : patch;
            });
            if (written) {
                const stored = rowOf(settings, name)?.user ?? {};
                result.imported = POLICY_KEYS.filter((key) => stored[key] !== undefined);
            }
        }
        catch (error) {
            result.error = String(error);
            return result;
        }
    }
    try {
        if (legacyFieldGone(rowOf(settings, LEGACY_NAMESPACE), 'conversationModeEnabled')) {
            // The old plugin no longer ships the master switch: there is nothing
            // left to turn off and the write would only refuse. Record the policy
            // as already retired instead of failing every boot — the takeover note
            // stays `done` and the state route stops carrying the stale error.
            result.disabledOld = true;
        }
        else {
            result.disabledOld = await writeRow(settings, LEGACY_NAMESPACE, (row) => row.user?.conversationModeEnabled === false ? null : { conversationModeEnabled: false });
        }
    }
    catch (error) {
        result.error = String(error);
    }
    return result;
}
export function apply(ctx, config) {
    const logger = ctx.logger(name);
    /** Live conversation-mode engine; undefined until installed. */
    let engine = null;
    /** What the legacy takeover did in this activation; fresh per apply. */
    let legacyTakeover = freshTakeover();
    // ---- conversation mode ---------------------------------------------------
    //
    // One global policy for "what happens when a plan runs out", applied to every
    // conversation including subagents. See ./conversation-mode.ts for the
    // engine and the reasoning behind each mode.
    ctx.effect(() => {
        // A volatile field resolves to a Volatile ref, not the value
        // (schemastery createVolatile) — reading it as a plain string makes
        // parseLane/parseBuckets see an object and produce an empty lane, which
        // silently disables the whole policy. Unwrap on every read so a live
        // settings change is picked up too.
        const modeConfig = () => Object.fromEntries(Object.entries(config ?? {}).map(([key, value]) => [key, toggleValue(value)]));
        // `appendPluginRecord` is a package export on the host, NOT a method on
        // `Session` (dsh-session/src/index.ts:498). The 0.3 host tree moved that
        // export to `@deepseek-ai/dsh-session-store` (upstream's own
        // dsh-experimental-forge-session imports it from there), so resolving the
        // old id alone answered `undefined` on 0.1.2: every original/fallback
        // write degraded to `no-durable-writer` and a restart lost the way back
        // to the plan model. Try the store package first, the old id as the
        // fallback for hosts that still carry the export there, and only a host
        // with NEITHER degrades.
        const appendRecord = resolveAppendRecord(RECORD_WRITER_IDS, hostRequire);
        if (appendRecord === null) {
            logger.warn(`conversation mode: durable records unavailable (none of ${RECORD_WRITER_IDS.join(', ')} exports appendPluginRecord); a restart will not restore demoted routes`);
        }
        const mode = installConversationMode(ctx, logger, modeConfig, { appendPluginRecord: appendRecord });
        engine = mode;
        return () => {
            // The host commits a volatile-only settings edit in place without
            // re-applying the fiber, but anything that does re-install this plugin
            // (a module reload, a full config change) must retire the old engine
            // explicitly: its subscriptions and timers answer to this closure, not
            // to the fiber teardown.
            try {
                engine?.dispose?.();
            }
            catch (error) {
                logger.warn(`conversation mode: dispose failed: ${String(error)}`);
            }
            engine = null;
        };
    }, 'conversation-mode.engine');
    ctx.inject(['webServer'], (scoped) => {
        const webServer = scoped.get('webServer');
        const handler = async (req, res) => {
            const url = new URL(req.url ?? '/', 'http://x');
            const route = subRoute(url.pathname);
            // Routes registered on the raw web server would otherwise reach the
            // network with no authentication at all — and these rewrite the
            // profile's provider directory and wake conversations. Gate every route
            // with the exact fence and browser-auth the host's own gateway applies.
            const connection = ctx.get('connection');
            if (typeof connection?.requestRejection === 'function') {
                const rejection = connection.requestRejection(req);
                if (rejection !== undefined) {
                    res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end(rejection === 403 ? 'forbidden' : 'unauthorized');
                    return;
                }
            }
            else {
                logger.warn('connection service unavailable: plugin routes are unauthenticated');
            }
            // Read-only engine state for the client lane editor. Same fence as
            // every other route (requestRejection above), so it cannot leak plan
            // or routing facts to an unauthenticated peer.
            // The lane editor's picker. Served from here rather than through the
            // client's `remote.session` face because the host already owns the LLM
            // runtime, and the client face is one more thing that can be missing
            // or still connecting when the page opens.
            if (req.method === 'GET' && route === '/conversation-mode/models') {
                // Idempotent ON PURPOSE: on a torn request `aborted` answers first and
                // `error` follows (Node's order: data → aborted → error). A second
                // writeHead would throw ERR_HTTP_HEADERS_SENT inside an EventEmitter
                // callback — outside the route's try — and the host's fail-loud boot
                // exits the WHOLE process on an uncaught exception. (Six other routes
                // also read a body, but without `error`/`aborted` handlers a torn
                // request just leaves the response hanging instead of double-replying,
                // so on those routes this guard is defence in depth rather than a
                // load-bearing line.) One request with
                // a declared Content-Length that died mid-body took every live session
                // down (reproduced 3/3 from this block cut out of the source).
                const reply = (payload) => {
                    if (res.headersSent || res.writableEnded)
                        return;
                    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(JSON.stringify(payload));
                };
                try {
                    const llm = ctx.get('llm');
                    if (llm === undefined || llm === null
                        || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
                        reply({ ok: false, reason: 'no-llm-face', groups: [] });
                        return;
                    }
                    const list = await llm.listProviders();
                    const providers = Array.isArray(list) ? list : (list?.providers ?? []);
                    const groups = [];
                    for (const entry of providers) {
                        // `listProviders()` yields LlmProviderInfo: `{ id, name }`.
                        const id = typeof entry === 'string' ? entry : entry?.id;
                        if (typeof id !== 'string' || id.length === 0)
                            continue;
                        let models = [];
                        try {
                            const raw = await llm.listModels(id);
                            const arr = Array.isArray(raw) ? raw : (raw?.models ?? []);
                            models = arr.map((model) => {
                                const mid = typeof model === 'string' ? model : model?.id ?? model?.model;
                                const label = typeof model === 'string' ? model : model?.name ?? model?.displayName ?? mid;
                                return typeof mid === 'string' && mid.length > 0 ? { id: mid, name: String(label) } : null;
                            }).filter((model) => model !== null);
                        }
                        catch (error) {
                            logger.warn(`conversation mode: listModels(${id}) failed: ${String(error)}`);
                        }
                        if (models.length === 0)
                            continue;
                        groups.push({
                            id,
                            name: typeof entry === 'object' && typeof entry?.name === 'string' ? entry.name : id,
                            models,
                        });
                    }
                    reply({ ok: true, groups });
                }
                catch (error) {
                    reply({ ok: false, reason: String(error), groups: [] });
                }
                return;
            }
            // Run the policy over sessions that are already stuck. The rule itself
            // is whatever the settings say, so this never invents a third mode.
            if (req.method === 'POST' && route === '/conversation-mode/wake-all') {
                // Idempotent ON PURPOSE: on a torn request `aborted` answers first and
                // `error` follows (Node's order: data → aborted → error). A second
                // writeHead would throw ERR_HTTP_HEADERS_SENT inside an EventEmitter
                // callback — outside the route's try — and the host's fail-loud boot
                // exits the WHOLE process on an uncaught exception. (Six other routes
                // also read a body, but without `error`/`aborted` handlers a torn
                // request just leaves the response hanging instead of double-replying,
                // so on those routes this guard is defence in depth rather than a
                // load-bearing line.) One request with
                // a declared Content-Length that died mid-body took every live session
                // down (reproduced 3/3 from this block cut out of the source).
                const reply = (payload) => {
                    if (res.headersSent || res.writableEnded)
                        return;
                    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(JSON.stringify(payload));
                };
                try {
                    if (engine === null || typeof engine.wakeAllAbnormal !== 'function') {
                        reply({ ok: false, reason: 'engine-unavailable' });
                        return;
                    }
                    // The ONE caller that may release parked conversations: the
                    // operator clicked "wake everything".
                    reply({ ok: true, summary: await engine.wakeAllAbnormal({ operator: true }) });
                }
                catch (error) {
                    reply({ ok: false, reason: String(error) });
                }
                return;
            }
            // Return ONE batch of demoted conversations to their original model,
            // on demand. Deliberately its own route, and its own button: the wake
            // pass above resumes stuck/waiting turns, this one only un-demotes.
            // A reader who clicks the wrong one would otherwise send a "continue"
            // into conversations that were already working.
            if (req.method === 'POST' && route === '/conversation-mode/restore-batch') {
                // Idempotent ON PURPOSE: on a torn request `aborted` answers first and
                // `error` follows (Node's order: data → aborted → error). A second
                // writeHead would throw ERR_HTTP_HEADERS_SENT inside an EventEmitter
                // callback — outside the route's try — and the host's fail-loud boot
                // exits the WHOLE process on an uncaught exception. (Six other routes
                // also read a body, but without `error`/`aborted` handlers a torn
                // request just leaves the response hanging instead of double-replying,
                // so on those routes this guard is defence in depth rather than a
                // load-bearing line.) One request with
                // a declared Content-Length that died mid-body took every live session
                // down (reproduced 3/3 from this block cut out of the source).
                const reply = (payload) => {
                    if (res.headersSent || res.writableEnded)
                        return;
                    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(JSON.stringify(payload));
                };
                try {
                    if (engine === null || typeof engine.restoreNow !== 'function') {
                        reply({ ok: false, reason: 'engine-unavailable', restored: 0 });
                        return;
                    }
                    // The page may ask for a specific count ("switch back 5") or for
                    // every pending episode. The request body is handed to the engine
                    // through `setManualRun` rather than an argument, so a request with
                    // no body keeps the cadence. This is the only route body that
                    // reaches the engine: cap it, and never let a torn request hang.
                    var rawBody = '';
                    var rawBodyBytes = 0;
                    var rawBodyTooLong = false;
                    // The cap is in BYTES: `chunk` is a Buffer, and a string length
                    // would have counted UTF-16 units (a CJK body could be 3x the
                    // bytes its length suggests).
                    req.on('data', (chunk) => {
                        if (rawBodyTooLong)
                            return;
                        rawBodyBytes += chunk.length;
                        if (rawBodyBytes > 4096) {
                            rawBody = '';
                            rawBodyTooLong = true;
                            return;
                        }
                        rawBody += chunk;
                    });
                    req.on('error', () => { reply({ ok: false, reason: 'request-error', restored: 0 }); });
                    req.on('aborted', () => { try {
                        reply({ ok: false, reason: 'request-aborted', restored: 0 });
                    }
                    catch { /* already answered */ } });
                    req.on('end', async () => {
                        if (rawBodyTooLong) {
                            reply({ ok: false, reason: 'body-too-long', restored: 0 });
                            return;
                        }
                        if (rawBody.length > 0 && typeof engine.setManualRun === 'function') {
                            try {
                                engine.setManualRun(JSON.parse(rawBody));
                            }
                            catch (error) { /* keep the cadence */ }
                        }
                        try {
                            reply(await engine.restoreNow());
                        }
                        catch (error) {
                            reply({ ok: false, reason: String(error), restored: 0 });
                        }
                    });
                }
                catch (error) {
                    reply({ ok: false, reason: String(error), restored: 0 });
                }
                return;
            }
            // The model-menu row's route: turn one conversation's fallback episode
            // on or off, re-point its original route, or set its fallback TARGET.
            // Body {sessionId, on?, original?, fallback?} — same fence as every
            // sibling route above.
            if (req.method === 'POST' && route === '/conversation-mode/manual') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        const sessionId = request?.sessionId;
                        if (typeof sessionId !== 'string' || sessionId.length === 0
                            || (request?.on !== true && request?.on !== false
                                && request?.original === undefined && request?.fallback === undefined)) {
                            reply({ ok: false, reason: 'sessionId and on, original or fallback are required' });
                            return;
                        }
                        reply(engine?.manualEpisode
                            // All three keys forward, absent as undefined: the engine treats
                            // them independently (on gates the episode, original re-points
                            // it, fallback sets the target), and a key dropped here would
                            // silently turn the row's picker write into a refusal.
                            ? await engine.manualEpisode(sessionId, { on: request?.on, original: request?.original, fallback: request?.fallback })
                            : { ok: false, reason: 'engine-unavailable' });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120) });
                    }
                });
                return;
            }
            // The play button's route: queue ONE auto-continue into a conversation.
            // Same fence as /manual above, the same body discipline (capped, torn
            // requests answered), and the same engine choke point — this is a
            // thinner sibling of /manual, not a second write path.
            if (req.method === 'POST' && route === '/conversation-mode/continue') {
                // The ONE guarded reply helper, defined before the body readers so
                // the error/aborted listeners (which fire outside `end`) share it:
                // on a torn request `aborted` answers first and `error` follows
                // (Node's order: data → aborted → error), and a second writeHead
                // would throw ERR_HTTP_HEADERS_SENT inside an EventEmitter callback
                // — outside the route's try — and the host's fail-loud boot exits
                // the WHOLE process on an uncaught exception.
                const reply = (payload) => {
                    if (res.headersSent || res.writableEnded)
                        return;
                    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(JSON.stringify(payload));
                };
                let body = '';
                let bodyBytes = 0;
                let bodyTooLong = false;
                req.on('data', (chunk) => {
                    if (bodyTooLong)
                        return;
                    bodyBytes += chunk.length;
                    if (bodyBytes > 512) {
                        body = '';
                        bodyTooLong = true;
                        return;
                    }
                    body += chunk;
                });
                req.on('end', async () => {
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        if (typeof request?.sessionId !== 'string' || request.sessionId.length === 0) {
                            reply({ ok: false, reason: 'sessionId is required' });
                            return;
                        }
                        reply(engine?.manualContinue
                            ? await engine.manualContinue(request.sessionId)
                            : { ok: false, reason: 'engine-unavailable' });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120) });
                    }
                });
                req.on('error', () => { try {
                    reply({ ok: false, reason: 'request-error' });
                }
                catch { /* already answered */ } });
                req.on('aborted', () => { try {
                    reply({ ok: false, reason: 'request-aborted' });
                }
                catch { /* already answered */ } });
                return;
            }
            if (req.method === 'GET' && route === '/conversation-mode/sessions') {
                // Same envelope as every sibling: a throw must answer a body, not
                // an empty response (an unhandled rejection here is what the
                // operator saw as an empty list).
                try {
                    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(JSON.stringify(engine?.sessionList
                        ? await engine.sessionList()
                        : { ok: false, reason: 'engine-unavailable', sessions: [] }));
                }
                catch (error) {
                    res.end(JSON.stringify({ ok: false, reason: String(error).slice(0, 120), sessions: [] }));
                }
                return;
            }
            // Wake EVERY idle conversation in one bounded batch (the "wake
            // everything" button). The optional body carries `unarchive`: the
            // Host refuses every turn of an archived conversation, so waking one
            // without lifting that gate writes a `blocked` turn and nothing else.
            if (req.method === 'POST' && route === '/conversation-mode/revive-all') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    let request = {};
                    try {
                        request = JSON.parse(body || '{}') ?? {};
                    }
                    catch {
                        request = {};
                    }
                    try {
                        reply(engine?.reviveAll
                            ? await engine.reviveAll({ unarchive: request?.unarchive === true })
                            : { ok: false, reason: 'engine-unavailable', results: [] });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120), results: [] });
                    }
                });
                return;
            }
            if (req.method === 'POST' && route === '/conversation-mode/revive') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '[]');
                        const ids = Array.isArray(request) ? request : request?.ids ?? [];
                        reply(engine?.reviveByIds
                            ? await engine.reviveByIds(ids, { unarchive: Array.isArray(request) ? false : request?.unarchive === true })
                            : { ok: false, reason: 'engine-unavailable', results: [] });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120), results: [] });
                    }
                });
                return;
            }
            if (req.method === 'GET' && route === '/conversation-mode/state') {
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                const snapshot = engine?.inspect?.() ?? { enabled: false, mode: 'fallback', lane: [], waiting: [], demoted: [] };
                // The cost-meter's coding-plan surface, keys only: the profile
                // editor's watched-buckets picker offers exactly the
                // `provider:window` windows the meter currently knows. Read-only,
                // behind the same fence as the snapshot, and absent (not an empty
                // object) when the meter is missing so the page can tell the two
                // apart.
                let costMeter;
                try {
                    const meter = ctx.get('costMeter');
                    const state = meter === undefined || meter === null || typeof meter.getLocalState !== 'function'
                        ? undefined
                        : await meter.getLocalState();
                    const plans = state?.codingPlans;
                    if (plans !== undefined && plans !== null && typeof plans === 'object') {
                        costMeter = { codingPlans: Object.fromEntries(Object.entries(plans).map(([provider, plan]) => [
                                provider,
                                // OBJECT form (window key -> true), not Object.keys(): the
                                // meter itself exposes windows as an object and
                                // readPlanWindow consumes plan.windows?.[window] the same
                                // way — serializing a key ARRAY here made the page
                                // enumerate array indexes ("zai:0").
                                { windows: Object.fromEntries(Object.keys(plan?.windows ?? {}).map((window) => [window, true])) },
                            ])) };
                    }
                }
                catch (error) {
                    logger.warn(`conversation mode: cost-meter key read failed: ${String(error)}`);
                }
                res.end(JSON.stringify({ ...snapshot, ...(costMeter === undefined ? {} : { costMeter }), legacyTakeover: { ...legacyTakeover, imported: [...legacyTakeover.imported] } }));
                return;
            }
            // Hot archive: registry-driven, no stop window. Body {sessionId} or {ids:[...]}.
            if (req.method === 'POST' && route === '/conversation-mode/archive') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        const ids = Array.isArray(request) ? request : Array.isArray(request?.ids) ? request.ids : (request?.sessionId ? [request.sessionId] : []);
                        if (ids.length === 0) {
                            reply({ ok: false, reason: 'ids or sessionId is required' });
                            return;
                        }
                        reply(engine?.archiveSessions
                            ? await engine.archiveSessions(ids)
                            : { ok: false, reason: 'engine-unavailable', results: [] });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120), results: [] });
                    }
                });
                return;
            }
            // Hot unarchive: the reverse. Body {sessionId} or {ids:[...]}.
            if (req.method === 'POST' && route === '/conversation-mode/unarchive') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        const ids = Array.isArray(request) ? request : Array.isArray(request?.ids) ? request.ids : (request?.sessionId ? [request.sessionId] : []);
                        if (ids.length === 0) {
                            reply({ ok: false, reason: 'ids or sessionId is required' });
                            return;
                        }
                        reply(engine?.unarchiveSessions
                            ? await engine.unarchiveSessions(ids)
                            : { ok: false, reason: 'engine-unavailable', results: [] });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120), results: [] });
                    }
                });
                return;
            }
            // Hot rename through the host's session-title service. Body {sessionId, title}.
            if (req.method === 'POST' && route === '/conversation-mode/rename') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        if (!request?.sessionId || !request?.title) {
                            reply({ ok: false, reason: 'sessionId and title are required' });
                            return;
                        }
                        reply(engine?.renameSession
                            ? await engine.renameSession(request.sessionId, request.title)
                            : { ok: false, reason: 'engine-unavailable' });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120) });
                    }
                });
                return;
            }
            // Brief injection into an attached conversation. Body {sessionId, text}.
            if (req.method === 'POST' && route === '/conversation-mode/brief') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', async () => {
                    const reply = (payload) => {
                        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                        res.end(JSON.stringify(payload));
                    };
                    try {
                        const request = JSON.parse(body || '{}') ?? {};
                        if (!request?.sessionId || typeof request?.text !== 'string') {
                            reply({ ok: false, reason: 'sessionId and text are required' });
                            return;
                        }
                        reply(engine?.injectBrief
                            ? await engine.injectBrief(request.sessionId, request.text)
                            : { ok: false, reason: 'engine-unavailable' });
                    }
                    catch (error) {
                        reply({ ok: false, reason: String(error).slice(0, 120) });
                    }
                });
                return;
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'not found' }));
        };
        // Keep the registration's disposer: a host-module reload disposes this
        // fiber and re-applies the plugin, and the web server rejects a duplicate
        // prefix route, so the route must leave the table with the fiber.
        const disposers = [];
        try {
            disposers.push(webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }));
        }
        finally {
            scoped.effect(() => () => {
                for (const dispose of disposers) {
                    try {
                        dispose();
                    }
                    catch { }
                }
            });
        }
        logger.info(`routes ready under ${ROUTE_PREFIX}`);
    });
    // ---- settings: take the policy over from the old plugin -----------------
    //
    // Runs after the loader has settled (settings still filters this fiber out
    // during activation) and is best effort: a failure is logged and never
    // blocks the boot. The loader is read through the service face — cordis 4
    // removed `ctx.root`, and reading it in a plugin fiber throws before the
    // takeover ever starts. MUT:legacy-loader-face
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.settings;
        if (typeof settings?.describe !== 'function' || typeof settings?.update !== 'function')
            return;
        const loader = ctx.get('loader');
        const settled = typeof loader?.await === 'function' ? loader.await() : undefined;
        Promise.resolve(settled).then(async () => {
            const result = await takeOverLegacySettings(settings);
            legacyTakeover = { ...result, at: Date.now(), note: result.error === null ? 'done' : 'failed: ' + result.error.slice(0, 120) };
            if (result.error !== null)
                logger.warn(`legacy settings takeover failed: ${result.error}`);
            else
                logger.info(`conversation mode: took over legacy settings (${result.imported.length} key(s) imported, old policy ${result.disabledOld ? 'switched off' : 'left as it was'})`);
        }).catch((error) => logger.warn(`legacy settings takeover failed: ${String(error)}`));
    });
}
