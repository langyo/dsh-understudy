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
// The native Settings → Plugins form on dsh >= 0.2. `Config` is what cordis
// and dsh read; the `schema` alias remains for older consumers.
/** Conversation-mode fields: one global policy, edited as plain values. */
const MODE_FIELDS = {
    /** Master switch for the exhaustion policy. */
    conversationModeEnabled: z.boolean().default(true).description('Apply the plan-exhaustion policy to every conversation (main sessions and subagents)'),
    /** `fallback` steps down a lane; `pause` holds until the plan resets. */
    conversationModeStrategy: z.union([z.const('fallback'), z.const('pause')]).default('fallback')
        .description('What to do when a plan runs out: step down the model lane, or pause until it resets'),
    /** Candidate routes, highest priority first, one `provider/model[/effort]` per line. */
    conversationModeLane: z.string().default('zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017')
        .description('Fallback lane (highest priority first, one provider/model[/effort] per line)'),
    /**
     * Extra schedules layered over the all-day lane, as JSON:
     * `[{ name, windows: ['HH:MM-HH:MM', ...], lane: 'provider/model per line' }]`.
     * The LAST entry wins, so adding one profile is enough to carve peak hours
     * out of the default lane.
     */
    conversationModeProfiles: z.string().default('')
        .description('Extra schedules over the all-day lane (JSON: name, windows, lane; the last matching one wins)'),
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
export function apply(ctx, config) {
    const logger = ctx.logger(name);
    /** Live conversation-mode engine; undefined until installed. */
    let engine = null;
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
        // `Session` (dsh-session/src/index.ts:498). Resolve it through the host's
        // own module graph and hand it over: calling `session.appendPluginRecord`
        // would be a silent no-op, so the durable demotion record would never be
        // written and a restart would lose the way back to the plan model.
        let appendRecord = null;
        try {
            const sessionModule = hostRequire('@deepseek-ai/dsh-session');
            if (typeof sessionModule?.appendPluginRecord === 'function') {
                appendRecord = sessionModule.appendPluginRecord;
            }
        }
        catch (error) {
            logger.warn(`conversation mode: durable records unavailable (${String(error)}); a restart will not restore demoted routes`);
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
                res.end(JSON.stringify(engine?.inspect?.() ?? { enabled: false, mode: 'fallback', lane: [], waiting: [], demoted: [] }));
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
}
