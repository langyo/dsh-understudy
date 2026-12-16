#!/usr/bin/env node
/**
 * Source-shape guard for dsh-understudy: rules 5-8 of the family manifest
 * gate, judged on the TypeScript AST rather than on text.
 *
 * The Python side ran these four rules by matching regular expressions against
 * the file bytes, and the three-way review showed the blind spots by example:
 * a commented-out `export const name` satisfied the pattern, a `candidate.ns
 * === 'x'` inside a comment or a string was read as a live comparison, and a
 * require nested one block deeper inside its own try block was reported as
 * unguarded because the check only looked at the innermost braces. An AST has
 * no such ambiguity: comments never enter the tree, string bytes are literal
 * values, and a require either has a TryStatement ancestor or it does not.
 *
 * The name, the version and the Host kit list all come from package.json.
 * Nothing here hardcodes the plugin identity: a rename is one edit there.
 *
 *   5  the host half exports `name` equal to the package name, builds
 *      ROUTE_PREFIX as `/plugins/${name}`, and every `.ns` comparison is
 *      exactly `candidate.ns === name`
 *   6  the client half registers under the package name (window.__ModuleLoader__
 *      .load), keeps PLUGIN_ID and ROUTE_PREFIX in step with it, returns the
 *      plugin face, and every `.ns` comparison is exactly
 *      `(entry.ns || entry.name || entry.id) !== PLUGIN_ID`
 *   7  the Host kit is required, and every require of it sits inside a try
 *   8  BUILD is declared exactly once and equals the package version
 *
 * Run from the repository root: `node scripts/check_sources.ts`.
 * Exits 1 on any failure and on any syntax diagnostic.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as Ts from "typescript"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

// The compiler API is the one dependency of this gate. It is a devDependency
// (installed by `npm ci`), so a checkout without node_modules must be told to
// install rather than be handed a bare module-resolution stack trace.
let ts: typeof import("typescript")
try {
	ts = await import("typescript")
} catch {
	console.log("FAIL: [5-8] scripts/check_sources.ts: the typescript package is not installed (run `npm ci`; this gate parses the sources with the compiler API)")
	console.log("check-sources: 0 ok, 1 failed")
	process.exit(1)
}
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const NAME: string = pkg.name
const VERSION: string = pkg.version
const KITS: string[] = ((pkg.dsh || {}).client || {}).external || []

const HOST = "src/host/index.ts"
const CLIENT = "src/client/client.ts"

const okLines: string[] = []
const failLines: string[] = []

function ok(rule: number, message: string) {
	okLines.push("ok: [" + rule + "] " + message)
}

function fail(rule: number, where: string, message: string) {
	failLines.push("FAIL: [" + rule + "] " + where + " \u2013 " + message)
}

function lineOf(sf: Ts.SourceFile, node: Ts.Node): number {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function at(sf: Ts.SourceFile, node: Ts.Node): string {
	return relative(sf.fileName) + ":" + lineOf(sf, node)
}

function relative(path: string): string {
	return path.startsWith(root + "/") ? path.slice(root.length + 1) : path
}

/** Parse one source file; a syntax diagnostic is fatal for the gate. */
function parse(rel: string, rule: number): Ts.SourceFile | null {
	let source: string
	try {
		source = readFileSync(join(root, rel), "utf8")
	} catch {
		fail(rule, rel, "the file is missing, so its half of the contract cannot be judged")
		return null
	}
	const sf = ts.createSourceFile(join(root, rel), source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS)
	const diagnostics = ((sf as unknown) as { parseDiagnostics?: Ts.Diagnostic[] }).parseDiagnostics || []
	for (const diagnostic of diagnostics) {
		const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")
		const where = diagnostic.start === undefined ? rel : rel + ":" + (sf.getLineAndCharacterOfPosition(diagnostic.start).line + 1)
		fail(rule, where, "syntax error: " + message)
	}
	if (diagnostics.length) return null
	return sf
}

function visit(node: Ts.Node, fn: (node: Ts.Node) => void) {
	fn(node)
	ts.forEachChild(node, (child) => visit(child, fn))
}

function hasModifier(node: Ts.Node, kind: Ts.SyntaxKind): boolean {
	const modifiers = ts.getModifiers(node as Ts.HasModifiers) || []
	return modifiers.some((modifier) => modifier.kind === kind)
}

function declarationsNamed(sf: Ts.SourceFile, name: string): Ts.VariableDeclaration[] {
	const found: Ts.VariableDeclaration[] = []
	visit(sf, (node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node)
	})
	return found
}

function stringValue(node: Ts.Expression | undefined): string | null {
	return node !== undefined && ts.isStringLiteral(node) ? node.text : null
}

function identifierText(node: Ts.Expression | undefined): string | null {
	return node !== undefined && ts.isIdentifier(node) ? node.text : null
}

function snippet(sf: Ts.SourceFile, node: Ts.Node): string {
	const text = node.getText(sf).replace(/\s+/g, " ")
	return text.length > 72 ? text.slice(0, 69) + "..." : text
}

const COMPARISONS = [
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
]

const EQUALITY = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]

function isPropertyNamed(node: Ts.Expression, name: string): node is Ts.PropertyAccessExpression {
	return ts.isPropertyAccessExpression(node) && node.name.text === name
}

/** Does this expression hold a `.ns` property access anywhere below it? */
function mentionsNs(node: Ts.Expression): boolean {
	let found = false
	visit(node, (child) => {
		if (ts.isPropertyAccessExpression(child) && child.name.text === "ns") found = true
	})
	return found
}

function binaryOperator(node: Ts.BinaryExpression): Ts.SyntaxKind {
	return node.operatorToken.kind
}

// --- rule 5: the host half ------------------------------------------------

function ruleHost(sf: Ts.SourceFile): void {
	let broken = 0
	const exported = sf.statements.find((statement) => {
		if (!ts.isVariableStatement(statement)) return false
		if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return false
		if (statement.declarationList.declarations.length !== 1) return false
		const declaration = statement.declarationList.declarations[0]
		return ts.isIdentifier(declaration.name) && declaration.name.text === "name"
	}) as Ts.VariableStatement | undefined
	if (exported === undefined) {
		fail(5, HOST, "no `export const name = ...` statement (the host half must export its plugin name)")
		broken += 1
	} else {
		const declaration = exported.declarationList.declarations[0]
		const value = stringValue(declaration.initializer)
		if (value === null) {
			fail(5, at(sf, declaration), "`export const name` is not initialized with a string literal")
			broken += 1
		} else if (value !== NAME) {
			fail(5, at(sf, declaration), "`export const name` is " + JSON.stringify(value) + ", package.json says " + JSON.stringify(NAME))
			broken += 1
		}
	}

	const prefixes = declarationsNamed(sf, "ROUTE_PREFIX")
	if (prefixes.length !== 1) {
		fail(5, HOST, prefixes.length + " ROUTE_PREFIX declaration(s), expected exactly one")
		broken += 1
	} else {
		const initializer = prefixes[0].initializer
		if (initializer === undefined || !ts.isTemplateExpression(initializer)) {
			fail(5, at(sf, prefixes[0]), "ROUTE_PREFIX is not a template literal starting with /plugins/")
			broken += 1
		} else if (initializer.head.text !== "/plugins/") {
			fail(5, at(sf, prefixes[0]), "the template head is " + JSON.stringify(initializer.head.text) + ", expected \"/plugins/\"")
			broken += 1
		} else if (initializer.templateSpans.length !== 1) {
			fail(5, at(sf, prefixes[0]), "the template has " + initializer.templateSpans.length + " interpolation(s), expected exactly one")
			broken += 1
		} else {
			const span = initializer.templateSpans[0]
			if (span.literal.text !== "") {
				fail(5, at(sf, prefixes[0]), "the template has trailing text " + JSON.stringify(span.literal.text) + " after the name")
				broken += 1
			} else if (identifierText(span.expression) !== "name") {
				fail(5, at(sf, prefixes[0]), "the interpolation is " + JSON.stringify(snippet(sf, span.expression)) + ", not the exported `name`")
				broken += 1
			}
		}
	}

	visit(sf, (node) => {
		if (!ts.isBinaryExpression(node)) return
		if (!COMPARISONS.includes(binaryOperator(node))) return
		const left = node.left
		const right = node.right
		if (!isPropertyNamed(left, "ns") && !isPropertyNamed(right, "ns")) return
		const exact = isPropertyNamed(left, "ns")
			&& identifierText(right) === "name"
			&& binaryOperator(node) === ts.SyntaxKind.EqualsEqualsEqualsToken
		if (exact) return
		fail(5, at(sf, node), "a `.ns` comparison is `" + snippet(sf, node) + "`, not the exact shape `candidate.ns === name`")
		broken += 1
	})

	if (broken === 0) ok(5, "host half derives its identity from package.json (" + NAME + ") and compares .ns only against it")
}

// --- rule 6: the client half ---------------------------------------------

function loaderCall(sf: Ts.SourceFile): Ts.CallExpression | null {
	for (const statement of sf.statements) {
		if (!ts.isExpressionStatement(statement)) continue
		const call = statement.expression
		if (!ts.isCallExpression(call)) continue
		const callee = call.expression
		if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "load") continue
		const owner = callee.expression
		if (!ts.isPropertyAccessExpression(owner) || owner.name.text !== "__ModuleLoader__") continue
		if (identifierText(owner.expression) !== "window") continue
		return call
	}
	return null
}

function propertyOf(object: Ts.ObjectLiteralExpression, name: string): Ts.PropertyAssignment | null {
	for (const property of object.properties) {
		if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name) return property
	}
	return null
}

/** Is this the exact `(base.ns || base.name || base.id)` operand chain? */
function entryChain(node: Ts.Expression): boolean {
	if (!ts.isParenthesizedExpression(node)) return false
	const chain = node.expression
	if (!ts.isBinaryExpression(chain) || binaryOperator(chain) !== ts.SyntaxKind.BarBarToken) return false
	const tail = chain.right
	const rest = chain.left
	if (!ts.isBinaryExpression(rest) || binaryOperator(rest) !== ts.SyntaxKind.BarBarToken) return false
	const parts = [rest.left, rest.right, tail]
	const wanted = ["ns", "name", "id"]
	const bases = parts.map((part, index) => (isPropertyNamed(part, wanted[index]) ? identifierText(part.expression) : null))
	return bases[0] !== null && bases[0] === bases[1] && bases[1] === bases[2]
}

/** The nearest function-like ancestor of `node` (itself excluded). */
function owningFunction(node: Ts.Node): Ts.Node | null {
	let current = node.parent
	while (current !== undefined) {
		if (ts.isFunctionLike(current)) return current
		current = current.parent
	}
	return null
}

/** The function the loader entry hands over as its factory, if it is one. */
function factoryOf(call: Ts.CallExpression): Ts.FunctionLikeDeclaration | null {
	const entry = call.arguments[0]
	if (entry === undefined || !ts.isObjectLiteralExpression(entry)) return null
	const property = propertyOf(entry, "factory")
	const value = property === null ? undefined : property.initializer
	return value !== undefined && ts.isFunctionLike(value) ? value : null
}

function ruleClient(sf: Ts.SourceFile): void {
	let broken = 0
	const call = loaderCall(sf)
	if (call === null) {
		fail(6, CLIENT, "no top-level `window.__ModuleLoader__.load(...)` statement (the host loads the client half through it)")
		broken += 1
	} else {
		const entry = call.arguments[0]
		if (entry === undefined || !ts.isObjectLiteralExpression(entry)) {
			fail(6, at(sf, call), "the loader call takes no object literal, so its id cannot be read")
			broken += 1
		} else {
			const id = propertyOf(entry, "id")
			const value = id === null ? null : stringValue(id.initializer)
			if (value === null) {
				fail(6, at(sf, entry), "the loader entry has no string literal `id`")
				broken += 1
			} else if (value !== NAME) {
				fail(6, at(sf, id as Ts.Node), "the loader id is " + JSON.stringify(value) + ", package.json says " + JSON.stringify(NAME))
				broken += 1
			}
			if (propertyOf(entry, "factory") === null) {
				fail(6, at(sf, entry), "the loader entry has no `factory` (nothing would build the plugin)")
				broken += 1
			}
		}
	}

	const pluginIds = declarationsNamed(sf, "PLUGIN_ID")
	if (pluginIds.length !== 1) {
		fail(6, CLIENT, pluginIds.length + " PLUGIN_ID declaration(s), expected exactly one")
		broken += 1
	} else if (stringValue(pluginIds[0].initializer) !== NAME) {
		fail(6, at(sf, pluginIds[0]), "PLUGIN_ID is " + JSON.stringify(stringValue(pluginIds[0].initializer)) + ", package.json says " + JSON.stringify(NAME))
		broken += 1
	}

	const prefixes = declarationsNamed(sf, "ROUTE_PREFIX")
	if (prefixes.length !== 1) {
		fail(6, CLIENT, prefixes.length + " ROUTE_PREFIX declaration(s), expected exactly one")
		broken += 1
	} else {
		const initializer = prefixes[0].initializer
		const plus = initializer !== undefined && ts.isBinaryExpression(initializer) ? initializer : null
		const right = plus === null ? null : identifierText(plus.right)
		if (plus === null || binaryOperator(plus) !== ts.SyntaxKind.PlusToken
			|| stringValue(plus.left) !== "/plugins/" || right !== "PLUGIN_ID") {
			fail(6, at(sf, prefixes[0]), "ROUTE_PREFIX is not the string concatenation \"/plugins/\" + PLUGIN_ID")
			broken += 1
		}
	}

	// The face must come back from the loader's own factory, not from some other
	// function that happens to return a { name: PLUGIN_ID } object.
	let face: Ts.Node | null = null
	const factory = call === null ? null : factoryOf(call)
	if (factory !== null) {
		visit(factory, (node) => {
			if (face !== null || !ts.isReturnStatement(node) || node.expression === undefined) return
			// Only the factory's own returns count: a return inside a nested
			// function is some other function's face, not the plugin's.
			if (owningFunction(node) !== factory) return
			if (!ts.isObjectLiteralExpression(node.expression)) return
			const name = propertyOf(node.expression, "name")
			if (name !== null && identifierText(name.initializer) === "PLUGIN_ID") face = node
		})
	}
	if (face === null) {
		fail(6, CLIENT, "the factory never returns `{ name: PLUGIN_ID, ... }` (the plugin face has no identity)")
		broken += 1
	}

	visit(sf, (node) => {
		if (!ts.isBinaryExpression(node)) return
		if (!EQUALITY.includes(binaryOperator(node))) return
		if (!mentionsNs(node.left) && !mentionsNs(node.right)) return
		const exact = binaryOperator(node) === ts.SyntaxKind.ExclamationEqualsEqualsToken
			&& entryChain(node.left)
			&& identifierText(node.right) === "PLUGIN_ID"
		if (exact) return
		fail(6, at(sf, node), "a `.ns` comparison is `" + snippet(sf, node) + "`, not the exact shape `(entry.ns || entry.name || entry.id) !== PLUGIN_ID`")
		broken += 1
	})

	if (broken === 0) ok(6, "client half names " + NAME + " everywhere the host half does and matches entries by the one shape")
}

// --- rule 7: the Host kit behind a try ------------------------------------

function enclosingTry(node: Ts.Node): Ts.TryStatement | null {
	let current = node.parent
	while (current !== undefined) {
		if (ts.isTryStatement(current)) return current
		current = current.parent
	}
	return null
}

function ruleKit(sf: Ts.SourceFile): void {
	let broken = 0
	if (KITS.length === 0) {
		fail(7, "package.json", "dsh.client.external is empty, so no Host kit is declared and none can be required")
		return
	}
	const requested = new Map<string, Ts.CallExpression[]>()
	for (const kit of KITS) requested.set(kit, [])
	visit(sf, (node) => {
		if (!ts.isCallExpression(node)) return
		if (identifierText(node.expression) !== "require") return
		if (node.arguments.length !== 1) return
		const id = stringValue(node.arguments[0])
		if (id === null || !requested.has(id)) return
		;(requested.get(id) as Ts.CallExpression[]).push(node)
	})
	for (const [kit, calls] of requested) {
		if (calls.length === 0) {
			fail(7, CLIENT, "never requires " + kit + " (a kit declared in dsh.client.external must be required by the client half)")
			broken += 1
			continue
		}
		for (const call of calls) {
			if (enclosingTry(call) !== null) continue
			fail(7, at(sf, call), "the require of " + kit + " is not inside a try block (a host without the kit would fail the page instead of degrading)")
			broken += 1
		}
	}
	if (broken === 0) ok(7, KITS.join(", ") + " is declared and every require of it sits inside a try block")
}

// --- rule 8: the build constant -------------------------------------------

function ruleBuild(sf: Ts.SourceFile): void {
	const builds = declarationsNamed(sf, "BUILD")
	if (builds.length !== 1) {
		fail(8, CLIENT, builds.length + " BUILD declaration(s), expected exactly one (a running page could not say which build it is)")
		return
	}
	const value = stringValue(builds[0].initializer)
	if (value === null) {
		fail(8, at(sf, builds[0]), "BUILD is not initialized with a string literal")
		return
	}
	if (value !== VERSION) {
		fail(8, at(sf, builds[0]), "BUILD " + JSON.stringify(value) + " != package version " + JSON.stringify(VERSION))
		return
	}
	ok(8, "client BUILD matches package version " + VERSION)
}

// --- run ------------------------------------------------------------------

const host = parse(HOST, 5)
const client = parse(CLIENT, 6)
if (host !== null) ruleHost(host)
if (client !== null) ruleClient(client)
if (client !== null) ruleKit(client)
if (client !== null) ruleBuild(client)

for (const line of okLines) console.log(line)
for (const line of failLines) console.log(line)
console.log("check-sources: " + okLines.length + " ok, " + failLines.length + " failed")
if (failLines.length) process.exit(1)
