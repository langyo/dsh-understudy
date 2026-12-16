/**
 * End-to-end check of the shipped artifacts: both halves actually load.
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
 *
 * A text match cannot tell either of those from a comment, and the compiled
 * bundle is what the profile layer ships, so both halves are judged on the
 * bytes that ship. Run from the repository root: `node tests/smoke.ts`.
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
	if ("ROUTE_PREFIX" in host) {
		A("the host half derives its route prefix from the package name", host.ROUTE_PREFIX === "/plugins/" + NAME)
	}
}

// ② the client half, compiled and run as the Host runs it ---

let source = ""
try {
	source = readFileSync(join(root, "dist", "client", "client.js"), "utf8")
	A("dist/client/client.js is readable", true)
} catch (error) {
	A("dist/client/client.js is readable (" + thrown("read", error) + ")", false)
}

let entry: { id?: unknown; factory?: unknown } | null = null
let compiled = false
if (source !== "") {
	const sandbox: Record<string, unknown> = {
		console,
		window: {
			__ModuleLoader__: {
				load(candidate: { id?: unknown; factory?: unknown }) {
					entry = candidate
				},
			},
		},
	}
	const context = vm.createContext(sandbox)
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

A("the client half registers itself with the module loader", entry !== null)
const loaded = entry as { id?: unknown; factory?: unknown } | null
A("the loader entry names the package", loaded !== null && loaded.id === NAME)
A("the loader entry carries a factory", loaded !== null && typeof loaded.factory === "function")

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

let guarded = false
if (factory !== null && compiled) {
	try {
		const refusing = (id: string) => {
			if (KITS.includes(id)) throw new Error("kit missing")
			return { stub: id }
		}
		const degraded = factory(refusing)
		A("the factory survives a require that refuses the Host kit", validFace(degraded))
	} catch (error) {
		A("the factory survives a require that refuses the Host kit (" + thrown("factory", error) + ")", false)
	}
}

for (const line of okLines) console.log(line)
for (const line of failLines) console.log(line)
console.log("smoke: " + okLines.length + " ok, " + failLines.length + " failed")
if (failLines.length) process.exit(1)
