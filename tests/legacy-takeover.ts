#!/usr/bin/env node
/**
 * Legacy settings takeover: the plan-exhaustion policy used to live under
 * dsh-mobile-upgrade's settings namespace. A profile that installs this plugin
 * while the old entry still holds those keys would run two engines over the
 * same conversations, so the first boot (the one that finds no policy key on
 * this plugin's row yet) imports the old keys, and every boot switches the old
 * policy off.
 *
 * Every case runs against a fake of the settings face (describe returns rows,
 * update records the call and applies the patch to the row), so what is tested
 * is the shipped host half, not a copy of its logic.
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
function A(name, cond, extra) {
  if (!cond) { failures++; console.error('FAIL: ' + name + (extra ? ' (' + extra + ')' : '')) }
  else console.log('ok: ' + name)
}

const host = await import(join(root, 'dist', 'host', 'index.js'))
const POLICY_KEYS = Object.keys(host.Config.dict)
const LEGACY = 'dsh-mobile-upgrade'
const OWN = 'dsh-understudy'

/**
 * A settings face shaped the way the Host describes it: rows keyed by
 * namespace, each with a revision that moves on every successful write, and a
 * conflict thrown when a write carries a stale one.
 */
function makeSettings(initial, options = {}) {
  const rows = initial.map((row, index) => ({
    ns: row.ns,
    revision: row.revision === undefined ? index + 1 : row.revision,
    user: { ...(row.user ?? {}) },
    ...(row.schema === undefined ? {} : { schema: row.schema }),
  }))
  const updates = []
  const settings = {
    describe() {
      return rows.map((row) => ({ ns: row.ns, revision: row.revision, user: { ...row.user },
        ...(row.schema === undefined ? {} : { schema: row.schema }) }))
    },
    async update(ns, patch, revision) {
      updates.push({ ns, patch: { ...patch }, revision })
      if (options.update) await options.update({ ns, patch, revision, rows, updates })
      const row = rows.find((candidate) => candidate.ns === ns)
      if (row === undefined) throw new Error('settings: no row for ' + ns)
      if (row.revision !== revision) throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      Object.assign(row.user, patch)
      row.revision += 1
    },
  }
  const user = (ns) => rows.find((row) => row.ns === ns)?.user ?? {}
  return { settings, rows, updates, user }
}

// (a) The old plugin still holds the policy and this plugin's row is empty:
// every key the old row has is imported, then the old policy is switched off.
// Measured: emptying the imported list leaves the own row {} and nine
// assertions red. MUT:legacy-import
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'aaa/one', conversationModeProfiles: '[{"name":"p","windows":["21:00-07:00"],"lane":["bbb/two"]}]' } },
    { ns: OWN, user: {} },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  const own = fake.user(OWN)
  A('imports every policy key the old plugin holds',
    own.conversationModeLane === 'aaa/one' && typeof own.conversationModeProfiles === 'string' && own.conversationModeProfiles.includes('21:00-07:00')
      && own.conversationModeEnabled === true,
    JSON.stringify(own))
  const expect = ['conversationModeEnabled', 'conversationModeLane', 'conversationModeProfiles']
  A('reports exactly the keys it imported',
    JSON.stringify([...result.imported].sort()) === JSON.stringify([...expect].sort()) && result.error === null, result.imported.join(','))
  A('switches the old policy off', fake.user(LEGACY).conversationModeEnabled === false && result.disabledOld === true, JSON.stringify(fake.user(LEGACY)))
  A('writes once per namespace, import first', fake.updates.length === 2 && fake.updates[0].ns === OWN && fake.updates[1].ns === LEGACY,
    fake.updates.map((call) => call.ns).join(','))
}

// (b) A key this plugin already holds is never overwritten, whatever its
// value: false and '' count as held. Measured: coercing the check to a truth
// test rewrites the falsy keys from the old row. MUT:legacy-no-overwrite
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one', conversationModeProfiles: '[{"name":"p","windows":["09:00-17:00"],"lane":["bbb/two"]}]' } },
    { ns: OWN, user: { conversationModeEnabled: false, conversationModeProfiles: '' } },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  const own = fake.user(OWN)
  A('does not overwrite a key this plugin already holds, false and empty included',
    own.conversationModeEnabled === false && own.conversationModeProfiles === '' && own.conversationModeLane === undefined && result.imported.length === 0,
    JSON.stringify({ own, imported: result.imported }))
  A('still switches the old policy off', result.disabledOld === true && fake.updates.length === 1 && fake.updates[0].ns === LEGACY, JSON.stringify(fake.updates))
}

// (c) No old row at all (a fresh profile): nothing is written and nothing is
// reported as disabled.
{
  const fake = makeSettings([{ ns: OWN, user: {} }])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a profile without the old plugin is left alone', fake.updates.length === 0 && result.imported.length === 0 && result.disabledOld === false && result.error === null, JSON.stringify(fake.updates))
}

// (d) The old plugin is already off: no second write to it.
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: false, conversationModeLane: 'old/one' } },
    { ns: OWN, user: { conversationModeLane: 'new/two' } },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('an already switched-off old plugin is not written again', fake.updates.length === 0 && result.disabledOld === false, JSON.stringify(fake.updates))
}

// (d2) The old row holds policy keys but has never set the master switch (the
// old engine runs on its default, on). An unset key is not "off": the old
// policy is switched off. Measured: reading the key as a truth test skips
// the write and leaves both engines running. MUT:legacy-disable-unset-key
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeLane: 'old/one' } },
    { ns: OWN, user: {} },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('an old row that never set the master switch is switched off',
    result.imported.length === 1 && fake.user(LEGACY).conversationModeEnabled === false && result.disabledOld === true,
    JSON.stringify({ result, legacy: fake.user(LEGACY) }))
}

// (d3) The old plugin retired the field itself: dsh-mobile-upgrade 0.14.1
// dropped conversationModeEnabled from its schema, so the Host stops serving
// it and every write refuses with "Config field ... is not volatile" — the
// permanent boot error the field report showed. The row says so: neither the
// projected user value nor the volatile form's schema carries the key, so the
// takeover records the old policy as already retired and writes nothing.
// MUT:legacy-field-gone
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeLane: 'old/one' },
      // The real row's schema face: schemastery's { uid, refs } JSON of the
      // Host's volatile form. The root's dict declares every field a write
      // would accept — conversationModeEnabled is no longer among them.
      schema: { uid: 7, refs: { 7: { type: 'object', dict: { conversationModeLane: 8, conversationModeProfiles: 9 } }, 8: { type: 'string' }, 9: { type: 'string' } } } },
    { ns: OWN, user: {} },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a retired master switch is recorded as already disabled, never written, never an error',
    fake.updates.every((call) => call.ns !== LEGACY) && result.disabledOld === true && result.error === null
      && fake.user(LEGACY).conversationModeEnabled === undefined,
    JSON.stringify({ updates: fake.updates.map((call) => call.ns), result }))
}

// (d4) The schema still declares the master switch (an old plugin, or any row
// whose form still projects it): the unset key is still switched off, exactly
// as (d2) — the schema read must not swallow a live field.
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeLane: 'old/one' },
      schema: { uid: 7, refs: { 7: { type: 'object', dict: { conversationModeEnabled: 8, conversationModeLane: 9 } }, 8: { type: 'boolean' }, 9: { type: 'string' } } } },
    { ns: OWN, user: { conversationModeLane: 'new/two' } },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a schema that still declares the master switch is still switched off',
    result.disabledOld === true && fake.user(LEGACY).conversationModeEnabled === false && result.error === null,
    JSON.stringify({ result, legacy: fake.user(LEGACY) }))
}

// (e) A settings conflict on the import: the rows are re-read and the write is
// tried once more.
{
  let bumped = false
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } },
    { ns: OWN, user: {} },
  ], {
    update(call) {
      if (!bumped && call.ns === OWN) {
        bumped = true
        call.rows.find((row) => row.ns === OWN).revision += 1
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
    },
  })
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a conflict on the import is retried once', bumped && fake.user(OWN).conversationModeLane === 'old/one' && result.imported.includes('conversationModeLane'),
    JSON.stringify({ imported: result.imported, own: fake.user(OWN) }))
  A('the old policy is switched off after the retry', result.disabledOld === true, JSON.stringify(result))
}

// (e2) The same conflict on the disable write: retried once as well.
{
  let bumped = false
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true } },
    { ns: OWN, user: { conversationModeLane: 'new/two' } },
  ], {
    update(call) {
      if (!bumped && call.ns === LEGACY) {
        bumped = true
        call.rows.find((row) => row.ns === LEGACY).revision += 1
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
    },
  })
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a conflict on switching the old policy off is retried once', bumped && result.disabledOld === true && fake.user(LEGACY).conversationModeEnabled === false, JSON.stringify(result))
}

// (f) The import fails for another reason: the old plugin keeps running so the
// user is not left with no engine at all, and the failure is reported to the
// caller. Measured: switching the old row off before the failing write turns
// this red. MUT:legacy-failed-import
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } },
    { ns: OWN, user: {} },
  ], {
    update(call) {
      if (call.ns === OWN) throw new Error('disk full')
    },
  })
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a failed import leaves the old policy running and is reported',
    fake.user(LEGACY).conversationModeEnabled === true && fake.updates.length === 1
      && typeof result.error === 'string' && result.error.includes('disk full') && result.disabledOld === false,
    JSON.stringify({ result, updates: fake.updates.length }))
}

// (g) One-shot: once this plugin's row holds a policy key, nothing is ever
// imported again — a key cleared here stays cleared. Measured: dropping the
// "no key yet" guard re-imports the cleared key on the next boot.
// MUT:legacy-one-shot
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } },
    { ns: OWN, user: {} },
  ])
  await host.takeOverLegacySettings(fake.settings)
  delete fake.rows.find((row) => row.ns === OWN).user.conversationModeLane
  const again = await host.takeOverLegacySettings(fake.settings)
  A('a second boot imports nothing, so a key cleared here stays cleared',
    fake.user(OWN).conversationModeLane === undefined && again.imported.length === 0, JSON.stringify({ own: fake.user(OWN), again }))
}

// (h) Identity: the import lands on this plugin's own namespace only. A row
// that merely looks like it (another namespace) is never written.
// MUT:legacy-identity
{
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } },
    { ns: 'dsh-understudy-x', user: {} },
  ])
  const result = await host.takeOverLegacySettings(fake.settings)
  A('a profile without this plugin own row is left alone', fake.updates.length === 0 && result.imported.length === 0, JSON.stringify(fake.updates))
}

// (i) The Host wiring: apply() runs the takeover once the loader settles (read
// through the loader service face, never ctx.root), keeps its record per
// activation, and the state route reports it next to the engine snapshot.
// MUT:legacy-loader-face MUT:legacy-record-per-activation MUT:legacy-state-snapshot
{
  const loader = { await: () => Promise.resolve() }
  let handler = null
  const warnings = []
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } },
    { ns: OWN, user: {} },
  ])
  const logger = { info() {}, warn(...args) { warnings.push(args.join(' ')) }, error() {} }
  const fakeCtx = {
    logger: () => logger,
    get(key) { return key === 'loader' ? loader : undefined },
    on: () => () => {},
    effect(fn) { const dispose = fn(); return dispose },
    inject(deps, fn) {
      if (deps.includes('settings')) fn({ settings: fake.settings })
      if (deps.includes('webServer')) fn({ get: (key) => (key === 'webServer' ? { register: (options) => { handler = options.handler; return () => {} } } : undefined), effect: () => {} })
    },
  }
  let applyThrew = null
  try { host.apply(fakeCtx, { conversationModeEnabled: false, conversationModeWakeBatch: 1 }) } catch (error) { applyThrew = error }
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const res = { headersSent: false, writableEnded: false, status: 0, body: '', writeHead(code) { this.status = code; this.headersSent = true }, end(text) { this.body += text ?? ''; this.writableEnded = true } }
  await handler({ method: 'GET', url: '/plugins/dsh-understudy/conversation-mode/state', headers: {} }, res)
  const state = JSON.parse(res.body)
  A('apply() runs the takeover after the loader settles, through the loader face',
    applyThrew === null && fake.user(LEGACY).conversationModeEnabled === false && warnings.filter((line) => line.includes('takeover')).length === 0,
    String(applyThrew) + ' | ' + warnings.join(' | '))
  A('the state route reports the takeover record beside the engine snapshot',
    state.enabled === false && state.legacyTakeover !== undefined && state.legacyTakeover.disabledOld === true && state.legacyTakeover.note === 'done'
      && Array.isArray(state.legacyTakeover.imported) && state.legacyTakeover.imported.includes('conversationModeLane'),
    JSON.stringify(state))
}

// (i2) A Host without a loader face still runs the takeover on the next tick.
{
  let handler = null
  const fake = makeSettings([
    { ns: LEGACY, user: { conversationModeEnabled: true } },
    { ns: OWN, user: {} },
  ])
  const logger = { info() {}, warn() {}, error() {} }
  const fakeCtx = {
    logger: () => logger,
    get() { return undefined },
    on: () => () => {},
    effect(fn) { const dispose = fn(); return dispose },
    inject(deps, fn) {
      if (deps.includes('settings')) fn({ settings: fake.settings })
      if (deps.includes('webServer')) fn({ get: (key) => (key === 'webServer' ? { register: (options) => { handler = options.handler; return () => {} } } : undefined), effect: () => {} })
    },
  }
  host.apply(fakeCtx, { conversationModeEnabled: false })
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
  A('a Host without a loader face still gets the takeover', fake.user(LEGACY).conversationModeEnabled === false, JSON.stringify(fake.user(LEGACY)))
}

// (j) The record is per activation: a second apply() starts from "not run
// yet", and a failed activation reports no import.
{
  const loader = { await: () => Promise.resolve() }
  const makeCtx = (fake) => ({
    logger: () => ({ info() {}, warn() {}, error() {} }),
    get(key) { return key === 'loader' ? loader : undefined },
    on: () => () => {},
    effect(fn) { const dispose = fn(); return dispose },
    inject(deps, fn) {
      if (deps.includes('settings')) fn({ settings: fake.settings })
      if (deps.includes('webServer')) fn({ get: (key) => (key === 'webServer' ? { register: (options) => { handlers.push(options.handler); return () => {} } } : undefined), effect: () => {} })
    },
  })
  const handlers = []
  const good = makeSettings([{ ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } }, { ns: OWN, user: {} }])
  host.apply(makeCtx(good), { conversationModeEnabled: false })
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const bad = makeSettings([{ ns: LEGACY, user: { conversationModeEnabled: true, conversationModeLane: 'old/one' } }, { ns: OWN, user: {} }], {
    update(call) { if (call.ns === OWN) throw new Error('boom') },
  })
  host.apply(makeCtx(bad), { conversationModeEnabled: false })
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const get = async (fn) => {
    const res = { headersSent: false, writableEnded: false, body: '', writeHead() { this.headersSent = true }, end(text) { this.body += text ?? '' } }
    await fn({ method: 'GET', url: '/plugins/dsh-understudy/conversation-mode/state', headers: {} }, res)
    return JSON.parse(res.body).legacyTakeover
  }
  const first = await get(handlers[0])
  const second = await get(handlers[1])
  A('each activation keeps its own takeover record', first.imported.length === 2 && first.disabledOld === true
    && second.imported.length === 0 && second.disabledOld === false && String(second.note).startsWith('failed'), JSON.stringify({ first, second }))
}

if (failures > 0) {
  console.error('legacy-takeover: ' + failures + ' failure(s)')
  process.exit(1)
}
console.log('legacy-takeover: ok')
