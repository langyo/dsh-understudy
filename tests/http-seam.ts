#!/usr/bin/env node
/**
 * The HTTP SEAM pin: POST /conversation-mode/manual through the REAL route
 * handler in src/host/index.ts, with the REAL engine installed behind it.
 *
 * Why this exists: the other two layers both bypass the HTTP fence — the
 * engine tests call manualEpisode directly, and client-pins stub fetch — so a
 * fence that refused (or a forward that dropped) the fallback key passed every
 * one of them while the row's picker write died in production with
 * "sessionId and on or original are required". This seam drives the handler
 * itself, with a minimal req/res stub, and asserts:
 *
 *   1. a body with {sessionId, fallback:{provider,model}} passes the fence and
 *      lands the session on the fallback target (the forward is complete);
 *   2. a body with only {sessionId} is refused at the fence, with the message
 *      naming all three keys (the fence lets fallback through);
 *   3. {sessionId, on:true} still passes (the episode keys are unchanged);
 *   4. {sessionId, original:{...}} still passes while demoted;
 *   5. an empty body is refused.
 *
 * Dependency-free (node builtins only), like the rest of npm run check.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
function A(name, cond, extra?: string) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

// ---- the fixture: a host-shaped ctx whose webServer.register captures the
// prefix handler, and whose agents registry holds the fixture sessions the
// REAL engine acts on.

interface FixtureAgent {
  selection: { provider: string; model: string }
  selected: Array<{ provider: string; model: string }>
  followed: string[]
  model: { current(): { provider: string; model: string }; select(next: any): void }
  followup(message: string): void
}
const agents = new Map<string, FixtureAgent>()
function makeAgent(id: string, blank = false): FixtureAgent {
  const agent: any = {
    selection: { provider: 'user-plan', model: 'big-model' },
    selected: [],
    followed: [],
  }
  // A session log the resolved package-level writer can append to — the real
  // writer takes (session, type, data) and appends an ignorable event; without
  // a session the writer has nothing to write and every record degrades.
  agent.session = {
    __events: [],
    get seq() { return agent.session.__events.length },
    eventAt(seq: number) { return agent.session.__events[seq] },
    append(type: string, data: unknown) { const e = { type, data }; agent.session.__events.push(e); return e },
  }
  agent.model = {
    current: () => ({ ...agent.selection }),
    select(next: any) { agent.selection = { ...next }; agent.selected.push({ ...next }) },
  }
  agent.followup = (message: string) => { agent.followed.push(message) }
  if (!blank) {
    // A conversation that EXISTS in the host has run at least one turn; the
    // composer's blank draft is the exception, and the engine's never-started
    // nudge guard (sendInto) must see the difference.
    // MUT:new-chat-nudge-guard — the s3b/s3c pair below pins both directions.
    agent.session.__events.push(
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    )
  }
  agents.set(id, agent)
  return agent
}

const registered: Array<{ kind?: string; path?: string; handler?: unknown }> = []
const NOW = 1_000_000_000_000
const config = {
  conversationModeEnabled: true,
  conversationModeLane: 'zai-coding-cn/glm-5.3-flash\ncelestia/deepseek-v4.1-flash-1017',
  conversationModeBuckets: 'zai:fiveHour',
  conversationModeWakeBatch: 1,
  conversationModeBootFastLane: false,
  conversationModeWakeIntervalMs: 4000,
  conversationModeResumeText: '',
}
const planWindows = {
  zai: { windows: { fiveHour: { percent: 100, resetsAt: new Date(NOW + 3_600_000).toISOString() } } },
}
const ctx = {
  get(name: string) {
    if (name === 'agents') return { get: (id: string) => agents.get(id), list: () => [...agents.values()] }
    if (name === 'costMeter') return { getLocalState: async () => ({ codingPlans: planWindows }) }
    if (name === 'connection') return { requestRejection: () => undefined }
    return undefined
  },
  on(_key: string, _fn: (...args: any[]) => void) { return () => {} },
  effect(fn: () => () => void, _label?: string) { const d = fn(); void d },
  inject(deps: string[], fn: (scope: Record<string, any>) => void) {
    if (deps.length === 1 && deps[0] === 'webServer') {
      // The scope itself is the face: scoped.get('webServer') returns the
      // registration face, and a prefix registration is what this seam pins.
      // scoped.effect owns the registration's disposer.
      fn({
        get: () => ({ register: (opts: any) => { registered.push(opts); return () => {} } }),
        effect(fn2: () => () => void) { const d = fn2(); void d },
      })
      return
    }
    // settings face absent: the takeover injection returns early.
    if (deps.length === 1 && deps[0] === 'settings') { fn({ get: () => null }); return }
    // agents/costMeter go through ctx.get above; the engine's scope face only
    // needs to exist.
    fn({ get: (name: string) => ctx.get(name), list: () => [...agents.values()] })
  },
  logger() { return { info() {}, warn() {}, error() {} } },
}

/** One request through the captured handler; resolves with the JSON reply. */
async function post(body: unknown): Promise<{ status?: number; text?: string; json?: any }> {
  const handler = registered[registered.length - 1]?.handler as
    ((req: any, res: any) => Promise<void>) | undefined
  if (typeof handler !== 'function') throw new Error('no handler was registered')
  const payload = JSON.stringify(body)
  const req = {
    method: 'POST',
    url: '/plugins/dsh-understudy/conversation-mode/manual',
    headers: {},
    on(kind: string, fn: (chunk?: unknown) => void) {
      if (kind === 'data') fn(payload)
      if (kind === 'end') fn()
      return req
    },
  }
  const chunks: string[] = []
  let status: number | undefined
  const res = {
    writeHead(code: number, headers?: unknown) { status = code; void headers },
    end(text?: string) { if (typeof text === 'string') chunks.push(text) },
    headersSent: false,
    writableEnded: false,
  }
  await handler(req, res)
  const text = chunks.join('')
  let json: any
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status, text, json }
}

// Load the COMPILED host half: the seam must exercise what ships, and the
// route gate lives in the compiled handler exactly as in the source.
const host = await import(join(root, 'dist', 'host', 'index.js'))
A('dist/host/index.js imports', typeof host?.apply === 'function', 'apply face present')

// apply() installs the engine through ctx.effect and captures the handler
// through the webServer injection — run both synchronously like cordis would.
;(host as any).apply(ctx, config)
const route = registered.find((entry) => entry.kind === 'prefix' && entry.path === '/plugins/dsh-understudy')
A('the prefix route handler is captured', route !== undefined && typeof route?.handler === 'function',
  JSON.stringify(registered.map((entry) => entry.kind + ':' + entry.path)))

// 1 — the seam the report missed: the fallback key passes the fence, reaches
// the engine through the forward, and the target lands.
const s1 = makeAgent('s1')
const fbAnswer = await post({ sessionId: 's1', fallback: { provider: 'pick-prov', model: 'pick-model' } })
A('a fallback write passes the fence and sets the session target',
  fbAnswer.json?.ok === true && fbAnswer.json?.moved === false,
  JSON.stringify(fbAnswer.json))
const s1Target = await post({ sessionId: 's1', on: true })
A('and the next demotion lands on the forwarded target, not lane[0]',
  s1Target.json?.ok === true && s1.selection.provider === 'pick-prov' && s1.selection.model === 'pick-model',
  JSON.stringify({ reply: s1Target.json, route: s1.selection }))

// 2 — the fence: a bare sessionId is refused, naming all three keys.
const bare = await post({ sessionId: 's2' })
A('a body with only sessionId is refused by the fence',
  bare.json?.ok === false
    && bare.json?.reason === 'sessionId and on, original or fallback are required',
  JSON.stringify(bare.json))

// 3 — the episode keys are unchanged by the fence widening.
const s3 = makeAgent('s3')
const onAnswer = await post({ sessionId: 's3', on: true })
A('an episode toggle still passes the fence with the on key',
  onAnswer.json?.ok === true && s3.selection.provider === 'zai-coding-cn',
  JSON.stringify({ reply: onAnswer.json, route: s3.selection }))

// 3b — the never-started guard at the seam: the composer creates the session
// BEFORE the first message, and the row's on/off round trip on that BLANK
// conversation used to send the restore carry-on into it — an untitled
// conversation whose only content was the plugin's own message (the
// 2026-12-28 new-chat bug). A blank session (no turn boundary) is restored
// WITHOUT a message; a started one keeps the carry-on. MUT:new-chat-nudge-guard
const s3b = makeAgent('s3b', true)
await post({ sessionId: 's3b', on: true })
const s3bOff = await post({ sessionId: 's3b', on: false })
A('a blank conversation is restored without a message',
  s3bOff.json?.ok === true && s3bOff.json?.restored === true
    && s3b.selection.provider === 'user-plan' && s3b.followed.length === 0,
  JSON.stringify({ reply: s3bOff.json, route: s3b.selection, followed: s3b.followed }))
const s3c = makeAgent('s3c')
await post({ sessionId: 's3c', on: true })
const s3cOff = await post({ sessionId: 's3c', on: false })
A('a started conversation keeps the restore carry-on',
  s3cOff.json?.ok === true && s3cOff.json?.restored === true && s3c.followed.length === 1,
  JSON.stringify({ reply: s3cOff.json, followed: s3c.followed }))

// 4 — the original re-point, demoted (the fence must forward it too). The
// seam's job is the fence, not the writer: this deployment's hostRequire
// cannot resolve @deepseek-ai/dsh-session, so the engine answers the labelled
// no-durable-writer degradation — which itself proves the key REACHED the
// engine (a dropped key would have come back as the fence's refusal).
const originalAnswer = await post({ sessionId: 's3', original: { provider: 'other-plan', model: 'alt-model' } })
A('an original re-point still passes the fence while demoted',
  (originalAnswer.json?.ok === true && originalAnswer.json?.moved === true)
    || originalAnswer.json?.reason === 'no-durable-writer',
  JSON.stringify(originalAnswer.json))

// 4b — the CLEAR through HTTP: {fallback: null} must pass the fence and
// reach the engine as a first-class clear (ok, no move), never the fence's
// refusal and never a dropped key. The writer-less deployment answers
// persisted: false — the seam pins the fence and forward, the durability
// of the clear record is the engine suite's T-fb8 pin. MUT:http-fallback-clear
const clearSet = await post({ sessionId: 's3', fallback: { provider: 'clear-prov', model: 'clear-model' } })
A('a target set passes the fence before the clear (fixture precondition)',
  clearSet.json?.ok === true && clearSet.json?.moved === false,
  JSON.stringify(clearSet.json))
const clearAnswer = await post({ sessionId: 's3', fallback: null })
A('the HTTP clear (fallback: null) passes the fence as a first-class clear',
  clearAnswer.json?.ok === true && clearAnswer.json?.moved === false
    && clearAnswer.json?.persisted === false,
  JSON.stringify(clearAnswer.json))

// 5 — nothing at all is refused (malformed body).
const empty = await post({})
A('an empty body is refused by the fence',
  empty.json?.ok === false
    && empty.json?.reason === 'sessionId and on, original or fallback are required',
  JSON.stringify(empty.json))

// 5b — the writer resolution, pinned at the SEAM (the fence proves nothing
// about the writer; the live 0.1.2 report did: resolving the old id alone
// answered no-durable-writer on every demoted-session write). The resolver
// must carry BOTH candidate ids — store first, old id fallback — and the
// seam ctx carries a writer, so the original re-point above may not answer
// the labelled degradation any more.
{
  const hostSource = readFileSync(join(root, 'src', 'host', 'index.ts'), 'utf8')
  A('the durable writer resolves across BOTH host package ids (store first)',
    hostSource.includes("'@deepseek-ai/dsh-session-store'")
      && hostSource.includes("'@deepseek-ai/dsh-session'")
      && hostSource.indexOf("'@deepseek-ai/dsh-session-store'")
        < hostSource.indexOf("'@deepseek-ai/dsh-session'"),
    'store-first resolution pinned')
  // The seam process cannot reach the dsh dependency tree (no argv[1], the
  // dist import resolves inside the worktree), so the route here answers the
  // LABELLED degradation — which is itself the contract: a host with neither
  // package must say so, not silently lose records.
  const demoted = makeAgent('seam-durable')
  await post({ sessionId: 'seam-durable', on: true })
  const repoint = await post({ sessionId: 'seam-durable', original: { provider: 'other-plan', model: 'alt-model' } })
  A('a host with neither package answers the labelled no-durable-writer, not silence',
    repoint.json?.ok === false && repoint.json?.reason === 'no-durable-writer',
    JSON.stringify(repoint.json))
  // Behavioural twin, driving the SHIPPED resolver (cut from the host source
  // the way client-pins cuts its functions): the store id wins when it carries
  // the export, the old id covers a host that still exports it there, and a
  // host with neither yields null — the three arms the live bug sat between.
  {
    const at = hostSource.indexOf('function resolveAppendRecord(')
    const open = hostSource.indexOf('{', at)
    let depth = 0
    let body: string | null = null
    for (let i = open; i < hostSource.length; i += 1) {
      if (hostSource[i] === '{') depth += 1
      else if (hostSource[i] === '}') { depth -= 1; if (depth === 0) { body = hostSource.slice(open + 1, i); break } }
    }
    A('the resolver is cuttable from the host source', body !== null)
    if (body !== null) {
      const run = new Function('ids', 'require_', body) as (ids: string[], require_: (id: string) => any) => unknown
      const storeWriter = () => 'store'
      const oldWriter = () => 'old'
      const pickStore = run(['store', 'old'], (id: string) => id === 'store' ? { appendPluginRecord: storeWriter } : (() => { throw new Error('MODULE_NOT_FOUND') })())
      const pickOld = run(['store', 'old'], (id: string) => id === 'old' ? { appendPluginRecord: oldWriter } : (() => { throw new Error('MODULE_NOT_FOUND') })())
      const pickNone = run(['store', 'old'], () => { throw new Error('MODULE_NOT_FOUND') })
      A('the resolver picks the STORE export first (the 0.3 host tree)',
        pickStore === storeWriter)
      A('the resolver falls back to the OLD id (pre-0.3 hosts keep durability)',
        pickOld === oldWriter)
      A('the resolver answers null only when NEITHER package exports it',
        pickNone === null)
    }
  }
}

// Source-level guard: the forward carries all three keys. A key dropped from
// the forwarded OBJECT only would still pass the behavioral pins above (the
// engine answers whatever arrives), so the forward shape is pinned on the
// source, the same way the fence is pinned by the live probe above.
const hostSource = readFileSync(join(root, 'src', 'host', 'index.ts'), 'utf8')
const forward = new RegExp('manualEpisode\\(sessionId,[\\s\\S]{0,260}?\\{\\s*on: request\\?\\.on,\\s*original: request\\?\\.original,\\s*fallback: request\\?\\.fallback\\s*\\}\\)').test(hostSource)
A('the forward carries all three keys (on, original, fallback)',
  forward,
  'forward shape pinned on the source')

// The continue route rides the SAME fence and the same guarded reply shape:
// a route outside the fence is unauthenticated, one without the idempotent
// guard double-replies on a torn request. The engine call is pinned too —
// the route must reach manualContinue, the sendInto choke point, never a (MUT:http-continue-route)
// private send path.
{
  const at = hostSource.indexOf("route === '/conversation-mode/continue'")
  const end = hostSource.indexOf("route === '/conversation-mode/sessions'", at)
  const block = at > 0 && end > at ? hostSource.slice(at, end) : ''
  A('the continue route sits behind the same fence with the guarded reply and reaches manualContinue',
    at > 0 && end > at
      && /const reply = \(payload\) => \{\s*if \(res\.headersSent \|\| res\.writableEnded\) return/.test(block)
      && block.includes('engine?.manualContinue')
      && block.includes("typeof request?.sessionId !== 'string' || request.sessionId.length === 0"),
    JSON.stringify({ at, end, block: block.length }))
}

if (failures > 0) {
  console.error('http-seam: ' + failures + ' failure(s)')
  process.exit(1)
}
console.log('http-seam: ok')
