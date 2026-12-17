/**
 * End-to-end check of the shipped artifacts: both halves actually run.
 *
 * Nothing here greps a file. The host half is imported as the installed
 * package would import it; the client half is compiled as a classic script in
 * a vm context with a stand-in `window.__ModuleLoader__` (the way the Host
 * loads it) and its factory is then called under two different `require`s:
 *
 *   * a recording one, which must see the Host UI kit requested and must get a
 *     working plugin face back;
 *   * a throwing one, which must NOT take the page down: the kit guard exists
 *     so a host that does not serve the kit still gets a plugin.
 *     MUT:smoke-kit-guard
 *
 * The face is then activated in both cases. A plugin whose `apply` throws is a
 * plugin that never starts, and the shape gates cannot see that: they never run
 * the code. MUT:smoke-apply-throws The context it is activated with is a permissive Proxy, so the test
 * judges `apply` itself, not the fixture's idea of what a ctx carries.
 *
 * The sandbox is a browser surface, not a stub: `window`, `self` and
 * `globalThis` are one object (as they are in a page), and the DOM calls a
 * settings page makes are present and return elements that hold up. A client
 * half that reaches for the DOM must work here, or this test would be the
 * reason the settings page could not be written against it.
 *
 * The stub loader *counts*: every `load(...)` call it receives is kept, not
 * just the last one. That count is where "this plugin registers exactly once"
 * is actually asserted, and it is the half of that promise scripts/
 * check_sources.ts cannot keep: the shape gate sees a registration only when
 * it is spelled on the loader (`window.__ModuleLoader__.load(...)`), so an
 * alias (`var ml = window.__ModuleLoader__; ml.load(...)`), a `.call`/`.apply`
 * on the method or a `Reflect.apply` is invisible to it. MUT:smoke-alias-register
 * All of those do run here, so the count catches them: it has to be exactly 1
 * once the script has loaded, and it has to stay 1 through every factory call
 * and every activation (a registration added at factory time is still a second
 * registration). MUT:smoke-factory-register
 *
 * A text match cannot tell any of that from a comment, and the compiled bundle
 * is what the profile layer ships, so the artifacts are judged on the bytes
 * that ship. Run from the repository root: `node tests/smoke.ts`.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const NAME: string = pkg.name
const KITS: string[] = ((pkg.dsh || {}).client || {}).external || []

const okLines: string[] = []
const failLines: string[] = []

function A(name: string, cond: boolean) {
	if (cond) okLines.push("ok: " + name)
	else failLines.push("FAIL: " + name)
}

function thrown(what: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error)
	return what + " threw " + message
}

interface Face {
	name?: unknown
	inject?: unknown
	apply?: unknown
}

function validFace(face: unknown): boolean {
	if (face === null || typeof face !== "object") return false
	const plugin = face as Face
	return plugin.name === NAME && Array.isArray(plugin.inject) && typeof plugin.apply === "function"
}

// --- a browser-shaped sandbox ---------------------------------------------

interface StubElement {
	style: Record<string, unknown>
	classList: { add(...names: string[]): void; remove(...names: string[]): void; contains(name: string): boolean; toggle(name: string): boolean }
	dataset: Record<string, string>
	textContent: string
	className: string
	isConnected: boolean
	setAttribute(name: string, value: string): void
	getAttribute(name: string): string | null
	appendChild(child: unknown): unknown
	removeChild(child: unknown): unknown
	addEventListener(): void
	removeEventListener(): void
	children: unknown[]
	attributes: Record<string, string>
}

/** An element stub that holds up under what a settings page does to one. */
function makeElement(tag: string): StubElement {
	const attributes: Record<string, string> = {}
	const children: unknown[] = []
	const classes = new Set<string>()
	const element: StubElement = {
		style: {},
		classList: {
			add: (...names: string[]) => { for (const name of names) classes.add(name) },
			remove: (...names: string[]) => { for (const name of names) classes.delete(name) },
			contains: (name: string) => classes.has(name),
			toggle: (name: string) => {
				if (classes.has(name)) { classes.delete(name); return false }
				classes.add(name); return true
			},
		},
		dataset: {},
		textContent: "",
		className: "",
		isConnected: true,
		setAttribute: (name: string, value: string) => { attributes[name] = String(value) },
		getAttribute: (name: string) => (name in attributes ? attributes[name] : null),
		appendChild: (child: unknown) => { children.push(child); return child },
		removeChild: (child: unknown) => {
			const at = children.indexOf(child)
			if (at >= 0) children.splice(at, 1)
			return child
		},
		addEventListener: () => {},
		removeEventListener: () => {},
		children,
		attributes,
	}
	void tag
	return element
}

interface RecordingConsole {
	logs: string[]
	errors: string[]
	log(...args: unknown[]): void
	error(...args: unknown[]): void
	warn(...args: unknown[]): void
	info(...args: unknown[]): void
	debug(...args: unknown[]): void
}

function makeConsole(): RecordingConsole {
	const logs: string[] = []
	const errors: string[] = []
	const record = (into: string[]) => (...args: unknown[]) => {
		into.push(args.map((argument) => (typeof argument === "string" ? argument : String(argument))).join(" "))
	}
	return { logs, errors, log: record(logs), error: record(errors), warn: record(logs), info: record(logs), debug: record(logs) }
}

/**
 * A context that answers every question, for activating a plugin face: reading
 * any property yields the same permissive proxy, calling it yields that proxy,
 * so `apply(ctx)` can reach for whatever a real Host would hand it without this
 * test having to model the Host. `then` is undefined so the proxy is not thenable.
 */
function tolerant(label: string): unknown {
	const target = function tolerant() {}
	const proxy: unknown = new Proxy(target, {
		get: (_target, property) => {
			if (property === "then") return undefined
			if (property === Symbol.toPrimitive) return () => ""
			if (property === "toString") return () => label
			if (property === "valueOf") return () => 0
			return proxy
		},
		apply: () => proxy,
		construct: () => proxy,
		has: () => true,
		getPrototypeOf: () => null,
	})
	return proxy
}

/**
 * The browser surface a client half may reach for. `loads` is where the stub
 * loader writes; without one a private recorder is created, which keeps the
 * strict-mode probe below on a count of its own.
 * comment-gate-ok: fixture plumbing (a parameter default of the harness), not a claim about the plugin under test.
 */
function makeSandbox(record: RecordingConsole, loads: LoadRecorder = { calls: [] }): Record<string, unknown> {
	const sandbox: Record<string, unknown> = {
		console: record,
		navigator: { userAgent: "dsh-smoke", language: "en", languages: ["en"], platform: "smoke" },
		location: { href: "http://localhost/", origin: "http://localhost", pathname: "/", search: "", hash: "" },
		document: {
			createElement: (tag: string) => makeElement(tag),
			createElementNS: (_namespace: string, tag: string) => makeElement(tag),
			createTextNode: (text: string) => { const node = makeElement("#text"); node.textContent = text; return node },
			body: makeElement("body"),
			head: makeElement("head"),
			documentElement: makeElement("html"),
			querySelector: () => null,
			querySelectorAll: () => [],
			addEventListener: () => {},
			removeEventListener: () => {},
		},
		setTimeout: (callback: () => void) => { void callback; return 0 },
		clearTimeout: () => {},
		setInterval: () => 0,
		clearInterval: () => {},
		queueMicrotask: (callback: () => void) => { void callback },
		requestAnimationFrame: (callback: () => void) => { void callback; return 0 },
		cancelAnimationFrame: () => {},
	}
	// In a page, window === self === globalThis. The client half may reach for
	// any of the three, and the loader is registered on the one the Host calls
	// its window.
	const self = sandbox
	sandbox.window = self
	sandbox.self = self
	sandbox.globalThis = self
	;(self.window as Record<string, unknown>).__ModuleLoader__ = {
		load(candidate: { id?: unknown; factory?: unknown }) {
			loads.calls.push(candidate)
		},
	}
	return sandbox
}

/**
 * What the stub loader received, in call order. The last call is the entry the
 * Host would have registered from this script; the *count* is what the
 * single-registration claim rests on. A loader that kept only the last call
 * could not tell one registration from three.
 */
interface LoadRecorder {
	calls: Array<{ id?: unknown; factory?: unknown }>
}

const registration: LoadRecorder = { calls: [] }

// ① the host half, imported as the package entry point ---

let host: Record<string, unknown> | null = null
try {
	host = await import(join(root, "dist", "host", "index.js"))
	A("dist/host/index.js imports", true)
} catch (error) {
	A("dist/host/index.js imports (" + thrown("import", error) + ")", false)
}
if (host !== null) {
	A("the host half exports the package name", host.name === NAME)
	A("the host half exports an apply function", typeof host.apply === "function")
	// No assertion on ROUTE_PREFIX: whether the host half re-exports it is not a
	// contract, and an `if ("ROUTE_PREFIX" in host)` assertion passed by simply
	// deleting the export. The shape gate pins the constant; nothing here should
	// depend on it being exported.
}

// ② the client half, compiled and run as the Host runs it ---

let source = ""
try {
	source = readFileSync(join(root, "dist", "client", "client.js"), "utf8")
	A("dist/client/client.js is readable", true)
} catch (error) {
	A("dist/client/client.js is readable (" + thrown("read", error) + ")", false)
}

const record = makeConsole()
let compiled = false
if (source !== "") {
	const context = vm.createContext(makeSandbox(record, registration))
	try {
		// A classic script: an ESM tail (`export {}`) or any other syntax the
		// Host cannot consume fails right here, which is the point.
		const script = new vm.Script(source, { filename: "dist/client/client.js" })
		script.runInContext(context)
		compiled = true
		A("dist/client/client.js compiles as a classic script", script !== undefined)
	} catch (error) {
		A("dist/client/client.js compiles as a classic script (" + thrown("compile", error) + ")", false)
	}
}

// Snapshot, not a live view: the assertion at the end of this file compares
// the count after the factory and the activations against this one. The entry
// stays the object registered at load time even if something registers again.
const registeredAtLoad = registration.calls.length
const entry = registeredAtLoad === 0 ? null : registration.calls[registeredAtLoad - 1]
A("the client half registers itself with the module loader", entry !== null)
A("the client half registers exactly once while the script loads", registeredAtLoad === 1)
const loaded = entry as { id?: unknown; factory?: unknown } | null
A("the loader entry names the package", loaded !== null && loaded.id === NAME)
A("the loader entry carries a factory", loaded !== null && typeof loaded.factory === "function")
A("registering the plugin writes nothing to the error console", record.errors.length === 0)

let factory: ((request: (id: string) => unknown) => Face) | null = null
if (loaded !== null && typeof loaded.factory === "function") {
	factory = loaded.factory as (request: (id: string) => unknown) => Face
}

// ③ the factory with a recording require: the kit is asked for ---

const requested: string[] = []
let face: Face | null = null
let recorded = false
if (factory !== null && compiled) {
	try {
		const recording = (id: string) => {
			requested.push(id)
			return { stub: id }
		}
		face = factory(recording)
		recorded = true
		A("the factory runs with a require that resolves", true)
	} catch (error) {
		A("the factory runs with a require that resolves (" + thrown("factory", error) + ")", false)
	}
}
if (recorded) {
	A("the factory returns the plugin face named after the package", face !== null && validFace(face))
	A("the factory requests every Host kit declared in package.json", KITS.length > 0 && KITS.every((kit) => requested.includes(kit)))
}

// ④ the same factory with a require that refuses the kit: still loads ---

let degradedFace: Face | null = null
if (factory !== null && compiled) {
	try {
		const refusing = (id: string) => {
			if (KITS.includes(id)) throw new Error("kit missing")
			return { stub: id }
		}
		degradedFace = factory(refusing)
		A("the factory survives a require that refuses the Host kit", validFace(degradedFace))
	} catch (error) {
		A("the factory survives a require that refuses the Host kit (" + thrown("factory", error) + ")", false)
	}
}

// ④b the host half's apply: the Host calls it with its own ctx ---

if (host !== null && typeof host.apply === "function") {
	// A placeholder apply takes no arguments today, so nothing here feeds it a
	// shape it could trip over; what this pins is that activating the host half
	// is not itself an error, which the import alone could not show. The ctx is
	// the same permissive proxy the client faces get, so a future apply that
	// reaches for ctx.slots or ctx.logger fails here only if it really throws.
	try {
		const ctx = tolerant("ctx")
		const logger = tolerant("logger")
		;(host.apply as (...args: unknown[]) => unknown).call(host, ctx, logger)
		A("the host half applies against a Host-shaped ctx", true)
	} catch (error) {
		A("the host half applies against a Host-shaped ctx (" + thrown("apply", error) + ")", false)
	}
}

// ④c the bundle must not seep strict mode into the Host's classic script ---

/*
 * The Host runs the client bundle as a classic script, in a page whose own
 * scripts are sloppy. A leading "use strict" in our bundle would make every
 * *later* script in that same script context strict, and sloppy-mode code that
 * relies on `this` being the global object breaks quietly, somewhere else.
 *
 * The check is an observable one rather than a text match on the first bytes:
 * our bundle and a sloppy sibling are concatenated into one classic script and
 * run in one fresh context, and the sibling records what `this` was inside a
 * plain function call. Prepending "use strict"; to dist/client/client.js makes
 * this red, which is the whole point of it.
 */
if (source !== "") {
	// Declared with `var`, not as an implicit global: under a leaked "use strict"
	// the implicit assignment would throw a ReferenceError of its own, and the
	// test would go red for the wrong reason instead of reporting what the
	// sibling observed.
	const probe = "var __probe = (function(){ return this; })(); var __sloppy = __probe === globalThis;"
	try {
		const context = vm.createContext(makeSandbox(makeConsole()))
		new vm.Script(source + "\n;\n" + probe, { filename: "dist/client/client.js+sloppy-sibling" }).runInContext(context)
		const leaked = (context as { __sloppy?: unknown }).__sloppy
		A("dist/client/client.js does not put a sloppy sibling into strict mode", leaked === true)
	} catch (error) {
		A("dist/client/client.js does not put a sloppy sibling into strict mode (" + thrown("run", error) + ")", false)
	}
}

// ⑤ both faces activate: apply(ctx) must not throw ---

function activate(label: string, plugin: Face | null): void {
	if (plugin === null || typeof plugin.apply !== "function") {
		A("the " + label + " face activates with a Host-shaped ctx", false)
		return
	}
	const ctx = tolerant("ctx")
	const logger = tolerant("logger")
	const errors = record.errors.length
	try {
		;(plugin.apply as (...args: unknown[]) => unknown).call(plugin, ctx, logger)
		A("the " + label + " face activates with a Host-shaped ctx", true)
		A("activating the " + label + " face writes nothing to the error console", record.errors.length === errors)
		if (record.errors.length !== errors) {
			for (const line of record.errors.slice(errors)) console.log("  console.error: " + line)
		}
	} catch (error) {
		A("the " + label + " face activates with a Host-shaped ctx (" + thrown("apply", error) + ")", false)
	}
}

if (recorded) activate("resolved", face)
if (degradedFace !== null) activate("degraded", degradedFace)

// ⑥ nothing registered after the load ---

/*
 * The factory runs while the Host is loading the plugin, and an `apply` runs
 * later still; a `load(...)` reached from either is a second registration for
 * the same id, which the Host throws on. The shape gate cannot see one spelled
 * on an alias, so the count says it here: the stub loader saw exactly one call
 * when the script finished, and it must still have seen exactly one after both
 * factory calls and both activations.
 */
A(
	"the factory and the applied faces register nothing (" + registeredAtLoad + " load call(s) at load, "
		+ registration.calls.length + " after the factory and the activations)",
	registration.calls.length === registeredAtLoad,
)

for (const line of okLines) console.log(line)
for (const line of failLines) console.log(line)
console.log("smoke: " + okLines.length + " ok, " + failLines.length + " failed")
if (failLines.length) process.exit(1)