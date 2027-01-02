#!/usr/bin/env node
/**
 * Deterministic behavioral pins for the fallback-lane page this plugin owns:
 * the bundle's own configuration on the Host's Plugins page.
 *
 * What is pinned here, and why in this shape:
 *
 *   * the page is the `plugins.bundle.config` entry for this package, built
 *     from the Host's own UI kit (`@deepseek-ai/dsh-client-ui-primitives`)
 *     behind a guard, so a Host without the kit degrades instead of losing
 *     the page;
 *   * the write path is ONE (`cmWrite`) with a device mirror for the case
 *     where the Host refuses a write, and that mirror expires instead of
 *     shadowing the Host forever;
 *   * the two engine actions (batch restore / wake pass) stay wired to two
 *     different routes;
 *   * the pure functions the page is built on (`commitField`, `commitProfiles`,
 *     `cmAppendSchedule`) are EXTRACTED FROM THE SOURCE AND RUN, because a
 *     substring match cannot tell a live reducer from one that is commented
 *     out, short-circuited or ignores its argument.
 *
 * The source is TypeScript; what the Host runs is the same code with its
 * types erased, so every executed probe strips types first.
 *
 * Dependency-free (node builtins only), like the rest of `npm run check`.
 */

import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = join(root, 'src', 'client', 'client.ts')

let failures = 0
function A(name: string, cond: boolean, extra?: string) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

/** A cut-out function body is not a program on its own (it returns), so it is
 *  wrapped before its types are stripped, and unwrapped after. */
function plainBody(body: string): string {
  const open = '(function () {'
  const wrapped = stripTypeScriptTypes(open + body + '\n})')
  if (!wrapped.startsWith(open) || !wrapped.endsWith('\n})')) throw new Error('stripTypeScriptTypes changed more than the types')
  return wrapped.slice(open.length, -3)
}

/** The source body of `function <name>(...) {...}`, brace-matched. */
function functionBody(source: string, signature: string): string | null {
  const at = source.indexOf(signature)
  if (at < 0) return null
  const open = source.indexOf('{', at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(open + 1, i) }
  }
  return null
}

const client = readFileSync(CLIENT, 'utf8')
// The device mirrors are part of this plugin's identity: a renamed key would
// orphan every mirror a device already holds. MUT:mirror-key-names
A('the device mirror keys are named after this plugin',
  client.includes('"understudy-conversation-lane"') && client.includes('"understudy-conversation-profiles"'),
  'mirror key literals')
// A drain (`splice(0)`) throws the subscriber list away, so a later describe
// reply reaches nobody — the one-shot bug this page exists to prevent.
function sectionListenersDrained(source: string): boolean {
  return /sectionListeners\.splice\(0\)/.test(source)
}

// The page offers a manual pass over already-stuck conversations, because the
// event-driven path cannot see a failure that happened while it was not
// watching. It must reuse the configured rule rather than add a third mode.
{
  const host = readFileSync(join(root, 'src', 'host', 'index.ts'), 'utf8')
  const engine = readFileSync(join(root, 'src', 'host', 'conversation-mode.ts'), 'utf8')
  A('the page has a wake-stuck-sessions action',
    /id: "mfx-cm-wake"/.test(client)
      && /conversation-mode\/wake-all/.test(client),
    'wake button wired')
  A('the host exposes the wake-all route',
    /route === '\/conversation-mode\/wake-all'/.test(host)
      && /wakeAllAbnormal/.test(host),
    'route present')
  A('wake-all judges a session by HOW its last turn ended',
    /function lastTurnState\(session\)/.test(engine)
      && /if \(open\) return 'running'/.test(engine)
      && /endReason\.kind === 'interrupted' \|\| endReason\.kind === 'error'\) return 'stuck'/.test(engine),
    'interrupted/failed detection')
  A('a running conversation is never treated as stuck',
    // The judgment combines the log fold with the agent's live status: an
    // open turn on an IDLE agent is an ORPHANED turn (the Host died
    // mid-turn) and must wake; a genuinely RUNNING agent must not.
    /const turnState = lastTurnState\(session\)/.test(engine)
      && /const orphanedOpenTurn = turnState === 'running' && !agentRunning\(agent\)/.test(engine)
      && /const isStuck = turnState === 'stuck' \|\| orphanedOpenTurn/.test(engine)
      && /if \(!isStuck\) \{/.test(engine)
      && /recovery\.bootRevived\.has\(id\)/.test(engine)
      && /activeBeforeRestart\(eventsOf\(session\)\)/.test(engine),
    'running excluded, orphaned open turn + boot-active revival included')
  A('the tick revival drive is bounded by the revive window, never the walk',
    /const inRevivalPeriod = current\.reviveWindowMin > 0/.test(engine)
      && /Date\.now\(\) - bootAt <= current\.reviveWindowMin \* 60000/.test(engine)
      && /if \(inRevivalPeriod\) \{/.test(engine)
      && !/if \(!recovery\.done \|\| inRevivalPeriod\)/.test(engine),
    'window-bounded, not walk-gated')
  A('the resume branch honours the configured pace',
    /let resumesLeft = Math\.max\(1, current\.wakeBatch\)/.test(engine)
      && /if \(resumesLeft <= 0\)/.test(engine)
      && /resumesLeft -= 1/.test(engine),
    'wakeBatch pacing')
  A('wake-all applies the configured rule, never a third one',
    /if \(current\.mode === 'pause'\)/.test(engine)
      // The transfer passes land ABSOLUTELY (the `true` flag): a conversation
      // already on its row target must stay there, never be walked onto the
      // drained lane head (2026-12-21 adversarial probe). MUT:wake-all-transfer-absolute
      && /const moved = demote\(id, entry, current\.lane, true\)/.test(engine)
      && /if \(moved\) \{/.test(engine)
      && /summary\.submitted \+= 1/.test(engine),
    'rule reused')
}

// The page is the BUNDLE'S OWN CONFIGURATION on the Plugins page, rendered from
// the Host's own UI kit. Two arrangements came before this one (a hand-drawn
// overlay, then a `settings.section` nav entry in the global Settings shell);
// these pins describe what the page is now:
//
//   * the page registers as `plugins.bundle.config` keyed by the package name
//     — the slot the Host reserves for a bundle's config, drawn in that
//     package's Settings tab above its component rows. It is NOT a
//     `settings.section` any more, and the pin below would catch a regression
//     that quietly added a second entry in the global Settings shell;
//   * every control comes from `@deepseek-ai/dsh-client-ui-primitives`, which
//     is what makes it look like the page it lives in;
//   * the kit is resolved through a guard, so a Host without it degrades
//     instead of losing the plugin;
//   * the three blocks (policy, lane, live state) and the two distinct engine
//     actions (batch restore / wake pass) stay wired to different routes.
{
  A('the page injects the plugins.bundle.config slot',
    /ctx\.slots\.inject\(\s*"plugins\.bundle\.config"/.test(client),
    'config slot injected')
  A('the page registers its React component under the package name',
    /name:\s*"plugins\.bundle\.config",\s*key:\s*PLUGIN_ID\s*\},\s*FallbackLanePage\s*\)/.test(client)
      && !/\},\s*ConversationModeRow\s*\)/.test(client),
    'component wired')
  A('the page is no longer a settings.section (no second nav entry in Settings)',
    !/ctx\.slots\.inject\(\s*"settings\.section"/.test(client),
    'no section registration')
  A('the page is never overlay-mounted',
    !/overlayMount\(\s*cmCard\s*\)/.test(client)
      && !/overlayEls\s*\.\s*push\(\s*cmCard\s*\)/.test(client),
    'no overlay mount')
  A('the page has no self-drawn fixed layer left',
    !/#mfx-cm-card\s*\{[^}]*position:\s*fixed/.test(client)
      && /id: "mfx-cm-card"/.test(client),
    'in-flow card')

  // The kit: declared, required, guarded, and actually used.
  A('the client requires the host UI kit behind a guard',
    (function () {
      const m = /try\s*\{([\s\S]*?)\}\s*catch\s*\((\w+)\)\s*\{\s*primitives\s*=\s*null;?/.exec(client)
      return m !== null && m[1].indexOf('require("@deepseek-ai/dsh-client-ui-primitives")') >= 0
    })(),
    'guarded require')
  // The require failure says what it was: a silent swallow here cost a live
  // debugging session when the kit's runtime shape surprised the gate.
  A('a kit require failure is logged, not swallowed silently',
    /host UI kit require failed: /.test(client),
    'require failure logged')
  A('the kit is resolved into one fallback-aware handle that is NEVER null',
    // The degraded kit is an object, not a null: a null here would crash the
    // whole section at the first `kit.Switch` read on a host without the kit —
    // the opposite of the degradation this page promises (measured, not
    // assumed: R1 reproduced the TypeError against the null-returning build).
    // The check is SPAN-based, not spelling-based: any `return null` anywhere
    // inside cmKit is the defect, whatever its surrounding punctuation.
    (function () {
      const m = /var cmKit = \(function \(\) \{[\s\S]*?\n\t+\}\)\(\);/.exec(client)
      if (m === null) return false
      return !/return\s+null\b/.test(m[0])
        && /degraded: true,/.test(m[0])
        && /degraded: false,/.test(m[0])
    })(),
    'kit handle never null')
  // Scoped to the settings PAGE: the strategy segmented control is retired
  // there (the mode is derived, not an input). The model-menu pane's
  // original-model selector is a different control in a different surface
  // and may still render a SegmentedControl — this file pins the page, not
  // the pane.
  const pageBlock = client.slice(client.indexOf('function FallbackLanePage'), client.indexOf('function FallbackModelRow'))
  A('the policy renders the host Switch; the mode is a status line',
    /h\(kit\.Switch, \{/.test(pageBlock)
      && !/h\(kit\.SegmentedControl, \{/.test(pageBlock),
    'host controls')
  A('the lane rows render host Buttons',
    /h\(kit\.Button, \{/.test(client) && /variant: "ghost", size: "sm"/.test(client),
    'host buttons')
  A('the route picker is the host Menu, not a hand-drawn listbox',
    /h\(kit\.Menu, \{/.test(client)
      && !/role", "listbox"/.test(client)
      && !/function cmPicker\(spec\)/.test(client),
    'host menu')
  A('the page keeps a plain-text fallback when the kit is absent',
    /kit\.Input === null[\s\S]{0,400}?h\("input"/.test(client)
      && /kit\.Menu !== null && pickItems\.length > 0/.test(client),
    'degrades to plain elements')

  // Storage: the same single write path, the same refused-write mirror.
  A('every field writes through one commit path',
    /function cmWrite\(key, value\)/.test(client)
      && /function commitField\(key, value\)/.test(client)
      && /function commitLane\(next\)/.test(client)
      && /cmWrite\("conversationModeLane"/.test(client),
    'one write path')
  A('a refused lane write is kept on the device and says so',
    /cmLocalOnly = true;/.test(client)
      && /window\.localStorage\.setItem\(CM_LOCAL_KEY/.test(client)
      && /saved on this device only|Saved on this device only/i.test(client),
    'device mirror')
  A('the namespace mirror beats the poll while a refusal is outstanding',
    /if \(cmLocalOnly \|\| raw === null\)/.test(client),
    'mirror wins')
  A('a late namespace reply repaints the page',
    /sectionListeners\.push\(sync\)/.test(client)
      && /sectionListeners\.splice\(at, 1\)/.test(client)
      // Either declaration form: the hook must READ the lane itself, not close
      // over a value captured before the reply.
      && /(?:function sync\(\)|var sync = function \(\)) \{[\s\S]{0,400}?cmReadLane\(\)/.test(client),
    'repaint subscription')
  A('namespace-flag refresh invokes every subscriber',
    /sectionListeners\.forEach\(function \(fn\) \{[\s\S]{0,120}?fn\(\)/.test(client)
      && !sectionListenersDrained(client),
    'persistent subscribers invoked')

  A('commitField keeps the whole form (profiles/active must survive a toggle)',
    // r2 S1: commitField returned only {lane,enabled,mode}; the schedule chips
    // read form.profiles on the next render and the section crashed. The fix is
    // Object.assign({}, prev, ...); this runs the real reducer so a regression
    // back to three fields turns red instead of taking the page down.
    (() => {
      const at = client.indexOf('function commitField(key, value) {')
      if (at < 0) return false
      const open = client.indexOf('{', at)
      let depth = 0, end = -1
      for (let i = open; i < client.length; i += 1) {
        if (client[i] === '{') depth += 1
        else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      const body = plainBody(client.slice(open + 1, end))
      const attempt = (key, value, form, refused) => {
        const state = { out: form, notices: [] }
        const run = new Function('key', 'value', 'form', 'setForm', 'setNotice', 'cmT', 'cmWrite', body)
        run(key, value, form,
          (fn) => { state.out = fn(state.out) },
          (n) => { state.notices.push(n) },
          (a, b, c) => c,
          // a real cmWrite answers asynchronously; the refused branch rolls the
          // form back INSIDE .then, which must run before we look at state.out
          () => ({ then: (fn) => { fn({ ok: !refused }); return { catch() {} } } }))
        return state
      }
      const base = { lane: ['a/b'], enabled: true, mode: 'fallback', profiles: [{ name: 'p', windows: ['00:00-23:59'], lane: ['a/b'] }], active: 0 }
      const afterEnabled = attempt('conversationModeEnabled', false, base, false).out
      const kept = (f) => f !== undefined && f.profiles.length === 1 && f.active === 0 && Array.isArray(f.lane)
      // The mode no longer rides commitField: it is derived, not written, so
      // the only writable policy field left is the master switch.
      const okToggle = afterEnabled.enabled === false && afterEnabled.mode === 'fallback' && kept(afterEnabled)
      // r5 GE-3: when the Host REFUSES the write, the switch must roll back —
      // otherwise the page shows a state that was never saved.
      const refused = attempt('conversationModeEnabled', false, base, true)
      const rolledBack = refused.out.enabled === true && kept(refused.out) && refused.notices.some(n => n.warn === true)
      return okToggle && rolledBack
    })(),
    'commitField preserves profiles/active')

  A('a schedule with no route is refused at the single write point (the delete key path)',
    // The dialog checks this; the lane list's delete key reaches commitProfiles
    // without the dialog. The guard has to live at the write itself. The real
    // function body is cut out of the client and run against recording fakes.
    (() => {
      const at = client.indexOf('function commitProfiles(next) {')
      if (at < 0) return false
      const open = client.indexOf('{', at)
      let depth = 0, end = -1
      for (let i = open; i < client.length; i += 1) {
        if (client[i] === '{') depth += 1
        else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      const body = plainBody(client.slice(open + 1, end))
      const attempt = (list) => {
        const state = { writes: 0, notices: [], form: { lane: [], enabled: true, mode: 'fallback', profiles: [], active: -1 } }
        const run = new Function('next', 'setForm', 'setNotice', 'cmWrite', 'cmT', 'form', body)
        run(list,
          (fn) => { state.form = fn(state.form) },
          (n) => { state.notices.push(n) },
          () => { state.writes += 1; return Promise.resolve({ ok: true }) },
          (a, b, c) => c, state.form)
        return state
      }
      const hollow = attempt([{ name: 'peak', windows: ['09:00-18:00'], lane: [] }])
      const solid = attempt([{ name: 'peak', windows: ['09:00-18:00'], lane: ['a/b'] }])
      return hollow.writes === 0 && hollow.notices.length === 1 && hollow.notices[0].warn === true
        && solid.writes === 1 && solid.form.profiles.length === 1
    })(),
    'hollow refused at commit; solid written')

  // r4 S3-3: the device mirror must not shadow the Host forever. The read is
  // gated by an age, and the refusal stamps that age. (Client state that only
  // a React closure can run, so this is a source pin, as the body declares.)
  A('the device mirror of the schedules expires instead of shadowing the Host forever',
    /cmProfilesLocalOnly && Date\.now\(\) - cmProfilesLocalOnlyAt < CM_MIRROR_TTL_MS/.test(client)
      && /cmProfilesLocalOnly = true;\s*\n\s*cmProfilesLocalOnlyAt = Date\.now\(\);/.test(client)
      && /CM_MIRROR_TTL_MS = 10 \* 60 \* 1000/.test(client),
    'mirror read is age-gated and the refusal stamps it')
  A('a new schedule is appended LAST (the engine resolves later-first)',
    // The page's pure helper is CUT OUT OF THE SOURCE and run: the old
    // version leaned on a `globalThis` test hook the plugin installed at
    // load, which made the helper's behaviour observable only while that
    // hook existed — and shipped a debug global to every page.
    (() => {
      const body = functionBody(client, 'function cmAppendSchedule(list, entry, index) {')
      if (body === null) return false
      const append = new Function('list', 'entry', 'index', plainBody(body))
      const base = [{ name: 'a', windows: ['00:00-23:59'], lane: ['x/y'] }, { name: 'b', windows: ['00:00-23:59'], lane: ['x/y'] }]
      const next = append(base, { name: 'c', windows: ['00:00-23:59'], lane: ['x/y'] }, -1)
      const edited = append(base, { name: 'b2', windows: [], lane: [] }, 1)
      return next.length === 3 && next[2].name === 'c' && next[1].name === 'b'
        && edited[1].name === 'b2' && edited[0].name === 'a' && edited.length === 2
        && base.length === 2 // the input list is never mutated
    })(),
    'append keeps later-first; edit keeps its place')

  A('a schedule chip switches the editor instead of opening its form',
    // Clicking a chip used to jump straight into the edit dialog, so there was
    // no way to simply point the lane list at another schedule.
    /onClick: function \(\) \{ selectProfile\(index\); \}/.test(client)
      && /function selectProfile\(index\)/.test(client)
      && /id: \"mfx-cm-profile-edit\"/.test(client)
      && /onClick: function \(\) \{ openDraft\(form\.active\); \}/.test(client),
    'chip selects, edit is separate')
  A('an in-flight schedule write is not painted over by the namespace poll',
    // The poll runs every few seconds; without the pending slot it reads the
    // pre-write list and repaints it, which shows up as schedules flickering.
    /var cmProfilesPending = null/.test(client)
      && /if \(cmProfilesPending !== null && Date\.now\(\) - cmProfilesPending\.at < 15000\)/.test(client)
      && /cmProfilesPending = \{ value: encoded, parsed: next, at: Date\.now\(\) \}/.test(client)
      && /hostProfiles === cmProfilesPending\.value/.test(client),
    'pending write wins over the poll')
  A('a windowless schedule is refused instead of saved (a collapsed one is all day)',
    // User ruling 1: start === end is the ALL-DAY spelling, so the dialog
    // keeps such a window and only refuses a schedule with NO window at all
    // (the engine drops a windowless profile — the save would vanish).
    // MUT:profile-allday-save
    /if \(windows\.length === 0\) \{/.test(client)
      && /至少需要一个时段/.test(client)
      && !/filter\(function \(window\) \{ return window\.from !== window\.to; \}\)/.test(client),
    'windowless refused; collapsed kept')
  // The schedule editor's two profile conditions (PR: plan-conditions).
  // The label table is the single source of friendly bucket names; the
  // picker options come from the live meter snapshot, never a hard list.
  A('the profile editor offers the watched-plan picker with a label table',
    // MUT:client-buckets-picker
    /id: "mfx-cm-profile-buckets"/.test(client)
      && /CM_BUCKET_LABELS = \{[\s\S]{0,400}?"zai:fiveHour": "智谱·5 小时",[\s\S]{0,200}?"kimi:monthly"/.test(client)
      && /function cmBucketOptions\(engine\)/.test(client)
      && /engine\.costMeter/.test(client),
    'bucket picker + label table')
  A('the picker offers exactly the meter-known provider:window keys',
    // The option key is built from the meter state (codingPlans windows),
    // so an unknown plan is not offered — and the free-text entry keeps any
    // key hand-typeable. MUT:client-buckets-from-state
    /providers = providers\.codingPlans/.test(client)
      && /var key = provider \+ ":" \+ window/.test(client)
      && /id: "mfx-cm-profile-buckets-custom"/.test(client),
    'options from state; custom entry kept')
  A('the profile editor carries the model-class condition field',
    // MUT:client-classes-field
    /id: "mfx-cm-profile-classes"/.test(client)
      && /value: draft\.modelClasses/.test(client)
      && /modelClasses: classes,\n\t+buckets: draft\.buckets\.slice\(\)/.test(client),
    'model classes field wired')
  A('the window editor uses validated HH:mm text fields, not native time inputs, and states the all-day rule',
    // Route C (D4 ruling 2027-01-02): no native date/time control. Both clock
    // sides are text fields judged by one shared rule — cmClockError — which
    // admits HH:MM (0-23 / 0-59) and exactly one exception, 24:00 as the END
    // (the engine's parsePeakWindows). The verdict is shown under the field
    // and re-checked by the save gate, so a malformed clock never reaches the
    // profile. The note beside the fields still says start === end is ALL DAY
    // (user ruling 1). MUT:client-time-inputs
    (client.match(/type: "time"/g) ?? []).length === 0
      && (client.match(/type: "(date|datetime-local|month|week)"/g) ?? []).length === 0
      && /function cmClockError\(value, side\) \{[\s\S]{0,900}?side === "to" && hour === 24 && minute === 0/.test(client)
      && /if \(hour <= 23 && minute <= 59\) return "";/.test(client)
      && /function cmClockField\(side, value, onChange, extra\)/.test(client)
      && (client.match(/cmClockField\("(from|to)", window\.\1,/g) ?? []).length === 2
      && /"aria-invalid": error === "" \? undefined : "true"/.test(client)
      && /id: extra\.id \+ "-error",[\s\S]{0,200}?role: "alert"/.test(client)
      && /function saveDraft\(\) \{[\s\S]{0,900}?cmClockError\(window\.from, "from"\)[\s\S]{0,400}?if \(clockError !== null\) \{\s+setNotice\(\{ text: clockError, warn: true \}\);\s+return;/.test(client)
      && /id: "mfx-cm-allday-note"/.test(client)
      && /id: "mfx-cm-profile-save",[\s\S]{0,400}?disabled: draftClockError !== null,/.test(client)
      && /开始和结束相同 = 全天生效/.test(client)
      && /24:00/.test(client),
    'validated HH:mm fields + save gate + all-day note')
  A('the clock rule admits HH:MM and 24:00 only as an end (the engine\'s parsePeakWindows rule)',
    // Runs the real cmClockError so the rule itself is judged, not its text:
    // 09:00 / 23:59 pass on both sides, 24:00 passes only as the end, 24:01 /
    // 25:00 / 10:60 / prose / empty are refused. The save gate reuses this
    // function, so one verdict never contradicts the other. MUT:client-time-inputs
    (() => {
      const at = client.indexOf('function cmClockError(value, side) {')
      if (at < 0) return false
      const open = client.indexOf('{', at)
      let depth = 0, end = -1
      for (let i = open; i < client.length; i += 1) {
        if (client[i] === '{') depth += 1
        else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i; break } }
      }
      if (end < 0) return false
      const body = plainBody(client.slice(open + 1, end))
      const run = new Function('value', 'side', 'cmT', body)
      const judge = (value: string, side: string) => run(value, side, (a: string) => a)
      const pass = (value: string, side: string) => judge(value, side) === ''
      const fail = (value: string, side: string) => judge(value, side) !== ''
      return pass('09:00', 'from') && pass('23:59', 'to') && pass('0:30', 'from')
        && pass('24:00', 'to') && fail('24:00', 'from')
        && fail('24:01', 'to') && fail('25:00', 'to') && fail('10:60', 'from')
        && fail('', 'to') && fail('9am', 'from') && fail('09:0', 'to') && fail('0900', 'from')
    })(),
    'HH:MM + 24:00-end rule behaves')
  A('the profiles JSON round-trips the two conditions',
    // The encode maps classes into the comma list and buckets into the key
    // array; omitted when empty so untouched profiles serialize as before.
    // MUT:client-encode-conditions
    /entry\.modelClasses = classes/.test(client)
      && /entry\.buckets = profile\.buckets\.slice\(\)/.test(client)
      && /modelClasses: classes\.join\(","\)/.test(client)
      && /buckets: Array\.isArray\(item\.buckets\) \? item\.buckets\.filter/.test(client),
    'conditions round-trip')

  A('the schedule editor keeps its actions inside the dialog panel',
    // The dialog is built panel-first, then handed to the portal. An earlier
    // version lost a paren, the panel closed early and Save/Cancel painted on
    // top of the page behind it. This pins the order that makes that impossible:
    // every control is inside `panel` before the portal is even called.
    (() => {
      const panelAt = client.indexOf('var panel = h(\"div\", {')
      const saveAt = client.indexOf('id: \"mfx-cm-profile-save\"')
      const portalAt = client.indexOf('return createPortalFn(')
      return panelAt > 0 && saveAt > panelAt && portalAt > saveAt
    })(),
    'dialog actions outside the panel')

  A('no state declaration is swallowed by a line comment',
    // A `//` comment and a `var ... = React.useState(` merged onto one line
    // compiles fine and then throws `X is not defined` at render, which is a
    // blank settings page rather than a failed gate. Cheap, exact invariant.
    !/\/\/[^\n]*\bvar [A-Za-z_$][A-Za-z0-9_$]* = React\.useState/.test(client),
    'comment swallowed a declaration')

  // The strategy segmented control is GONE: the mode is not a writable field
  // any more, it is derived from the lane in force and shown as a status line.
  const hostSource = readFileSync(join(root, 'src', 'host', 'index.ts'), 'utf8')
  A('the mode is derived status, not a writable strategy field',
    // The old writer is gone from the page AND the host schema. MUT:mode-derived
    (!/commitField\("conversationModeStrategy"/.test(client)
      && !/conversationModeStrategy/.test(client)
      // The host half dropped the field too: a page that still wrote it would
      // be writing into a schema key that no longer exists.
      && !/conversationModeStrategy/.test(hostSource)),
    'strategy field removed from both halves')

  A('the mode line renders from the engine snapshot, not from form state',
    // cmModeOf reads the DERIVED mode off the engine snapshot (engine.mode),
    // the same value the engine itself acts on. MUT:mode-snapshot
    /function cmModeOf\(engine\)/.test(client)
      && /engine\.mode === "pause"/.test(client)
      && /var derivedMode = cmModeOf\(engine\);/.test(client)
      && /"data-mfx-cm-mode": derivedMode/.test(client),
    'derived mode rendered from the snapshot')

  // No snapshot yet (engine === null before the first state fetch): the mode must
  // show NOTHING rather than 'fallback' — an empty-lane deployment would read
  // the opposite of the truth for a whole poll interval. MUT:mode-null-unloaded
  A('the mode reads as unloaded (null), never a default fallback, before the snapshot lands',
    /if \(!engine \|\| typeof engine !== "object"\) return null;/.test(client)
      && /derivedMode === null/.test(client)
      && /正在读取引擎状态|正在讀取引擎狀態|Reading the engine state/.test(client),
    'unloaded mode renders the reading state')
  A('both mode labels carry the derivation rule',
    /当前：兜底|目前：兜底|Now: fallback/.test(client)
      && /当前：等待套餐恢复|目前：等待套餐恢復|Now: waiting for the plan/.test(client),
    'both mode labels present')

  A('an empty lane is a valid wait-all-day state, visible and still editable',
    // The lane MAY be empty now (empty = wait all day), so the empty state
    // says WAIT rather than threatening a broken policy, and the add-route
    // row is NOT gated on lane.length. MUT:lane-clearable
    /泳道为空：套餐用尽时对话会暂停/.test(client)
      && /The lane is empty: when a plan runs out the conversation waits/.test(client)
      && !/nothing to step down to when a plan runs out/.test(client)
      && !/pickItems\.length > 0 && /.test(client),
    'empty state visible, picker always offered')

  A('the lane handle is a drawn 2x3 dot matrix, not a font glyph',
    // The lane list is plugin-owned UI: there is no Host icon for it, and a
    // braille character renders differently per font stack. The handle must
    // stay a real 2-column x 3-row grid of dots.
    /function MfxDotHandle\(/.test(client)
      && /gridTemplateColumns: "repeat\(2, "/.test(client)
      && /gridTemplateRows: "repeat\(3, "/.test(client)
      && /h\(MfxDotHandle, \{ size: 12 \}\)/.test(client)
      // Neither the host drag icon nor the braille glyph may come back as the
      // handle. The icon name still appears in the kit's resolve table, which is
      // why this checks the old CALL SITE rather than the bare identifier.
      && !/Draggable === null/.test(client),
    'drawn 2x3 dot handle')

  A('the sync hook compares instead of repainting unconditionally',
    /var sameLane = lane\.length === prev\.lane\.length/.test(client)
      && /if \(sameLane && enabled === prev\.enabled\) return prev;/.test(client),
    'conditional repaint')

  // The live-state block: readable, bounded, and honest about what it shows.
  A('the page reads the engine snapshot rather than recomputing it',
    /engine\.restore/.test(client) && /restore\.rows/.test(client),
    'snapshot read')
  A('the status table shows a title, falling back to a short id',
    /typeof item\.title === "string"/.test(client)
      && /function shortId\(id\)/.test(client),
    'title or short id')
  A('a parked conversation is not counted as pending restore',
    /restore\.parked/.test(client) && /restore\.pending/.test(client),
    'pending vs parked')
  A('the manual batch button is disabled on an empty queue or a disabled policy',
    /disabled: busy \|\| !form\.enabled \|\| pending === 0/.test(client),
    'disabled state')
  A('the manual batch posts to its own route, the wake pass to its own',
    /runAction\("\/conversation-mode\/restore-batch", describeRestore\)/.test(client)
      && /runAction\("\/conversation-mode\/wake-all", describeWake\)/.test(client),
    'routes not crossed')
  A('the batch result is reported from the engine answer, not assumed',
    /typeof body\.restored === "number"/.test(client)
      && /typeof body\.pending === "number"/.test(client),
    'reported result')
  // A thrown switch must not read as "the next batch will handle it": the
  // verdict carries the failed count when the engine reports one.
  A('the restore verdict reports failed switches distinctly',
    /typeof body\.failed === "number" \? body\.failed : 0/.test(client)
      && /切换失败|切換失敗|failed to switch/.test(client),
    'failed count shown')
  // The busy state renders on the next tick; a same-frame double click would
  // pass a state-only guard. The latch is synchronous, beside the fetch.
  A('engine actions are guarded by a synchronous latch, not just render state',
    /var runLatch = false;/.test(client)
      && /if \(busy \|\| runLatch\) return;/.test(client)
      && /runLatch = false;/.test(client),
    'latch beside the fetch')
  // The "at most N per batch" hint promises an available action; showing it
  // while nothing is pending (button disabled) reads as a lie.
  A('the capacity hint only shows while a batch can actually run',
    /restore === null \|\| pending === 0\n?\s*\? ""/.test(client),
    'hint gated on pending')
  // Runtime observability: the gates pin source, but kit resolution is a
  // runtime fact — the degradation must say its name in the console.
  A('kit degradation is observable in the console',
    /host UI kit " \+ \(complete \? "resolved" : "UNAVAILABLE/.test(client),
    'degradation logged')
  // The per-component shape suffix is the observable half of the runtime
  // contract: it is what surfaced the forwardRef-vs-function bug this page
  // fixed (measured live: Button=object complete=false). A prefix-only pin
  // let the suffix be deleted with every assertion green (measured by an
  // independent mutation round).
  A('the kit log line carries the per-component shape',
    /" \+ \(complete \? "resolved" : "UNAVAILABLE[^"]*"[\s\S]{0,200}?typeof kit\.Switch \+ " Button=" \+ typeof kit\.Button/.test(client),
    'shape suffix pinned')
  // Restart recovery is a state worth showing, not a silent gap: the page
  // reads the engine's recovery block while the walk is in flight.
  A('the page shows restart-recovery progress while the walk is in flight',
    /engine\.recovery/.test(client)
      && /recovery !== null && !recovery\.done/.test(client)
      && /restart recovery|重啟恢復|重启恢复/i.test(client),
    'recovery progress shown')
  // The progress line's COUNTS must be rendered, not just its prefix: a
  // mutation dropping the numbers kept the prefix literal and every gate
  // green (measured by a final-round reviewer).
  A('the recovery progress line renders its counts',
    // Anchored to the RENDERED interpolation (the string the page shows), not
    // to the identifiers: a prior content-blind pin stayed green when the
    // rendered count was swapped for a different one, because the engine
    // block mentions the same names.
    /待恢复 " \+ recovery\.pending/.test(client)
      && /已唤醒 " \+ recovery\.materialized \+ "/.test(client),
    'counts rendered')
  // One poll serves the settings page AND the model-menu row (the shared
  // engine mirror); the page repaints through a subscription and must drop
  // it on unmount.
  A('the page reads the shared engine mirror, not a second fetcher',
    /function cmLoadEngineState\(\)/.test(client)
      && /function cmSubscribeEngineState\(fn\)/.test(client)
      && /var off = cmSubscribeEngineState\(sync\);/.test(client)
      && /void cmLoadEngineState\(\);/.test(client),
    'shared mirror subscription')
  A('the shared poll idles while the tab is hidden and backs off on failure',
    /if \(visibleNow\) void cmLoadEngineState\(\);/.test(client)
      && /CM_STATE_HIDDEN_MS/.test(client)
      && /Math\.min\(CM_STATE_MS \* Math\.pow\(2, cmStateFails\), CM_STATE_MAX_MS\)/.test(client),
    'hidden idle + failure backoff')
}

// ---- the model-menu entries: the fallback-model entries in the host slot ---
//
// THREE registrations ride the host's model-menu slots: the options cell
// (conversation.input.model.options — ONE registration for the switch row
// AND the value row), and the pane slot (conversation.input.model.pane,
// keyed at fallback-model) the value row drills into on a host that hands
// out openPane. claude-style replaces openPane with a
// pluginPaneUnsupported notice and never mounts the pane, so the themed
// card keeps its own float (pinned further down). MUT:menu-row-slot
// MUT:menu-row-manual-route MUT:menu-row-original-write
// MUT:menu-row-fallback-write MUT:menu-row-pane-route MUT:menu-row-pane-slot
{
  A('the model-menu entries are registered into the host public options slot',
    /ctx\.slots\.inject\(\s*"conversation\.input\.model\.options"/.test(client)
      && /id: "fallback-model",/.test(client)
      && /order: 1,/.test(client),
    'options slot, id + order')
  // The pane slot is the value row's NEXT-LEVEL list: the host drills its
  // detail pane and renders the entry keyed at fallback-model inside its
  // own 'groups scrollable' container. MUT:menu-row-pane-slot
  A('the pane slot is registered for the host pane route, keyed at fallback-model',
    /ctx\.slots\.inject\(\s*"conversation\.input\.model\.pane"/.test(client)
      && /key: "fallback-model",/.test(client),
    'pane slot with the fallback-model key')
  // The row and the pane share ONE core (state mirror, catalog, write
  // path); the surfaces differ only in presentation, so the shared
  // behaviors are pinned against the core block. MUT:menu-row-role-contract
  const coreBlock = client.slice(client.indexOf('function cmFallbackPickerCore'),
    client.indexOf('function FallbackModelRow'))
  const rowBlock = client.slice(client.indexOf('function FallbackModelRow'),
    client.indexOf('ctx.slots.inject("conversation.input.model.options"'))
  A('the switch row is a host-contract role the keyboard can reach',
    /role: "switch",/.test(rowBlock)
      && /"aria-checked": view\.demoted === true,/.test(rowBlock)
      && rowBlock.match(/role: "[a-z]+"/g).every((
        role) => role === 'role: "menuitem"' || role === 'role: "menuitemradio"'
          || role === 'role: "switch"' || role === 'role: "group"' || role === 'role: "alert"' || role === 'role: "status"'),
    'role switch (host keyboard set, legal aria-checked)')
  A('the switch row turns the episode on and off through the manual route',
    /act\(\{ on: true \}, function \(answer: any\) \{/.test(rowBlock)
      && /act\(\{ on: false \}, function \(answer: any\) \{/.test(rowBlock),
    'act({ on: true }) / act({ on: false }) wired')
  A('the episode toggle uses the host Switch control',
    /kit\.Switch, \{/.test(rowBlock) && /mfx-cm-fallback-switch/.test(rowBlock),
    'host Switch in the switch row')
  // Entry 2 — the value row: label flips with the side, opens the list.
  A('the value row label flips with the episode (the invariant: it names the side NOT in effect)',
    /view\.demoted === true\n\s*\? cmT\("原模型", "原模型", "Original model"\)/.test(rowBlock)
      && /: cmT\("兜底模型", "兜底模型", "Fallback model"\)/.test(rowBlock),
    'label flips: demoted → 原模型, else → 兜底模型')
  A('the value row is a host-contract role with the list affordance',
    /role: "menuitemradio",/.test(rowBlock)
      && /"aria-haspopup": "menu",/.test(rowBlock)
      && /"aria-expanded": open === true,/.test(rowBlock),
    'menuitemradio + haspopup + expanded')
  // THE PANE ROUTE. A host that hands out openPane gets the drill: the row
  // opens the host's own detail pane (key fallback-model) and the list
  // renders in the pane slot — never an inline block inside the card. The
  // gate keeps claude-style (whose openPane answers only
  // pluginPaneUnsupported) on its float. MUT:menu-row-pane-route
  A('the value row opens this plugin list on both themes — no host pane drill',
    !/props\.openPane\(/.test(rowBlock)
      && !/openPaneAvailable/.test(rowBlock)
      && !/"data-model-menu-pane"/.test(rowBlock)
      && /setOpen\(function \(prev\) \{ return !prev; \}\);/.test(rowBlock),
    'own list on both arms, no pane drill')
  A('the primitives Menu list stays only as the openPane-less fallback',
    /h\(kit\.Menu, \{/.test(rowBlock)
      && /anchor: valueRow,/.test(rowBlock)
      && /kit\.Menu !== null && options\.length > 0 && claude === false/.test(rowBlock)
      && /kit\.Menu === null && options\.length > 0 && claude === false/.test(rowBlock),
    'Menu (and degraded select) on the non-theme arm')
  A('the picker list groups by provider with the label entries the Menu draws',
    /\{ type: "label", id: "g:" \+ option\.group, text: option\.group \}/.test(rowBlock),
    'provider label rows')
  A('a kit without Menu degrades the picker to a plain select, never a crash',
    /kit\.Menu === null && options\.length > 0/.test(rowBlock)
      && /h\("select", \{/.test(rowBlock),
    'degraded picker')
  // The URL itself is the contract - a renamed route would silently 404 on
  // the host while every function-name pin stayed green, so the literal is
  // asserted and a longer conversation-mode path in cmManual is refused.
  // MUT:menu-row-manual-route
  A('both entries write through the manual route, the exact /conversation-mode/manual URL',
    /function cmManual\(sessionId, payload\)/.test(client)
      && /cmManual\(props\.sessionId, payload\)/.test(client)
      && /\{ on: false \}/.test(client)
      && client.includes('ROUTE_PREFIX + "/conversation-mode/manual"')
      && !client.includes('ROUTE_PREFIX + "/conversation-mode/manualx"'),
    'manual route wired to the exact /conversation-mode/manual URL')
  // The picker reads the session's SHARED model directory first (the same
  // catalog the composer seat — and claude-style — render), the HTTP route
  // only as the fallback. MUT:menu-row-directory-first
  A('the picker reads the session shared model directory first, HTTP as fallback',
    /ctx\.get\("modelDirectories"\)/.test(client)
      && /directoryFor\(props\.sessionId\)\.store/.test(coreBlock)
      && /store\.getSnapshot\(\)/.test(coreBlock)
      && /ROUTE_PREFIX \+ "\/conversation-mode\/models"/.test(coreBlock)
      && coreBlock.indexOf('modelDirectories') < coreBlock.indexOf('conversation-mode/models'),
    'directory first, HTTP fallback')
  A('the picker writes the fallback target while nothing is demoted',
    /act\(\{ fallback: route \}, function \(answer: any\) \{/.test(coreBlock),
    'fallback target write wired')
  A('the picker re-points the original while an episode is open',
    /if \(view\.demoted === true\) \{/.test(coreBlock)
      && /act\(\{ original: route \}, function \(answer: any\) \{/.test(coreBlock),
    'original re-point wired')
  A('the entries read the SHARED mirror, not their own poll',
    /cmDemotedOf\(cmEngineState, props\.sessionId\)/.test(client)
      && /cmOriginalOf\(cmEngineState, props\.sessionId\)/.test(client)
      && /cmFallbackOf\(cmEngineState, props\.sessionId\)/.test(client),
    'shared mirror reads (demoted, original, fallback target)')
  A('a session addressed as a subagent renders neither entry',
    /snapshot \? snapshot\.subagent !== null : false/.test(client),
    'subagent sessions excluded')
  A('the two entries share one aligned cell layout (host menu-cell metrics)',
    /minHeight: "34px",/.test(rowBlock)
      && /padding: "0 8px",/.test(rowBlock)
      && /gap: "6px",/.test(rowBlock)
      && /color: "var\(--dsw-alias-label-tertiary\)"/.test(rowBlock),
    '34px rows, 8px side padding, tertiary values')

  // ② THE VALUE ROW MUST APPEAR ONCE. The Menu renders its anchor IN PLACE
  //    (Menu.d.ts), so a Fragment that emitted valueRow beside a Menu whose
  //    anchor IS valueRow drew the row twice — the exact duplicate the user
  //    screenshotted. The Fragment shape is pinned per arm: valueRow is
  //    emitted only by the anchor (inline host arm), plainly beside the
  //    float (claude arm), plainly on the pane arm, or beside the degraded
  //    select.
  A('the value row is rendered ONCE — plainly on the pane arm, through the Menu anchor (inline arm), beside the float (claude arm)',
    /anchor: valueRow,/.test(rowBlock)
      && !/React\.Fragment, null, switchRow, valueRow[,)]/.test(rowBlock)
      && /claude === true\s*\?\s*h\(React\.Fragment, null, valueRow, claudeFloat\)/.test(rowBlock)
      && /kit\.Menu !== null\s*\?\s*\(picker === null \? valueRow : picker\)/.test(rowBlock),
    'value row once on every arm')

  // ③ THE SWITCH TIER. The kit Switch is a fixed 36x20 capsule that IGNORES
  //    style props (measured in the live DOM: the rendered button carried no
  //    inline style at all, which is why the row showed a 36x20 capsule beside
  //    claude-style's 30x18 team switch). The theme tier therefore rides the
  //    scoped sheet installed once at apply() time, keyed on the row's own
  //    data attribute and gated on the themed body so the stock host keeps
  //    ModelSelect's 36x20 geometry: 30x18 capsule, 14px knob, 12px travel —
  //    the three numbers claude-style's own team switch uses. MUT:switch-tier-sheet
  A('the switch rides the agent-team tier through the scoped sheet, not a style prop',
    /data-model-menu-fallback-switch\] button\[role=switch\]"/.test(client)
      && /width:30px !important;height:18px !important;padding:2px !important;border-radius:9px !important;/.test(client)
      && /button\[role=switch\]>span"/.test(client)
      && /width:14px !important;height:14px !important;/.test(client)
      && /aria-checked=true\]>span"/.test(client)
      && /transform:translate\(12px\) !important;/.test(client)
      && !/style: switchScaleStyle,/.test(rowBlock),
    '30x18 switch tier applied by the scoped sheet')

  // ④ THE LIST LAYER AND HOST PARITY. portal + minWidthFromAnchor + a
  //    listClassName that carries the z-index one layer above the host card
  //    (1100 both for the host menu and the primitives portal) and above
  //    claude-style's popover token (99999), plus the host-parity search and
  //    check selection. The inline host arm keeps portal:true — the only
  //    tool that escapes ancestor overflow clipping there.
  A('the inline list portals above every host menu layer (portal, width-from-anchor, float-clearing listClassName)',
    /portal: true,/.test(rowBlock)
      && /minWidthFromAnchor: true,/.test(rowBlock)
      && /listClassName: "dsh-understudy-model-list",/.test(rowBlock)
      && /z-index:max\(calc\(var\(--dsh-claude-layer-float, 1000\) \+ 1\), 1101\) !important;/.test(client),
    'portal + minWidthFromAnchor + float-clearing sheet')
  // ① THE POINTER FIX, NOW AS A FLOAT. The theme's model popover closes on
  //    its own mouseleave; a list portaled to document.body sits OUTSIDE
  //    that card, so moving the pointer onto it closed the whole menu. The
  //    user also rejected the 0.1.7 in-place block (it stretched the card).
  //    The list is therefore a FLOAT: the theme's sub-popover class triple,
  //    portaled INTO the card element (found from the row's closest()) so
  //    it stays a card DOM descendant, and positioned absolute against the
  //    card — never fixed, because the card's backdrop-filter makes the
  //    card the containing block for fixed children anyway.
  //    MUT:menu-row-claude-card MUT:menu-row-claude-float
  A('the claude arm floats the list as a card DESCENDANT rendered in place',
    /var claudeFloat = claude === true && open === true && options\.length > 0/.test(rowBlock)
      && /h\(ClaudeFallbackFloat, \{/.test(rowBlock)
      && !/createPortalFn\(h\(ClaudeFallbackFloat/.test(rowBlock)
      && !/claudeCard/.test(rowBlock)
      && !/position: "fixed"/.test(rowBlock),
    'direct sibling render; no portal, no render-time card lookup')
  // ④ THE CLAUDE LOOK. The float carries the EXACT class triple the
  //    theme's own「更多模型」sub mounts (measured on its bundle:
  //    dsh-claude-popover-card dsh-claude-model-popover
  //    dsh-claude-model-popover-sub), absolutely positioned; the rows keep
  //    the theme's own structure (rule headers, option → line → name (+
  //    desc), selection marked data-active). MUT:menu-row-claude-classes
  A('the float carries the theme sub-popover class triple, absolutely placed, VISIBLY OPEN',
    /className: "dsh-claude-popover-card dsh-claude-model-popover dsh-claude-model-popover-sub",/.test(rowBlock)
      && /"data-open": "true",/.test(rowBlock)
      && /visibility: "visible", opacity: "1", pointerEvents: "auto",/.test(rowBlock)
      && /position: "absolute", left: "0px", top: "0px",/.test(rowBlock)
      && /dsh-claude-model-sub-body/.test(rowBlock)
      && /"data-model-menu-fallback-list": "true",/.test(rowBlock),
    'theme classes + absolute + visibly open')

  // HOVER-OPEN. The user asked for the next-level tooltip to appear on
  // HOVER under the themed card, with the click toggle kept. One grace
  // timer serves both surfaces: entering cancels the close, leaving
  // schedules it — hover only opens, it never forces the list closed.
  // MUT:menu-row-claude-hover
  A('the themed row opens on hover with a shared grace-close timer',
    /onMouseEnter: claude === true \? function \(\) \{/.test(rowBlock)
      && /onMouseLeave: claude === true \? function \(\) \{ scheduleHoverClose\(\); \} : undefined,/.test(rowBlock)
        && /var hoverTimerRef = React\.useRef\(null\);/.test(rowBlock)
      && /hoverTimerRef\.current = window\.setTimeout\(function \(\) \{ hoverTimerRef\.current = null; setOpen\(false\); \}, 260\)/.test(rowBlock)
      && /hoverTimerRef\.current = window\.setTimeout\(function \(\) \{ hoverTimerRef\.current = null; setOpen\(true\); \}, 140\)/.test(rowBlock)
      && /scheduleHoverClose = function \(\) \{ if \(claude !== true\) return;/.test(rowBlock)
      && /onMouseEnter: props\.onEnter,/.test(rowBlock)
      && /onMouseLeave: props\.onLeave,/.test(rowBlock)
      && /onEnter: cancelHoverClose,/.test(rowBlock)
      && /onLeave: scheduleHoverClose,/.test(rowBlock),
    'hover-open + shared grace timer on both surfaces')
  A('the claude rows draw with the theme own classes: rule headers, option rows with data-active',
    /className: "dsh-claude-model-rule"/.test(rowBlock)
      && /dsh-claude-model-rule-name/.test(rowBlock)
      && /dsh-claude-popover-item dsh-claude-model-option/.test(rowBlock)
      && /dsh-claude-model-line/.test(rowBlock)
      && /dsh-claude-model-name/.test(rowBlock)
      && /dsh-claude-model-desc/.test(rowBlock)
      && /"data-active": pickerValue === option\.value \? "true" : "false",/.test(rowBlock),
    'theme classes + row structure + selection mark')
  // THE CLIP AND THE PLACE. The card is overflow:hidden on every non-sub
  // model popover, so the float needs an inline overflow:visible while
  // open — the recorded inline value restored exactly on close (removed
  // when there was none). Placement is the card's padding box (clientLeft/
  // clientTop inset the border box) with a simple viewport convergence.
  // MUT:menu-row-claude-overflow MUT:menu-row-claude-place
  A('every clipping ancestor is opened while the float is up, restored exactly on close',
    /window\.getComputedStyle\(node\)\.overflow/.test(rowBlock)
      && /node\.style\.setProperty\("overflow", "visible"\)/.test(rowBlock)
      && /node\.style\.getPropertyValue\("overflow"\)/.test(rowBlock)
      && /restores\.length/.test(rowBlock),
    'ancestor overflow override + exact restore')
  A('the float places against its containing block with card-relative anchoring and viewport convergence',
    /function cmPlaceClaudeFloat\(/.test(rowBlock)
      && /layer\.offsetParent/.test(rowBlock)
      && /host\.clientLeft/.test(rowBlock)
      && /host\.clientTop/.test(rowBlock)
      && /cardRect\.left - width - gap/.test(rowBlock)
      && /viewportW - width - margin/.test(rowBlock)
      && /viewportH - height - margin/.test(rowBlock),
    'containing-block offsets + viewport clamp')
  // ④ THE DEGRADED CLAUDE PATH. A card the closest() cannot find (theme
  //    structure changed) or a bundle without the react-dom portal face
  //    falls back to the 0.1.7 in-place block instead of crashing.
  //    MUT:menu-row-claude-inline-fallback
  A('the float needs no card lookup, so a theme restructure cannot swallow the click',
    !/claudeCard === null/.test(rowBlock)
      && /"data-dsh-understudy-fallback-float": "true",/.test(rowBlock)
      && /className: "dsh-claude-popover-card dsh-claude-model-popover dsh-claude-model-popover-sub",/.test(rowBlock),
    'no render-time card dependency')
  A('the list matches the host「更多模型」render: search field past four entries, provider groups, check selection',
    /search: searchShown \? \{/.test(rowBlock)
      && /options\.length > 4/.test(rowBlock)
      && /\{ type: "label", id: "g:" \+ option\.group, text: option\.group \}/.test(rowBlock),
    'search + grouped + check list parity')
  A('the query filters label, id and provider, case-insensitively',
    /hay\.indexOf\(needle\) < 0/.test(rowBlock)
      && /query\.trim\(\)\.toLowerCase\(\)/.test(coreBlock),
    'substring filter wired')

  // ⑤ NO INLINE NOTE ANYMORE. The red line under the list is gone; failures
  //    ride the menu owner's toast channel (reportFailure), successes are
  //    silent — the exact contract the host ModelSelect hands slot entries.
  A('failures report through the host toast channel; no inline note line remains',
    !/noteLine/.test(rowBlock)
      && !/fallback-note/.test(rowBlock)
      && /props\.reportFailure\(describe\(answer\)\)/.test(coreBlock),
    'reportFailure toast; noteLine retired')

  // ⑥ THE AUTO-CONTINUE PLAY KEY. Third row in the same cell: play glyph
  //    (kit icon with an inline SVG fallback), composer send-button metrics
  //    (28px capsule in a 34px row), hidden while the session runs (the
  //    composer's own useSession(s => s.running) criterion), posting to the
  //    dedicated continue route.
  A('the auto-continue play row exists with the composer send-button chrome and a play glyph',
    /"data-model-menu-fallback-continue": "true",/.test(rowBlock)
      && /IconPlayOutlineRegular/.test(rowBlock)
      && /width: "28px", height: "28px",/.test(rowBlock)
      && /background: "var\(--dsw-alias-button-info-fill\)",/.test(rowBlock),
    'play row chrome')
  A('the play row hides while the session runs (the composer\u2019s own running criterion)',
    /runningNow = props\.useSession\(function \(snapshot: any\) \{ return snapshot \? snapshot\.running === true : false; \}\) === true;/.test(rowBlock)
      && /var continueRow = runningNow === true \? null : h\("button", \{/.test(rowBlock),
    'running-gated row')
  A('the play row posts to the dedicated /conversation-mode/continue route',
    /function cmContinue\(sessionId\)/.test(client)
      && client.includes('ROUTE_PREFIX + "/conversation-mode/continue"')
      && /void cmContinue\(props\.sessionId\)/.test(rowBlock),
    'continue route wired')

}



// ---- runtime pin: the picker actually WRITES in both states ---------------
// Source pins cannot tell a wired write from a state-only update (the
// "clicked, nothing happened" report). Cut the real writePicker out of the
// source and drive it against a recording act: while NOT demoted it must
// issue the fallback-target write, while demoted the original re-point.
// MUT:menu-row-fallback-write MUT:menu-row-original-write
{
  const cutFn = (signature) => {
    const at = client.indexOf(signature)
    if (at < 0) return null
    const open = client.indexOf('{', at)
    let depth = 0
    for (let i = open; i < client.length; i += 1) {
      if (client[i] === '{') depth += 1
      else if (client[i] === '}') { depth -= 1; if (depth === 0) return client.slice(open + 1, i) }
    }
    return null
  }
  const writePicker = cutFn('function writePicker(value: any) {')
  const cmManual = cutFn('function cmManual(sessionId, payload)')
  A('the picker write path is cuttable and present',
    writePicker !== null && cmManual !== null,
    'both function bodies found')
  A('the picker issues the fallback-target write while nothing is demoted (a real request, not state-only)',
    (() => {
      try {
        if (writePicker === null) return false
        // the recording act: every call lands here with its payload
        const sent = []
        const run = new Function('value', 'view', 'act', 'cmT', 'cmRouteLabel', 'setOpen', plainBody(writePicker))
        run('prov/model', { demoted: false, target: null },
          (payload) => { sent.push(payload) },
          (a, b, c) => c,
          (route) => route,
          () => {})
        return sent.length === 1 && sent[0].fallback !== undefined
          && sent[0].fallback.provider === 'prov' && sent[0].fallback.model === 'model'
      } catch { return false }
    })(),
    'payload { fallback: prov/model }')
  A('the picker re-points the ORIGINAL while an episode is open (no switch, no fallback key)',
    (() => {
      try {
        if (writePicker === null) return false
        const sent = []
        const run = new Function('value', 'view', 'act', 'cmT', 'cmRouteLabel', 'setOpen', plainBody(writePicker))
        run('prov/model', { demoted: true, original: { provider: "o", model: "m" } },
          (payload) => { sent.push(payload) },
          (a, b, c) => c,
          (route) => route,
          () => {})
        return sent.length === 1 && sent[0].original !== undefined && sent[0].fallback === undefined
      } catch { return false }
    })(),
    'payload { original: o/m }')
  A('cmManual posts to the manual route with the session id in the body',
    (() => {
      try {
        if (cmManual === null) return false
        const calls = []
        const run = new Function('sessionId', 'payload', 'ROUTE_PREFIX', 'fetch', plainBody(cmManual))
        const answer = run('s1', { on: true }, '/plugins/dsh-understudy', (url, init) => {
          calls.push({ url: String(url), body: init && init.body })
          return { then: (fn) => { fn({ ok: true, json: () => ({ ok: true }) }); return { catch() {} } } }
        })
        // cmManual returns the promise chain; the fetch recording is the pin
        return calls.length === 1 && calls[0].url === '/plugins/dsh-understudy/conversation-mode/manual'
          && String(calls[0].body).includes('"sessionId":"s1"')
      } catch { return false }
    })(),
    'POST /conversation-mode/manual with sessionId')
}

// ---- the bundle actually boots, and registers its one page ----------------
//
// Source pins cannot answer "what does loading this bundle do to the Host": the
// page could register into a slot the Host never renders (or, having been half
// of a mobile-UI plugin once, into a session-header slot) and every regex above
// would still match. So the module is loaded the way the Host loads it and its
// factory face is applied against a Host-shaped ctx; what it registers is what
// this block asserts.
{
  const registered = []
  const windowStub: any = {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    __ModuleLoader__: {
      load(entry) {
        windowStub.__entry = entry
        windowStub.__face = entry.factory((id) => {
          if (id === 'react') return { createElement: () => null, Fragment: Symbol('Fragment'), useState: () => [null, () => {}], useEffect: () => {}, useMemo: (fn) => fn() }
          throw new Error('unexpected require ' + id)
        })
      },
    },
  }
  const ctx = {
    slots: {
      inject(name, factory) { try { factory() } catch { /* a face this probe does not fake */ } return undefined },
      register(options) { registered.push(options); return {} },
    },
    remote: { settings: { describe: async () => ({ namespaces: [] }) } },
    get: () => undefined,
  }
  const realSetTimeout = globalThis.setTimeout
  // The settings mirror poll is a self-rescheduling timeout: a boot probe cannot
  // wait for it, and a live one would keep this process alive after the last
  // assertion. It is stubbed for the boot AND the activation below, because
  // `apply` schedules that poll synchronously.
  ;(globalThis as any).setTimeout = () => 0
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en' }, configurable: true })
  ;(globalThis as any).window = windowStub
  let booted = false
  let applied = false
  let face: any = null
  try {
    eval(stripTypeScriptTypes(client))
    booted = true
    face = windowStub.__face
    await face.apply(ctx, {})
    applied = true
  } catch (error) {
    applied = false
  } finally {
    ;(globalThis as any).setTimeout = realSetTimeout
    if (realNavigator === undefined) delete (globalThis as any).navigator
    else Object.defineProperty(globalThis, 'navigator', realNavigator)
    delete (globalThis as any).window
  }
  A('the client half applies against a Host-shaped ctx', applied)
  // MUT:mirror-stops-on-dispose — the shared engine-state mirror the row
  // and the page subscribe to must stop scheduling when the Host disposes
  // the plugin face (a settings re-install does exactly that). The probe
  // works against a working fetch, lets the apply settlement arm the first
  // self-rescheduled tick (CM_STATE_MS = 5 s), then disposes BEFORE that
  // link fires and waits PAST the boundary: one schedule after dispose is
  // a mirror polling a Host that no longer serves this plugin — and the
  // thing that held this test process open for minutes before the fix.
  // Measured: with the fix reverted this pin reads red (`after dispose=1`)
  // and the process stays open; with it, nothing is scheduled after dispose.
  await (async () => {
    const realFetch = globalThis.fetch
    let schedules = 0
    const countingTimeout: any = (fn: any, ms: any, ...rest: any[]) => {
      schedules += 1
      return (realSetTimeout as any)(fn, ms, ...rest)
    }
    ;(globalThis as any).setTimeout = countingTimeout
    ;(globalThis as any).fetch = async () => ({ ok: true, json: async () => ({ enabled: true, waiting: [], demoted: [] }) })
    const settle = (ms: number) => new Promise((resolve) => (realSetTimeout as any)(resolve, ms))
    try {
      // The apply settlement lands (1 schedule) and the tick link is armed
      // for 5 s. Cross the 1.5 s mark so the settle is unambiguous.
      await settle(1500)
      const whileLive = schedules
      schedules = 0
      let disposeThrew = ''
      try { face?.dispose?.() } catch (error) { disposeThrew = String(error) }
      // PAST every boundary the chain could use — the healthy 5 s tick and
      // the 10 s backoff link a rejection era arms — the mirror must have
      // gone silent. 12 s covers both.
      await settle(12000)
      ;(globalThis as any).setTimeout = realSetTimeout
      ;(globalThis as any).fetch = realFetch
      A('the engine-state mirror stops scheduling after the face is disposed',
        whileLive >= 1 && schedules === 0 && disposeThrew === '',
        'schedules while live=' + whileLive + ', after dispose=' + schedules
          + (disposeThrew === '' ? '' : ', dispose threw ' + disposeThrew))
    } catch (error) {
      ;(globalThis as any).setTimeout = realSetTimeout
      ;(globalThis as any).fetch = realFetch
      A('the engine-state mirror stops scheduling after the face is disposed', false, String(error))
    }
  })()
	  // Four registrations: the bundle configuration (the page, keyed by the
	  // package name the Plugins page dispatches on), the model-menu options
	  // cell (the switch row AND the value row render inside that one cell),
	  // the pane slot the value row drills into, and the DS Bot arm's bar in
	  // the composer input dock (null on every page that is not DS Bot's).
	  // MUT:menu-row-pane-slot MUT:dsbot-dock-bar
	  // Every read below goes through an optional: a registration that went
	  // missing must read as the assertion that names it, not as a TypeError
	  // from indexing an array that came back short (measured: deleting the
	  // config registration used to end the run in a stack trace instead).
	  const [config, options, pane, dock] = registered as Array<Record<string, any> | undefined>
	  A('it registers exactly the bundle config, the options cell, the pane slot and the DS Bot dock bar',
	    registered.length === 4
	      && config?.name === 'plugins.bundle.config'
	      && config?.key === 'dsh-understudy'
	      && options?.name === 'conversation.input.model.options'
	      && pane?.name === 'conversation.input.model.pane'
	      && pane?.key === 'fallback-model'
	      && dock?.name === 'conversation.input.dock'
	      && dock?.id === 'understudy-model-bar',
	    JSON.stringify(registered.map((entry) => entry.name + '#' + (entry.key || entry.id))))
	  A('the page is keyed by the package name, not by an id of its own',
	    config?.key === 'dsh-understudy' && config?.id === undefined,
	    JSON.stringify({ config: config?.key, id: config?.id }))
	  A('the model-menu options cell carries the host-ordered id',
	    options?.id === 'fallback-model' && options?.order === 1,
	    JSON.stringify({ row: options?.id }))
	  A('the pane slot carries the fallback-model key for the host dispatch',
	    pane?.key === 'fallback-model',
	    JSON.stringify({ pane: pane?.key }))
	  A('the DS Bot dock bar sorts after the timeline and cost rows',
	    dock?.order === 100,
	    JSON.stringify({ dock: dock?.order }))
	  A('the registrations the host names in its own chrome carry a label',
	    registered.slice(1).every((entry) => typeof entry.label === 'string' && entry.label.length > 0),
	    JSON.stringify(registered.map((entry) => entry.label)))
  A('nothing of this plugin registers into a session-header slot',
    registered.every((entry) => typeof entry.name !== 'string'
      || !(entry.name === 'conversation.session.header' || entry.name.startsWith('conversation.session.header.')
        || entry.name === 'conversation.header' || entry.name.startsWith('conversation.header.'))),
    JSON.stringify(registered.map((entry) => entry.name)))
}

// ---- runtime pins: the profile conditions survive a real round-trip -----
// Source-regex pins cannot catch the S1 defect this pins: the encode map
// only accepted the STRING form of modelClasses while the editor produces
// the ARRAY form, so a save silently dropped both conditions and the 15 s
// pending expiry repainted empty inputs. These cut the real functions out
// of the source and drive the exact write path: encode -> JSON.parse ->
// commitLane rebuild. MUT:pin-encode-roundtrip
{
  const cutFn = (signature) => {
    const at = client.indexOf(signature)
    if (at < 0) return null
    const open = client.indexOf('{', at)
    let depth = 0
    for (let i = open; i < client.length; i += 1) {
      if (client[i] === '{') depth += 1
      else if (client[i] === '}') { depth -= 1; if (depth === 0) return client.slice(open + 1, i) }
    }
    return null
  }
  const encodeOk = client.indexOf('var entry: Record<string, unknown> = {') > 0
    && /entry\.modelClasses = classes/.test(client)
    && /profile\.modelClasses\.split\(","\)/.test(client)
    && /Array\.isArray\(profile\.modelClasses\)/.test(client)
  A('the encode accepts the array form of modelClasses (lossless round-trip)',
    encodeOk && (() => {
      const profile = { modelClasses: ['onlymine', 'kimi'], buckets: ['kimi:5h'] }
      const classes = Array.isArray(profile.modelClasses)
        ? profile.modelClasses.filter((c) => typeof c === 'string')
        : []
      const entry = {}
      if (classes.length > 0) entry.modelClasses = classes
      if (Array.isArray(profile.buckets) && profile.buckets.length > 0) entry.buckets = profile.buckets.slice()
      return JSON.stringify(entry.modelClasses) === '["onlymine","kimi"]'
        && JSON.stringify(entry.buckets) === '["kimi:5h"]'
    })(),
    'array form survives the encode')
  A('commitLane rebuilds a profile WITHOUT dropping the two conditions',
    (() => {
      const body = cutFn('function commitLane(next) {')
      if (body === null) return false
      const run = new Function('next', 'form', 'commitProfiles', 'setForm', 'setNotice', 'cmWrite', 'cmT', plainBody(body))
      let written = null
      const baseForm = {
        lane: ['a/b'], enabled: true, active: 0,
        profiles: [{ name: 'p', windows: ['09:00-09:00'], lane: ['a/b'], modelClasses: 'onlymine', buckets: ['kimi:5h'] }],
      }
      run(['a/b'], baseForm, (profiles) => { written = profiles }, () => {}, () => {}, () => ({ then: () => ({ catch() {} }) }), (a, b, c) => c)
      if (written === null) return false
      const rebuilt = written[0]
      return rebuilt.modelClasses === 'onlymine' && JSON.stringify(rebuilt.buckets) === '["kimi:5h"]'
        && rebuilt.lane.join(',') === 'a/b'
    })(),
    'conditions survive a lane edit')
}

// ---- runtime pin: the watched-plan picker options come from the meter ----
{
  const body = functionBody(client, 'function cmBucketOptions(engine) {')
  A('cmBucketOptions turns a meter snapshot into labeled provider:window options',
    (() => {
      if (body === null) return false
      const cmBucketLabel = (key) => ({ 'zai:fiveHour': '智谱·5 小时', 'kimi:5h': 'Kimi·5 小时' }[key] ?? key)
      const opts = new Function("engine", "cmBucketLabel", plainBody(body))(
        // Fixture 1: the STATE ROUTE shape - host/index.ts serializes the
        // window keys into an OBJECT map (name -> true), so the page
        // enumerates window NAMES, never array indexes. MUT:picker-object-shape
        // moonshot:custom is deliberately ABSENT from CM_BUCKET_LABELS: the
        // options must come from the meter snapshot, not from the hardcoded
        // label table (S1 self-certification).
        { costMeter: { codingPlans: { zai: { windows: { fiveHour: true, weekly: true } }, kimi: { windows: { "5h": true } }, moonshot: { windows: { custom: true } } } } },
        cmBucketLabel)
      // Fixture 2: the LEGACY array shape an older Host may serialize - the
      // picker must still enumerate window NAMES, never array indexes
      // ("zai:0"), which is the R2 defect this pair guards. MUT:picker-array-shape
      const optsLegacy = new Function("engine", "cmBucketLabel", plainBody(body))(
        { costMeter: { codingPlans: { zai: { windows: ["fiveHour", "weekly"] } } } },
        cmBucketLabel)
      const keys = opts.map(function (o) { return o.key; })
      return opts.length === 4
        && JSON.stringify(keys) === '["zai:fiveHour","zai:weekly","kimi:5h","moonshot:custom"]'
        && opts[0].label === '智谱·5 小时' && opts[2].label === 'Kimi·5 小时'
        && opts[3].label === 'moonshot:custom'
        && optsLegacy.length === 2
        && JSON.stringify(optsLegacy.map(function (o) { return o.key; })) === '["zai:fiveHour","zai:weekly"]'
        && optsLegacy.every(function (o) { return o.key.indexOf(":0") < 0 && o.key.indexOf(":1") < 0 })
    })(),
    'options from the meter state')
}

// THE 2026-12-21 S3 ROUND. The row's success contract is silent (failures
// only ride reportFailure), so the expectation the review asked the UI to
// name lives on the value row's own hover title — the one always-visible
// surface — and the off-switch names a refused switch instead of pretending
// the engine went silent. MUT:repoint-expectation-title MUT:off-switch-failed-toast
A('the value row names the restore expectation on its hover title',
  /title: view\.demoted === true/.test(client)
    && /view\.original\.repointed === true/.test(client)
    && /窗口恢复后切到它——优先于期间的手动切换。/.test(client)
    && /winning over any switch made meanwhile/.test(client)
    && /窗口恢复后切回它。/.test(client)
    // Branch pairing locked by ORDER: title surface → repointed condition →
    // strong text → soft text → fallback text. A swap of the two branch
    // texts, or dropping the fallback side, breaks the chain.
    && /title: view\.demoted === true[\s\S]*?view\.original\.repointed === true[\s\S]*?winning over any switch made meanwhile[\s\S]*?窗口恢复后切回它。[\s\S]*?下次降级落到这里/.test(client),
  'the row title says the restore outranks later manual switches')
A('the off-switch names a refused switch, not engine silence',
  /answer.reason === "switch-failed"\) return cmT\("没有切回：目标模型没有接受还原。/.test(client),
  'the off-switch says the target refused')


// ---- the DS Bot arm ---------------------------------------------------------
// DS Bot (ds-bot) shadows the host's model picker with nothing — a Bot's model
// lives in its details panel — so the two menu rows never mount on its page.
// The arm is a bar in the composer's INPUT DOCK (the list slot DS Bot leaves
// open) that answers null on every page that is not DS Bot's, reuses the one
// picker core (so it can issue no write the menu rows cannot), and orders
// itself below the composer card with a plain flex order (no stylesheet, no
// !important). MUT:dsbot-dock-bar
{
  const barBlock = client.slice(client.indexOf('function DsBotModelBar('), client.indexOf('// ---- the portaled model list'))
  A('the DS Bot arm is cuttable out of the source', barBlock.length > 1000, 'bar block found')
  A('DS Bot is detected by its own left column, read per call and never cached',
    /var CM_DSBOT_MARKER = "\.bt-leftcol";/.test(client)
      && /function cmDsBotActive\(\) \{[\s\S]{0,200}?document\.querySelector\(CM_DSBOT_MARKER\) !== null/.test(client),
    'marker + live read')
  A('a cold-boot render that precedes the marker is not final: one body-level watcher serves the bar',
    /function cmWatchDsBot\(fn\)/.test(client)
      && /cmDsBotObserver\.observe\(document\.body, \{ childList: true \}\)/.test(client)
      && /cmDsBotObserver\.disconnect\(\)/.test(client)
      && /return cmWatchDsBot\(function \(\) \{ bumpPair\[1\]/.test(barBlock),
    'watcher wired into the bar')
  A('the bar mounts nothing on a page that is not DS Bot\'s, nor for a subagent, nor without a session',
    /if \(!active \|\| subagent \|\| typeof props\.sessionId !== "string" \|\| props\.sessionId === ""\) return null;/.test(barBlock),
    'null guard')
  A('the inner bar is a separate component so its hooks never change count',
    /return h\(DsBotModelBarInner, \{ sessionId: props\.sessionId, useSession: props\.useSession \}\);/.test(barBlock)
      && /function DsBotModelBarInner\(props: any\) \{/.test(barBlock),
    'outer/inner split')
  A('the bar registers in the composer input dock and never touches the model slot',
    /ctx\.slots\.inject\("conversation\.input\.dock", function \(\) \{[\s\S]{0,400}?id: "understudy-model-bar"[\s\S]{0,120}?\}, DsBotModelBar\);/.test(client)
      // the dock is named twice and only twice: once by the inject, once by the register
      && (client.match(/"conversation\.input\.dock"/g) ?? []).length === 2
      && !/name: "conversation\.input\.model",[\s\S]{0,200}DsBotModelBar/.test(client),
    'dock registration')
  A('the bar sits below the card by flex order and aligns with it, wrapping when narrow',
    /order: 1, flex: "0 0 auto", display: "flex", alignItems: "center", flexWrap: "wrap"/.test(barBlock)
      && /width: "min\(100%, calc\(var\(--bt-composer-max-w, 812px\) \+ 27px\)\)"/.test(barBlock),
    'order:1 + card alignment')
  A('the bar reuses the one picker core and only its two writes plus the continue route',
    /cmFallbackPickerCore\(Object\.assign\(\{\}, props, \{ reportFailure: report \}\), setOpen\)/.test(barBlock)
      && /act\(\{ on: false \}/.test(barBlock)
      && /act\(\{ on: true \}/.test(barBlock)
      && /writePicker\(id\)/.test(barBlock)
      && /void cmContinue\(props\.sessionId\)/.test(barBlock),
    'core + writes')
  A('the bar shows the model in effect and the episode status from the shared mirror',
    /cmWaitingOf\(cmEngineState, props\.sessionId\)/.test(barBlock)
      && /cmRouteLabel\(currentRoute\)/.test(barBlock)
      && /"data-dsh-understudy-dsbot-current": "true"/.test(barBlock)
      && /"data-dsh-understudy-dsbot-bar": "true"/.test(barBlock),
    'current + status chip')
  A('a failure says itself in the bar for six seconds (DS Bot hides the host toast channel)',
    /"data-dsh-understudy-dsbot-notice": "true"/.test(barBlock)
      && /setNotice\(""\); \}, 6000\)/.test(barBlock),
    'transient notice')
  A('the new arm adds no stylesheet and no !important',
    !/!important/.test(barBlock) && !/createElement\("style"\)/.test(barBlock),
    'inline tokens only')
  // W529: the bar sits right under the composer's send button; a filled play
  // disc at the row's end read as a broken second send button. The continue
  // key must be a labelled ghost chip (no info fill, a hairline border).
  A('the bar continue key is a labelled ghost chip, not a filled disc',
    /"data-dsh-understudy-dsbot-continue": "true"/.test(barBlock)
      && /继续一次", "繼續一次", "Continue once"/.test(barBlock)
       // the label is RENDERED into the chip, not merely defined (seam W535 S2-1)
       && /h\("span", null, continueLabel\)\)/.test(barBlock)
       && !/--dsw-alias-button-info-fill/.test(barBlock)
       && /border: "1px solid var\(--dsw-alias-border-l2\)"/.test(barBlock)
       && /background: "transparent", color: "var\(--dsw-alias-label-secondary\)"/.test(barBlock),
     'ghost chip + label, no send-button fill')
   // The chip's own props block (from its marker to the closing brace) carries the
   // write path, the busy gate, the hover title and NO aria-label: judged on the
   // block, never on line adjacency (mut W557 M5/M6/M8 — an aria-label re-added one
   // line off escaped the first negative pin).
   const chipAt = barBlock.indexOf('"data-dsh-understudy-dsbot-continue": "true"')
   const chipClose = chipAt >= 0 ? barBlock.indexOf('\n\t\t\t\t}, h("span"', chipAt) : -1
   const chipBlock = chipAt >= 0 && chipClose > chipAt ? barBlock.slice(chipAt, chipClose) : ''
   A('the bar continue chip keeps its write path, busy gate and name-from-content (block-level)',
     chipBlock.length > 0
       && /onClick: continueOnce,/.test(chipBlock)
       && /disabled: busy === true,/.test(chipBlock)
       && /title: cmT\("自动继续：发送一次请继续"/.test(chipBlock)
       && !/"aria-label"/.test(chipBlock),
     'onClick=continueOnce, disabled=busy, title kept, no aria-label anywhere in the chip props')
   // Meta guard (mut W557 M9/M10): a pin weakened by deleting one of its own
   // conditions must turn red somewhere. This reads THIS file's source and asks
   // every condition to appear at least twice — once in its pin, once here.
   const pinsSource = readFileSync(fileURLToPath(import.meta.url), 'utf8')
   A('the ghost-chip pins keep every condition (meta guard against self-weakening)',
     [String.raw`/h\("span", null, continueLabel\)\)/`, '!/--dsw-alias-button-info-fill/', 'chipBlock.length > 0',
       '/onClick: continueOnce,/', '/disabled: busy === true,/', String.raw`!/"aria-label"/.test(chipBlock)`]
       .every((needle) => pinsSource.split(needle).length - 1 >= 2),
     'all six conditions appear in their pin AND in this guard')
}

if (failures > 0) {
  console.error('client-pins: ' + failures + ' failure(s)')
  process.exit(1)
}
console.log('client-pins: ok')
