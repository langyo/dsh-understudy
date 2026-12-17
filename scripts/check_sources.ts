#!/usr/bin/env node
/**
 * Source-shape guard for this plugin: rules 2 and 4-8 of the family manifest
 * gate, judged on the TypeScript AST, on a real YAML parse and on the real
 * semver package, never on file text.
 *
 * The text matcher this replaced could not tell code from comments, from string
 * bytes or from nested blocks: a commented-out `export const name` passed, a
 * `candidate.ns === 'x'` inside a comment was read as a live comparison, and a
 * require one block deeper inside its own try block was reported as unguarded.
 * An AST has none of those ambiguities, and rule 4 is a YAML parse for the same
 * reason: `- insert:` followed by two list items is not the patch that carries
 * one entry, however few lines it takes. Rule 2 is that argument one step
 * further: a hand-written range regex cannot tell a range a resolver accepts
 * from one that means `*` or a whole 0.x line, so the gate asks the resolver.
 *
 * The contract of this gate -- read it before changing a source file to suit it
 * ----------------------------------------------------------------------------
 * What this gate pins is the canonical spelling this repository writes, not
 * every spelling that means the same thing. These equivalences are accepted on
 * purpose:
 *
 *   * constants: a string may be written literally, or carried by a const/let/
 *     var holding a string literal, through at most three identifier hops, so
 *     `export const name = NAME` is judged like `export const name = "x"`;
 *   * operand order: an equality may put either side first, so
 *     `name === candidate.ns` is judged like `candidate.ns === name`;
 *   * property access: a key may be written `.ns` or `["ns"]`;
 *   * route prefixes: the template `/plugins/<id>` and the concatenation
 *     "/plugins/" + <id> are the same prefix, on both halves;
 *   * loader access: `window.__ModuleLoader__` may be written
 *     `window["__ModuleLoader__"]`, and the receiver of `.load` may be any
 *     object that reaches the loader by that name (`globalThis`, an alias);
 *   * a template literal with no interpolation counts as its text.
 *
 * Anything else is refused on purpose. The gate exists so every plugin in the
 * family is written one way; a new spelling is a change to *this* file,
 * reviewed as a change to the contract, not a local shortcut in a plugin.
 *
 * What this gate does not promise -- do not read it as promising these:
 *
 *   * it never runs the Host's module loader, so it cannot say what a real Host
 *     does with a registration whose shape it accepted, nor how many times the
 *     file registers when it runs;
 *   * it never routes a request, so it cannot say whether a route is reachable
 *     behind the prefix it checks;
 *   * it does not execute the plugin at all. Behaviour belongs to
 *     tests/smoke.ts and to the engine's own tests.
 *
 * Rules:
 *
 *   2  engines.dsh is a range the semver package accepts and that refuses at
 *      least one host version: a range every host satisfies claims
 *      compatibility with every host, which is worse than declaring none.
 *      The refusal is judged two ways because a wildcard has two spellings.
 *      The one semver normalizes -- `*`, the x-ranges and the 0.x wildcards
 *      `^0.*`/`~0.x`/`0.x`, all of which reach `<1.0.0-0` or `*` -- is
 *      matched against those normal forms. The one it does not normalize
 *      (`>=0.0.0-0`, `>=0.0.0 <1 || >=1.0.0`, `0 - 999999`) is caught by
 *      asking the resolver about versions instead of ranges, since these
 *      cover the whole ladder while no single comparator says so
 *   4  cordis.patch.yml parses as one insert list holding exactly one entry: a
 *      mapping whose keys are exactly {insert}, whose `insert` is a list of
 *      exactly one mapping, and that mapping's `id` and `name` are strings,
 *      equal to each other and equal to the package name (other keys on that
 *      innermost entry are allowed, so an entry may grow options)
 *   5  the host half declares `name` exactly once in the file, at the module top
 *      level, exported, resolving to the package name; declares ROUTE_PREFIX
 *      exactly once at the top level as `/plugins/<name>`; and every comparison
 *      that touches `.ns` is exactly `<candidate>.ns === <name>` with the name
 *      not shadowed at the use site
 *   6  the client half registers through exactly one top-level
 *      `window.__ModuleLoader__.load(...)` call whose entry carries only
 *      {id, factory}, id resolving to the package name and factory being a
 *      function; the file contains exactly one such call *anywhere*, and it is
 *      that top-level statement; PLUGIN_ID, ROUTE_PREFIX and BUILD are each
 *      declared exactly once and are direct statements of that factory body,
 *      and nothing below that factory reassigns any of the three; the factory's
 *      own single return hands back a face whose `name` resolves to PLUGIN_ID;
 *      and every `.ns` comparison is exactly
 *      `(entry.ns || entry.name || entry.id) !== PLUGIN_ID`
 *
 *      What this rule can see is a registration *spelled on the loader*: the
 *      call's receiver has to reach `__ModuleLoader__` by name. An alias
 *      (`var ml = window.__ModuleLoader__; ml.load(...)`), a `.call`/`.apply`
 *      on the method, or a `Reflect.apply` is a registration this file does
 *      not follow, and chasing them is a static analysis this gate does not
 *      want. "Registers exactly once, ever" is therefore not a shape this
 *      rule asserts: it is behaviour, and tests/smoke.ts asserts it, counting
 *      every `load` call its stub receives while the script loads, while the
 *      factory runs and while the face activates. Together the two cover what
 *      neither covers alone.
 *   7  every `require(...)` argument resolves -- the gate does not follow a
 *      dynamic require -- every kit declared in dsh.client.external is required
 *      at least once, and every require of one sits inside a try block whose
 *      nearest enclosing function is the factory itself. Both halves of that
 *      matter: a closure or arrow declared inside the try runs when it is
 *      called, which is after the try has returned, so the guard is not on the
 *      path its body takes. A class body is refused the same way, and on
 *      purpose: a field initializer runs at `new`, not where it is written, and
 *      a class declared and instantiated inside one try is not a shape this
 *      repository writes. The gate matches the identifier `require` literally:
 *      an alias (`const req = require; req(kit)`) is not followed, and the kit
 *      guard's runtime behaviour is the part tests/smoke.ts covers. A try's
 *      catch and finally blocks do not count either: they run after the failure
 *      the guard exists to survive; nor does a try with no catch clause, which
 *      swallows nothing. In the other direction, a require of a
 *      module that is neither a declared kit nor one of HOST_BASELINE_MODULES
 *      (the ids `@deepseek-ai/dsh-client-ui-react` provides to every bundle)
 *      must itself sit inside a try block of the factory: the Host's module
 *      table only holds the declared and the baseline kinds, and an unguarded
 *      require of anything else takes the whole client half down when the
 *      bundle is materialized
 *   8  BUILD resolves to the package version, through the same hop budget
 *
 * Rules 2 and 4 used to live in scripts/check_manifest.py, as a shape regex and
 * a three-line text match. They live here now: rule 2 asks the semver package
 * the same question a marketplace resolver asks (twice: about ranges, then
 * about the versions those ranges are supposed to admit), and rule 4 asks a
 * YAML parser for the structure. Python keeps 1, 3, 9, 10 and 11, and this
 * file prints rules 2 and 4-8 in the same ok:/FAIL: format, so the pair still
 * covers 1-11.
 *
 * Run from the repository root: `node scripts/check_sources.ts`.
 * Exits 1 on any failure, on any syntax diagnostic and on any YAML diagnostic.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as Ts from "typescript"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

const okLines: string[] = []
const failLines: string[] = []

function ok(rule: number, message: string) {
	okLines.push("ok: [" + rule + "] " + message)
}

function fail(rule: number, where: string, message: string) {
	failLines.push("FAIL: [" + rule + "] " + where + " \u2013 " + message)
}

// The compiler API, the YAML parser and the semver package are the three
// dependencies of this gate. All are devDependencies (installed by `npm ci`),
// so a checkout without node_modules is told to install instead of being handed
// a module-resolution stack trace.
let ts: typeof import("typescript")
try {
	ts = await import("typescript")
} catch {
	console.log("FAIL: [2-8] scripts/check_sources.ts: the typescript package is not installed (run `npm ci`; this gate parses the sources with the compiler API)")
	console.log("check-sources: 0 ok, 1 failed")
	process.exit(1)
}

let yaml: typeof import("yaml")
let yamlInstalled = true
try {
	yaml = await import("yaml")
} catch {
	yamlInstalled = false
	yaml = {} as typeof import("yaml")
}

// Rule 2 asks the same resolver a marketplace asks, instead of matching the
// text against a hand-written range shape: the shape regex this replaced
// accepted `^0.*`, which semver reads as "the whole 0.x line", and refused
// spellings semver handles (`1.0.0 - 2.0.0`, `v1.2.3`).
let semver: typeof import("semver")
let semverInstalled = true
try {
	semver = await import("semver")
} catch {
	semverInstalled = false
	semver = {} as typeof import("semver")
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const NAME: string = pkg.name
const VERSION: string = pkg.version
const KITS: string[] = ((pkg.dsh || {}).client || {}).external || []

/**
 * Module ids the Host puts in every client bundle's module table regardless
 * of what a plugin declares, so a client half may require them bare. They are
 * the `provides` map of the immediately row `@deepseek-ai/dsh-client-ui-react`
 * (read from its registration, dsh 0.3.0-rc.2); the list is a fact about the
 * Host, so it is restated here rather than discovered, and a new id is a one
 * line change with the source named beside it.
 */
const HOST_BASELINE_MODULES: string[] = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"react-dom/client",
	"@tanstack/react-virtual",
]
const BUNDLE_PATCH: string = (((pkg.dsh || {}).bundle || {}).patch) || ""

const HOST = "src/host/index.ts"
const CLIENT = "src/client/client.ts"

function relative(path: string): string {
	return path.startsWith(root + "/") ? path.slice(root.length + 1) : path
}

function lineOf(sf: Ts.SourceFile, node: Ts.Node): number {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function at(sf: Ts.SourceFile, node: Ts.Node): string {
	return relative(sf.fileName) + ":" + lineOf(sf, node)
}

function snippet(sf: Ts.SourceFile, node: Ts.Node): string {
	const text = node.getText(sf).replace(/\s+/g, " ")
	return text.length > 72 ? text.slice(0, 69) + "..." : text
}

/** Parse one source file; a syntax diagnostic is fatal for the rule. */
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

// --- declarations, scopes and constants -----------------------------------

/** Every name a binding pattern introduces. */
function boundNames(name: Ts.BindingName): string[] {
	if (ts.isIdentifier(name)) return [name.text]
	const names: string[] = []
	for (const element of name.elements) {
		if (ts.isBindingElement(element)) names.push(...boundNames(element.name))
	}
	return names
}

/**
 * Any syntax position that binds a name: a variable declaration, a parameter,
 * a hoisted function or class declaration, or the name of a function
 * expression (bound inside its own body).
 */
type Binding =
	| Ts.VariableDeclaration
	| Ts.ParameterDeclaration
	| Ts.FunctionDeclaration
	| Ts.ClassDeclaration
	| Ts.ClassExpression
	| Ts.FunctionExpression

/** The binding of `name` this scope declares itself, or null. */
function declarationIn(scope: Ts.Node, name: string): Binding | null {
	// Every syntax position that owns a statement list: the module, a block, a
	// module block, and the clauses of a switch (a function declared under a
	// `case` binds in that clause for the whole switch).
	if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)
		|| ts.isCaseClause(scope) || ts.isDefaultClause(scope)) {
		for (const statement of scope.statements) {
			// A nested `function name() {}` or `class name {}` shadows the
		// binding just like a parameter does.
			if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
				&& statement.name !== undefined && statement.name.text === name) return statement
			if (!ts.isVariableStatement(statement)) continue
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration
			}
		}
	}
	if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name !== undefined && scope.name.text === name) return scope
	if (ts.isFunctionLike(scope)) {
		for (const parameter of scope.parameters) {
			if (boundNames(parameter.name).includes(name)) return parameter
		}
	}
	if (ts.isCatchClause(scope) && scope.variableDeclaration !== undefined) {
		if (boundNames(scope.variableDeclaration.name).includes(name)) return scope.variableDeclaration
	}
	return null
}

/**
 * The binding an identifier actually reads: the nearest enclosing scope that
 * declares the name, walking outwards. This is what keeps a parameter called
 * `name` -- or a nested `function name() {}` -- from standing in for the
 * module's exported `name`, without needing a type checker.
 */
function declarationOf(node: Ts.Identifier): Binding | null {
	let scope: Ts.Node | undefined = node.parent
	while (scope !== undefined) {
		const found = declarationIn(scope, node.text)
		if (found !== null) return found
		scope = scope.parent
	}
	return null
}

/** Every const/let/var in the file that binds `name`, at any depth. */
function declarationsNamed(sf: Ts.SourceFile, name: string): Ts.VariableDeclaration[] {
	const found: Ts.VariableDeclaration[] = []
	visit(sf, (node) => {
		if (ts.isVariableDeclaration(node) && boundNames(node.name).includes(name)) found.push(node)
	})
	return found
}

/** The variable statement a declaration belongs to, if any. */
function statementOf(declaration: Ts.VariableDeclaration): Ts.Node | null {
	const list = declaration.parent
	if (list === undefined || !ts.isVariableDeclarationList(list)) return null
	const statement = list.parent
	return statement === undefined ? null : statement
}

/** Is this declaration a direct statement of the module body? */
function isModuleLevel(declaration: Ts.VariableDeclaration, sf: Ts.SourceFile): boolean {
	const statement = statementOf(declaration)
	return statement !== null && statement.parent === sf
}

/** Is this declaration a direct statement of `block`? */
function isDirectStatementOf(declaration: Ts.VariableDeclaration, block: Ts.Block | null): boolean {
	if (block === null) return false
	const statement = statementOf(declaration)
	return statement !== null && statement.parent === block
}

/**
 * How many identifier hops the gate follows: `const a = b` costs one, so
 * `MAX_RESOLVE_DEPTH = 3` resolves `c -> b -> a -> "literal"`. A chain longer
 * than this is refused, which keeps the budget bounded and the gate cheap.
 */
const MAX_RESOLVE_DEPTH = 3

/**
 * The string this expression denotes: a literal, or an identifier bound by a
 * const/let/var holding one. At most three identifier hops, so the gate cannot
 * be walked around by a chain of aliases.
 */
function resolve(node: Ts.Expression | undefined, depth = 0): string | null {
	if (node === undefined) return null
	if (ts.isStringLiteral(node)) return node.text
	if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text
	if (!ts.isIdentifier(node)) return null
	if (depth > MAX_RESOLVE_DEPTH) return null
	const declaration = declarationOf(node)
	if (declaration === null || !ts.isVariableDeclaration(declaration)) return null
	return resolve(declaration.initializer, depth + 1)
}

/** Is this identifier a read of a binding (rather than a property name or a
 * declaration of its own)? */
function isRead(identifier: Ts.Identifier): boolean {
	const parent = identifier.parent
	if (parent === undefined) return true
	if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return false
	if (ts.isPropertyAssignment(parent) && parent.name === identifier) return false
	if (ts.isVariableDeclaration(parent) && parent.name === identifier) return false
	if (ts.isParameter(parent) && parent.name === identifier) return false
	return true
}

/**
 * Does every read of `name` inside this expression still reach `declaration`?
 * A nested binding of the same name at the use site answers no, which is how a
 * shadowing parameter is caught.
 */
function readsOnly(expression: Ts.Node, name: string, declaration: Ts.VariableDeclaration | null): boolean {
	if (declaration === null) return true
	let clean = true
	visit(expression, (child) => {
		if (!ts.isIdentifier(child) || child.text !== name || !isRead(child)) return
		if (declarationOf(child) !== declaration) clean = false
	})
	return clean
}
// --- property and element access ------------------------------------------

/** The accessed key of a property/element access, or null. */
function accessKey(node: Ts.Expression): string | null {
	if (ts.isPropertyAccessExpression(node)) return node.name.text
	if (ts.isElementAccessExpression(node)) {
		const argument = node.argumentExpression
		if (argument !== undefined && ts.isStringLiteral(argument)) return argument.text
	}
	return null
}

/** The receiver of a property/element access, or null. */
function accessBase(node: Ts.Expression): Ts.Expression | null {
	if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return node.expression
	return null
}

/** Is this expression exactly `<anything>.ns` / `<anything>["ns"]`? */
function isNsAccess(node: Ts.Expression): boolean {
	return accessKey(node) === "ns" && accessBase(node) !== null
}

/** Does this expression touch a key named `ns` anywhere below it? */
function mentionsNs(node: Ts.Expression): boolean {
	let found = false
	visit(node, (child) => {
		if ((ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) && accessKey(child) === "ns") found = true
	})
	return found
}

const COMPARISONS = [
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
]

function operatorOf(node: Ts.BinaryExpression): Ts.SyntaxKind {
	return node.operatorToken.kind
}

function stripParens(node: Ts.Expression): Ts.Expression {
	let current = node
	while (ts.isParenthesizedExpression(current)) current = current.expression
	return current
}

/**
 * Is this the route prefix `/plugins/<id>`? Null when it is, otherwise the
 * reason it is not. `resolvesToId` says which expressions denote the id,
 * because the host half names it `name` and the client half `PLUGIN_ID`.
 */
function routePrefixProblem(
	sf: Ts.SourceFile,
	node: Ts.Expression | undefined,
	resolvesToId: (candidate: Ts.Expression) => boolean,
): string | null {
	if (node === undefined) return "it has no initializer"
	if (ts.isTemplateExpression(node)) {
		if (node.head.text !== "/plugins/") return "the template head is " + JSON.stringify(node.head.text) + ", expected \"/plugins/\""
		if (node.templateSpans.length !== 1) return "the template has " + node.templateSpans.length + " interpolation(s), expected exactly one"
		const span = node.templateSpans[0]
		if (span.literal.text !== "") return "the template has trailing text " + JSON.stringify(span.literal.text) + " after the id"
		if (!resolvesToId(span.expression)) return "the interpolation is `" + snippet(sf, span.expression) + "`, which does not resolve to the id"
		return null
	}
	if (ts.isBinaryExpression(node) && operatorOf(node) === ts.SyntaxKind.PlusToken) {
		if (resolve(node.left) !== "/plugins/") return "the left operand is `" + snippet(sf, node.left) + "`, not \"/plugins/\""
		if (!resolvesToId(node.right)) return "the right operand is `" + snippet(sf, node.right) + "`, which does not resolve to the id"
		return null
	}
	return "it is neither the template `/plugins/` + the id nor the concatenation \"/plugins/\" + the id"
}

// --- rule 2: the host compatibility range --------------------------------

/**
 * The floor of the host ladder: the oldest release a host could be.
 */
const HOST_FLOOR = "0.0.0"

/**
 * The ceiling of the host ladder, and the whole of the judgement call in rule
 * 2. No dsh host reaches major 100 while this package lives, so a range whose
 * only ceiling sits above this one does not bound the hosts this plugin can
 * meet: `>=0.0.0 <500` and `0 - 999999` are both `*` written the long way.
 * That is why the ladder stops here. The price of picking a number is a band:
 * a range whose ceiling is exactly this major (>=0.0.0 <100.0.0) refuses the
 * one ladder release it names and is accepted, and so is an honest range with
 * a floor at any of these releases. Being wrong at the 100th major is cheaper
 * than being wrong at the second, which is what a lower ceiling would buy.
 */
const HOST_CEILING = "100.0.0"

/**
 * Releases a host could plausibly be, independent of the range: the two ends
 * and the lines this family has shipped on.
 */
const HOST_LADDER = [HOST_FLOOR, "0.0.1", "0.1.0", "0.2.0", "1.0.0", "1.1.0", "1.2.3", "2.0.0", "10.0.0", HOST_CEILING]

/** Is this a release one of these plugins' hosts could plausibly run? */
function isPlausibleHost(candidate: string): boolean {
	return semver.valid(candidate) !== null
		&& semver.prerelease(candidate) === null
		&& semver.gte(candidate, HOST_FLOOR)
		&& semver.lte(candidate, HOST_CEILING)
}

/**
 * The versions rule 2 asks the resolver about: the ladder, plus the release at
 * and just past every boundary the range itself names, so each boundary is
 * judged where it bites (`<2` is judged at 2.0.0, the first release it
 * refuses). Hosts never run prereleases through this gate: an engines range
 * exists to admit releases.
 */
function plausibleHostVersions(range: string): string[] {
	const versions = new Set<string>(HOST_LADDER)
	for (const set of new semver.Range(range).set) {
		for (const comparator of set) {
			const version = comparator.semver
			// The `*` comparator carries no version; its neighbours already bound this set.
			if (version === null || typeof version !== "object") continue
			versions.add(version.major + "." + version.minor + "." + version.patch)
			versions.add(version.major + "." + version.minor + "." + (version.patch + 1))
		}
	}
	return [...versions].filter(isPlausibleHost)
}

/**
 * Is this range one no host version falls outside of? `semver.subset("*", x)`
 * answers yes for exactly the spellings semver normalizes towards `*`, and the
 * two normal forms are checked before this. These are the spellings it does
 * not normalize, and they mean the same thing: a partition that covers every
 * version (`>=0.0.0 <1 || >=1.0.0`) and a ceiling no host reaches
 * (`0 - 999999`). Both are wildcards no single comparator exposes, so the
 * question is asked from the other side: hand the resolver every version a
 * host could be and see whether it refuses one. A range that refuses none
 * constrains nothing, however it is spelled.
 */
function refusesNoHostVersion(range: string): boolean {
	const versions = plausibleHostVersions(range)
	return versions.length > 0 && versions.every((version) => semver.satisfies(version, range))
}

function ruleEngines(): void {
	const engines = ((pkg.engines || {}) as Record<string, unknown>).dsh
	if (typeof engines !== "string" || engines.trim() === "") {
		fail(2, "package.json", "engines.dsh is missing (marketplaces cannot judge host compatibility without it)")
		return
	}
	if (!semverInstalled) {
		fail(2, "scripts/check_sources.ts", "the semver package is not installed (run `npm ci`; rule 2 asks a resolver instead of matching a range shape)")
		return
	}
	const range = semver.validRange(engines)
	if (range === null) {
		fail(2, "package.json", "engines.dsh = " + JSON.stringify(engines) + " is not a semver range (the marketplace rejects an invalid range, and the host treats the requirement as unmet)")
		return
	}
	// semver normalizes every x-range and both 0.x wildcards to one of these
	// two forms; a real floor (>=0.2.0-rc.2, <2, 1.x) stays.
	if (range === "*" || range === "<1.0.0-0") {
		fail(2, "package.json", "engines.dsh = " + JSON.stringify(engines) + " resolves to " + JSON.stringify(range) + ", which every host version satisfies (a range that excludes nothing declares no compatibility at all)")
		return
	}
	// A range that admits nothing cannot install on any host either: the mirror
	// image of the wildcard, rejected for the same reason.
	if (semver.minVersion(engines) === null) {
		fail(2, "package.json", "engines.dsh = " + JSON.stringify(engines) + " admits no version at all, so the plugin can never install")
		return
	}
	// The two normal forms above are the spellings semver collapses; these are
	// the ones it leaves alone, and they mean the same thing.
	if (refusesNoHostVersion(range)) {
		fail(2, "package.json", "engines.dsh = " + JSON.stringify(engines) + " resolves to " + JSON.stringify(range) + " and refuses no host version from " + HOST_FLOOR + " to " + HOST_CEILING + " (a range that excludes nothing declares no compatibility at all, however it is spelled)")
		return
	}
	ok(2, "engines.dsh = " + engines + " (" + range + ")")
}

// --- rule 4: the bundle patch ---------------------------------------------

function scalarText(node: unknown): string | null {
	if (yaml.isScalar(node) && typeof node.value === "string") return node.value
	return null
}

function pairValue(map: { items: unknown[] }, key: string): unknown {
	for (const pair of map.items as Array<{ key: unknown; value: unknown }>) {
		if (scalarText(pair.key) === key) return pair.value
	}
	return undefined
}

function pairKeys(map: { items: unknown[] }): string[] {
	return (map.items as Array<{ key: unknown }>).map((pair) => scalarText(pair.key) ?? "<not a string key>")
}

function rulePatch(): void {
	if (!yamlInstalled) {
		fail(4, "scripts/check_sources.ts", "the yaml package is not installed (run `npm ci`; rule 4 parses the bundle patch instead of counting its lines)")
		return
	}
	if (BUNDLE_PATCH === "") {
		fail(4, "package.json", "dsh.bundle.patch is missing, so the insertion cannot be judged")
		return
	}
	const rel = BUNDLE_PATCH.replace(/^\.\//, "")
	let source: string
	try {
		source = readFileSync(join(root, rel), "utf8")
	} catch {
		fail(4, rel, "the bundle patch does not exist, so the insertion cannot be judged")
		return
	}
	const document = yaml.parseDocument(source)
	if (document.errors.length > 0) {
		for (const problem of document.errors) {
			const line = problem.linePos === undefined ? "" : ":" + problem.linePos[0].line
			fail(4, rel + line, "the patch does not parse: " + String(problem.message).split("\n")[0])
		}
		return
	}
	const top = document.contents
	if (top === null) {
		fail(4, rel, "the patch is empty")
		return
	}
	if (!yaml.isSeq(top)) {
		fail(4, rel, "the patch is not a YAML list of layer entries")
		return
	}
	if (top.items.length !== 1) {
		fail(4, rel, "the patch list holds " + top.items.length + " entr(ies), expected exactly one")
		return
	}
	const entry = top.items[0]
	if (!yaml.isMap(entry)) {
		fail(4, rel, "the patch entry is not a mapping (an entry carries an `insert` key)")
		return
	}
	const keys = pairKeys(entry)
	if (keys.length !== 1 || keys[0] !== "insert") {
		fail(4, rel, "the entry's keys are {" + keys.join(", ") + "}, expected exactly {insert}")
		return
	}
	const insert = pairValue(entry, "insert")
	if (!yaml.isSeq(insert)) {
		fail(4, rel, "`insert` does not hold a list of entries")
		return
	}
	if (insert.items.length !== 1) {
		fail(4, rel, "`insert` holds " + insert.items.length + " entr(ies), expected exactly one (one entry carries both id and name) ")
		return
	}
	const inserted = insert.items[0]
	if (!yaml.isMap(inserted)) {
		fail(4, rel, "the inserted entry is not a mapping")
		return
	}
	const id = scalarText(pairValue(inserted, "id"))
	if (id === null) {
		fail(4, rel, "the inserted entry has no string `id`")
		return
	}
	const label = scalarText(pairValue(inserted, "name"))
	if (label === null) {
		fail(4, rel, "the inserted entry has no string `name`")
		return
	}
	if (id !== label) {
		fail(4, rel, "the inserted entry is id " + JSON.stringify(id) + " but name " + JSON.stringify(label) + " (the two must agree)")
		return
	}
	if (id !== NAME) {
		fail(4, rel, "the inserted entry names " + JSON.stringify(id) + ", package.json says " + JSON.stringify(NAME))
		return
	}
	ok(4, rel + " inserts exactly one entry for " + NAME)
}

// --- rule 5: the host half ------------------------------------------------

function ruleHost(sf: Ts.SourceFile): void {
	let broken = 0

	const declarations = declarationsNamed(sf, "name")
	let nameDeclaration: Ts.VariableDeclaration | null = null
	if (declarations.length !== 1) {
		fail(5, HOST, declarations.length + " `name` declaration(s) in the file, expected exactly one (a second one, at any depth, could be what a comparison reads)")
		broken += 1
	} else {
		const declaration = declarations[0]
		nameDeclaration = declaration
		const statement = statementOf(declaration)
		if (!isModuleLevel(declaration, sf) || statement === null || !ts.isVariableStatement(statement)) {
			fail(5, at(sf, declaration), "`name` is not declared at the module top level (a nested `name` is not the plugin's name)")
			broken += 1
		} else if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
			fail(5, at(sf, declaration), "`name` is not exported (the Host reads the plugin's name off the module)")
			broken += 1
		} else {
			const value = resolve(declaration.initializer)
			if (value === null) {
				fail(5, at(sf, declaration), "`name` is not a string the gate can resolve (a literal, or a constant holding one, at most three hops)")
				broken += 1
			} else if (value !== NAME) {
				fail(5, at(sf, declaration), "`name` is " + JSON.stringify(value) + ", package.json says " + JSON.stringify(NAME))
				broken += 1
			}
		}
	}
	const readsName = (candidate: Ts.Expression): boolean => resolve(candidate) === NAME

	const prefixes = declarationsNamed(sf, "ROUTE_PREFIX")
	if (prefixes.length !== 1) {
		fail(5, HOST, prefixes.length + " ROUTE_PREFIX declaration(s), expected exactly one")
		broken += 1
	} else if (!isModuleLevel(prefixes[0], sf)) {
		fail(5, at(sf, prefixes[0]), "ROUTE_PREFIX is not declared at the module top level (this repository's convention: the route prefix is a module-level constant)")
		broken += 1
	} else {
		const problem = routePrefixProblem(sf, prefixes[0].initializer, (candidate) => {
			return readsName(candidate) && readsOnly(candidate, "name", nameDeclaration)
		})
		if (problem !== null) {
			fail(5, at(sf, prefixes[0]), "ROUTE_PREFIX is not `/plugins/` + this plugin's name: " + problem)
			broken += 1
		}
	}

	visit(sf, (node) => {
		if (!ts.isBinaryExpression(node)) return
		if (!COMPARISONS.includes(operatorOf(node))) return
		const leftNs = mentionsNs(node.left)
		const rightNs = mentionsNs(node.right)
		if (!leftNs && !rightNs) return
		// The one accepted shape, in either operand order: the subject side is
		// exactly `<candidate>.ns`, and the other side is the module's own `name`.
		const subject = leftNs ? node.left : node.right
		const other = leftNs ? node.right : node.left
		const exact = operatorOf(node) === ts.SyntaxKind.EqualsEqualsEqualsToken
			&& leftNs !== rightNs
			&& isNsAccess(subject)
			&& readsName(other)
			&& readsOnly(other, "name", nameDeclaration)
		if (exact) return
		if (leftNs !== rightNs && isNsAccess(subject) && readsName(other)
			&& operatorOf(node) === ts.SyntaxKind.EqualsEqualsEqualsToken) {
			fail(5, at(sf, node), "the `name` in `" + snippet(sf, node) + "` is shadowed at the use site by a nested declaration of the same name, so it is not the exported one")
			broken += 1
			return
		}
		fail(5, at(sf, node), "a `.ns` comparison is `" + snippet(sf, node) + "`, not exactly `<candidate>.ns === <name>`")
		broken += 1
	})

	if (broken === 0) ok(5, "host half derives its identity from package.json (" + NAME + ") and compares .ns only against it")
}
// --- rule 6: the client half ----------------------------------------------

/**
 * Does the object side of a `.load` call reach the loader? The receiver may be
 * `window.__ModuleLoader__`, `globalThis.__ModuleLoader__` or a local alias, so
 * the last link of the chain is what is judged, not the first: what a host
 * counts is the call on the loader object, and a second one anywhere in the
 * file is a second registration.
 */
function mentionsLoader(receiver: Ts.Expression): boolean {
	let found = false
	// Not `isRead`: the loader is named in *property position*, which is exactly
	// the link this looks for. Both spellings count, `window.__ModuleLoader__`
	// (an identifier) and `window["__ModuleLoader__"]` (a string key).
	visit(receiver, (node) => {
		if (ts.isIdentifier(node) && node.text === "__ModuleLoader__") found = true
		if ((ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node))
			&& accessKey(node) === "__ModuleLoader__") found = true
	})
	return found
}

/** Is this expression a `.load(...)` call on the loader, however it is spelled? */
function isLoaderCall(node: Ts.Node): node is Ts.CallExpression {
	if (!ts.isCallExpression(node)) return false
	if (accessKey(node.expression) !== "load") return false
	const owner = accessBase(node.expression)
	return owner !== null && mentionsLoader(owner)
}

/** Every `<loader>.load(...)` call in the file, at any depth. */
function loaderCallsAnywhere(sf: Ts.SourceFile): Ts.CallExpression[] {
	const found: Ts.CallExpression[] = []
	visit(sf, (node) => {
		if (isLoaderCall(node)) found.push(node)
	})
	return found
}

/** Is this call the whole expression of a module-level expression statement? */
function isTopLevelStatement(call: Ts.CallExpression, sf: Ts.SourceFile): boolean {
	const statement = call.parent
	if (statement === undefined || !ts.isExpressionStatement(statement)) return false
	if (statement.expression !== call) return false
	return statement.parent === sf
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

/** The object key of a property, or null for a spread/computed/accessor. */
function keyText(element: Ts.ObjectLiteralElementLike): string | null {
	if (ts.isShorthandPropertyAssignment(element)) return element.name.text
	if (ts.isPropertyAssignment(element)) {
		if (ts.isIdentifier(element.name) || ts.isStringLiteral(element.name)) return element.name.text
	}
	return null
}

function objectProperty(object: Ts.ObjectLiteralExpression, name: string): Ts.PropertyAssignment | null {
	// JavaScript keeps the last duplicate key, so the gate must judge the last
	// one too.
	for (let index = object.properties.length - 1; index >= 0; index -= 1) {
		const property = object.properties[index]
		if (ts.isPropertyAssignment(property) && keyText(property) === name) return property
	}
	return null
}

function objectKeys(object: Ts.ObjectLiteralExpression): string[] {
	return object.properties.map((property) => keyText(property) ?? "<spread, method or computed key>")
}

function factoryOf(entry: Ts.ObjectLiteralExpression): Ts.FunctionLikeDeclaration | null {
	const property = objectProperty(entry, "factory")
	if (property === null || property.initializer === undefined) return null
	return ts.isFunctionLike(property.initializer) ? property.initializer : null
}

/** Is this the `<base>.ns || <base>.name || <base>.id` operand chain? */
function entryChain(sf: Ts.SourceFile, node: Ts.Expression): boolean {
	const chain = stripParens(node)
	if (!ts.isBinaryExpression(chain) || operatorOf(chain) !== ts.SyntaxKind.BarBarToken) return false
	const tail = stripParens(chain.right)
	const rest = stripParens(chain.left)
	if (!ts.isBinaryExpression(rest) || operatorOf(rest) !== ts.SyntaxKind.BarBarToken) return false
	const parts = [rest.left, rest.right, tail].map(stripParens)
	const wanted = ["ns", "name", "id"]
	let base: string | null = null
	for (let index = 0; index < parts.length; index += 1) {
		const part = parts[index]
		if (accessKey(part) !== wanted[index]) return false
		const receiver = accessBase(part)
		if (receiver === null) return false
		const text = receiver.getText(sf)
		if (base === null) base = text
		else if (base !== text) return false
	}
	return base !== null
}

/** The factory's own `return` statements (not a nested function's). */
function ownReturns(factory: Ts.FunctionLikeDeclaration): Ts.ReturnStatement[] {
	const found: Ts.ReturnStatement[] = []
	visit(factory, (node) => {
		if (!ts.isReturnStatement(node)) return
		if (owningFunction(node) !== factory) return
		found.push(node)
	})
	return found
}

// --- rule 6/8: nothing reassigns the constants ----------------------------

/**
 * The target of an assignment, looking through what an assignment target can be
 * wrapped in: parentheses, `(x as any)`, `x!`. Null for a destructuring
 * pattern or an element access, so `[PLUGIN_ID] = ...` is not read as a plain
 * reassignment of the identifier (the declaration checks catch that separately).
 */
function assignedTarget(node: Ts.Expression): Ts.Expression {
	let current: Ts.Expression = node
	for (;;) {
		if (ts.isParenthesizedExpression(current)) { current = current.expression; continue }
		if (ts.isAsExpression(current)) { current = current.expression; continue }
		if (ts.isNonNullExpression(current)) { current = current.expression; continue }
		if (ts.isTypeAssertionExpression(current)) { current = current.expression; continue }
		// `(BUILD satisfies string) = "9.9.9"` is a legal assignment target.
		if (ts.isSatisfiesExpression(current)) { current = current.expression; continue }
		return current
	}
}

const ASSIGNMENT_KINDS: Ts.SyntaxKind[] = [
	ts.SyntaxKind.EqualsToken,
	ts.SyntaxKind.PlusEqualsToken,
	ts.SyntaxKind.MinusEqualsToken,
	ts.SyntaxKind.AsteriskEqualsToken,
	ts.SyntaxKind.AsteriskAsteriskEqualsToken,
	ts.SyntaxKind.SlashEqualsToken,
	ts.SyntaxKind.PercentEqualsToken,
	ts.SyntaxKind.LessThanLessThanEqualsToken,
	ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
	ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
	ts.SyntaxKind.AmpersandEqualsToken,
	ts.SyntaxKind.BarEqualsToken,
	ts.SyntaxKind.CaretEqualsToken,
	ts.SyntaxKind.BarBarEqualsToken,
	ts.SyntaxKind.AmpersandAmpersandEqualsToken,
	ts.SyntaxKind.QuestionQuestionEqualsToken,
]

/**
 * Every assignment to `name` anywhere inside `scope`, whatever the operator and
 * however deep: `x = ...`, `x += ...`, `x ||= ...`, `x++`, `--x`. The left value
 * has to be exactly that identifier, so a property of the same name is not this.
 * The declaration that initializes the constant is a VariableDeclaration, not an
 * assignment, so it never shows up here: what does is a second write.
 *
 * A write is judged by the declaration it resolves to, the same way a read is
 * (see `declarationOf`): `function label(PLUGIN_ID) { PLUGIN_ID = "x" }` writes
 * that parameter, not the factory's constant, and a nested `var BUILD` shadows
 * it just as well. Without `declaration` -- the file's declarations are
 * ambiguous, which the declaration checks already report -- every syntactic
 * match counts, so an unreadable file cannot come out looking clean.
 */
function assignmentsTo(scope: Ts.Node, name: string, declaration: Ts.VariableDeclaration | null): Ts.Node[] {
	const found: Ts.Node[] = []
	const seen = new Set<Ts.Node>()
	const record = (identifier: Ts.Identifier, node: Ts.Node) => {
		if (declaration !== null && declarationOf(identifier) !== declaration) return
		if (seen.has(node)) return
		seen.add(node)
		found.push(node)
	}
	// A write can hide behind a destructuring target: `[BUILD] = [...]`,
	// `({ BUILD } = obj)`, `({ x: BUILD = "1" } = obj)`, `[x, ...BUILD] = xs`.
	// Every binding position that can land on the identifier counts.
	const writePattern = (target: Ts.Node, node: Ts.Node) => {
		const plain = ts.isExpression(target) ? assignedTarget(target) : target
		if (ts.isIdentifier(plain)) {
			if (plain.text === name) record(plain, node)
			return
		}
		if (ts.isArrayLiteralExpression(plain)) {
			for (const element of plain.elements) writePattern(element, node)
			return
		}
		if (ts.isSpreadElement(plain)) {
			writePattern(plain.expression, node)
			return
		}
		if (ts.isObjectLiteralExpression(plain)) {
			for (const property of plain.properties) {
				if (ts.isShorthandPropertyAssignment(property)) {
					if (property.name.text === name) record(property.name, node)
				} else if (ts.isPropertyAssignment(property)) {
					writePattern(property.initializer, node)
				} else if (ts.isSpreadAssignment(property)) {
					writePattern(property.expression, node)
				}
			}
			return
		}
		if (ts.isBinaryExpression(plain) && operatorOf(plain) === ts.SyntaxKind.EqualsToken) {
			// `[BUILD = "1"] = xs` / `{ x: BUILD = "1" } = o`: the default value
			// writes BUILD exactly like the plain binding does.
			writePattern(plain.left, node)
		}
	}
	const write = (target: Ts.Expression, node: Ts.Node) => writePattern(target, node)
	visit(scope, (node) => {
		if (ts.isBinaryExpression(node) && ASSIGNMENT_KINDS.includes(operatorOf(node))) {
			write(node.left, node)
			return
		}
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
			&& (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
			write(node.operand, node)
			return
		}
		if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && ts.isExpression(node.initializer)) {
			write(node.initializer, node)
		}
	})
	return found
}

/**
 * Reject any reassignment of the factory's own constants below the factory. The
 * bundle the Host runs is a classic script of writable `var`s, so a later
 * `BUILD = "9.9.9"` is the build the page reports while package.json says
 * otherwise, and a later `PLUGIN_ID` write is an id the registration never
 * agreed to. The declaration checks cannot see either: they judge the initializer.
 *
 * Only a write that resolves to the factory's own declaration counts, so a
 * nested function's parameter of the same name is not one of these; a file whose
 * constants are ambiguous resolves to no declaration at all, and then every
 * write counts (the ambiguity is already failed by the declaration checks).
 */
/**
 * The declaration a constant of the factory body names: the one direct
 * statement of that body that binds `name`. Null when the factory body binds it
 * zero times or more than once, which the placement checks have already failed;
 * `assignmentsTo` then judges the writes syntactically, because a file whose
 * constants this gate cannot pin is not a file to call clean.
 */
function factoryConstant(sf: Ts.SourceFile, factory: Ts.FunctionLikeDeclaration, name: string): Ts.VariableDeclaration | null {
	const body = factory.body !== undefined && ts.isBlock(factory.body) ? factory.body : null
	if (body === null) return null
	const declared = declarationsNamed(sf, name).filter((declaration) => isDirectStatementOf(declaration, body))
	return declared.length === 1 ? declared[0] : null
}

function ruleNoReassignment(sf: Ts.SourceFile, factory: Ts.FunctionLikeDeclaration): number {
	let broken = 0
	for (const constant of ["PLUGIN_ID", "ROUTE_PREFIX", "BUILD"]) {
		// The write has to land on the factory's own constant, not on another
		// binding of that name; which one it is is the same declaration question
		// the reads ask (see `assignmentsTo`).
		const declaration = factoryConstant(sf, factory, constant)
		for (const node of assignmentsTo(factory, constant, declaration)) {
			fail(6, at(sf, node), constant + " is reassigned by `" + snippet(sf, node) + "` (a constant the registration was judged on cannot be rewritten later)")
			broken += 1
		}
	}
	return broken
}

/**
 * The factory the client half registers, under the same strict reading rule 6
 * uses: exactly one `<loader>.load(...)` call in the file, as a module-level
 * expression statement, taking an object literal whose `factory` is a function.
 * Null when any of that does not hold -- and then rule 7 says so rather than
 * guessing which body the try was supposed to guard.
 */
function clientFactoryOf(sf: Ts.SourceFile): Ts.FunctionLikeDeclaration | null {
	const calls = loaderCallsAnywhere(sf)
	if (calls.length !== 1 || !isTopLevelStatement(calls[0], sf)) return null
	const entry = calls[0].arguments[0]
	if (entry === undefined || !ts.isObjectLiteralExpression(entry)) return null
	return factoryOf(entry)
}

function ruleClient(sf: Ts.SourceFile): void {
	let broken = 0

	// One registration in the whole file, and it is the module-level statement.
	// Counting only the top-level ones let a second call hide in an `if`, in a
	// variable initializer or inside the factory, and a host that receives two
	// registrations for one id throws rather than picking one.
	const calls = loaderCallsAnywhere(sf)
	let factory: Ts.FunctionLikeDeclaration | null = null
	if (calls.length !== 1) {
		const where = calls.map((call) => at(sf, call)).join(", ")
		fail(6, CLIENT, calls.length + " `__ModuleLoader__.load(...)` call(s) in the file, expected exactly one (a second registration makes the Host throw" + (where === "" ? ")" : "; at " + where + ")"))
		broken += 1
	} else if (!isTopLevelStatement(calls[0], sf)) {
		fail(6, at(sf, calls[0]), "the loader call is not a module-level expression statement (a registration inside a block runs only when that block does)")
		broken += 1
	} else {
		const call = calls[0]
		const entry = call.arguments[0]
		if (entry === undefined || !ts.isObjectLiteralExpression(entry)) {
			fail(6, at(sf, call), "the loader call does not take an object literal, so its id and factory cannot be read")
			broken += 1
		} else {
			const keys = objectKeys(entry)
			const unexpected = keys.filter((key) => key !== "id" && key !== "factory")
			if (unexpected.length > 0) {
				fail(6, at(sf, entry), "the loader entry carries {" + keys.join(", ") + "}, expected only {id, factory}")
				broken += 1
			}
			const id = objectProperty(entry, "id")
			if (id === null || id.initializer === undefined) {
				fail(6, at(sf, entry), "the loader entry has no `id`")
				broken += 1
			} else {
				const value = resolve(id.initializer)
				if (value === null) {
					fail(6, at(sf, id.initializer), "the loader id is `" + snippet(sf, id.initializer) + "`, which the gate cannot resolve to a string")
					broken += 1
				} else if (value !== NAME) {
					fail(6, at(sf, id.initializer), "the loader id is " + JSON.stringify(value) + ", package.json says " + JSON.stringify(NAME))
					broken += 1
				}
			}
			if (objectProperty(entry, "factory") === null) {
				fail(6, at(sf, entry), "the loader entry has no `factory` (nothing would build the plugin)")
				broken += 1
			} else {
				factory = factoryOf(entry)
				if (factory === null) {
					fail(6, at(sf, entry), "the loader entry's `factory` is not a function")
					broken += 1
				}
			}
		}
	}

	const body = factory !== null && factory.body !== undefined && ts.isBlock(factory.body) ? factory.body : null
	// With no single usable factory there is no body to anchor the constants to,
	// so the placement checks below are about the loader call, already failed.
	const anchored = factory !== null
	const ids = declarationsNamed(sf, "PLUGIN_ID")
	const pluginIdDeclaration: Ts.VariableDeclaration | null = ids.length === 1 ? ids[0] : null
	const resolvesToPluginId = (candidate: Ts.Expression): boolean => {
		return resolve(candidate) === NAME && readsOnly(candidate, "PLUGIN_ID", pluginIdDeclaration)
	}

	if (ids.length !== 1) {
		fail(6, CLIENT, ids.length + " PLUGIN_ID declaration(s), expected exactly one")
		broken += 1
	} else if (anchored && !isDirectStatementOf(ids[0], body)) {
		fail(6, at(sf, ids[0]), "PLUGIN_ID is not a direct statement of the factory body (a constant declared deeper is not the id the entry was registered under)")
		broken += 1
	} else {
		const value = resolve(ids[0].initializer)
		if (value === null) {
			fail(6, at(sf, ids[0]), "PLUGIN_ID is not a string the gate can resolve")
			broken += 1
		} else if (value !== NAME) {
			fail(6, at(sf, ids[0]), "PLUGIN_ID is " + JSON.stringify(value) + ", package.json says " + JSON.stringify(NAME))
			broken += 1
		}
	}

	const prefixes = declarationsNamed(sf, "ROUTE_PREFIX")
	if (prefixes.length !== 1) {
		fail(6, CLIENT, prefixes.length + " ROUTE_PREFIX declaration(s), expected exactly one")
		broken += 1
	} else if (anchored && !isDirectStatementOf(prefixes[0], body)) {
		fail(6, at(sf, prefixes[0]), "ROUTE_PREFIX is not a direct statement of the factory body")
		broken += 1
	} else {
		const problem = routePrefixProblem(sf, prefixes[0].initializer, resolvesToPluginId)
		if (problem !== null) {
			fail(6, at(sf, prefixes[0]), "ROUTE_PREFIX is not `/plugins/` + PLUGIN_ID: " + problem)
			broken += 1
		}
	}

	const builds = declarationsNamed(sf, "BUILD")
	if (builds.length !== 1) {
		fail(6, CLIENT, builds.length + " BUILD declaration(s), expected exactly one (a running page could not say which build it is)")
		broken += 1
	} else if (anchored && !isDirectStatementOf(builds[0], body)) {
		fail(6, at(sf, builds[0]), "BUILD is not a direct statement of the factory body (a constant declared deeper is not the build the page runs)")
		broken += 1
	}

	if (factory !== null) {
		broken += ruleNoReassignment(sf, factory)
	}

	if (factory !== null) {
		const returns = ownReturns(factory)
		if (returns.length !== 1) {
			fail(6, CLIENT, "the factory has " + returns.length + " `return` statement(s) of its own, expected exactly one handing back the plugin face")
			broken += 1
		} else {
			const expression = returns[0].expression
			if (expression === undefined || !ts.isObjectLiteralExpression(expression)) {
				fail(6, at(sf, returns[0]), "the factory does not return an object literal, so the plugin has no face")
				broken += 1
			} else {
				const face = objectProperty(expression, "name")
				if (face === null || face.initializer === undefined) {
					fail(6, at(sf, expression), "the returned face has no `name` (the Host could not name the plugin)")
					broken += 1
				} else if (!resolvesToPluginId(face.initializer)) {
					fail(6, at(sf, face.initializer), "the face's `name` is `" + snippet(sf, face.initializer) + "`, which does not resolve to PLUGIN_ID")
					broken += 1
				}
			}
		}
	}

	visit(sf, (node) => {
		if (!ts.isBinaryExpression(node)) return
		if (!COMPARISONS.includes(operatorOf(node))) return
		const leftNs = mentionsNs(node.left)
		const rightNs = mentionsNs(node.right)
		if (!leftNs && !rightNs) return
		// The one accepted shape, in either operand order.
		const exact = operatorOf(node) === ts.SyntaxKind.ExclamationEqualsEqualsToken && (
			(entryChain(sf, node.left) && resolvesToPluginId(node.right))
			|| (entryChain(sf, node.right) && resolvesToPluginId(node.left))
		)
		if (exact) return
		if (operatorOf(node) === ts.SyntaxKind.ExclamationEqualsEqualsToken && (leftNs !== rightNs)
			&& (entryChain(sf, node.left) || entryChain(sf, node.right))) {
			fail(6, at(sf, node), "the `PLUGIN_ID` in `" + snippet(sf, node) + "` is shadowed at the use site by a nested declaration of the same name, so it is not the factory's own id")
			broken += 1
			return
		}
		fail(6, at(sf, node), "a `.ns` comparison is `" + snippet(sf, node) + "`, not exactly `(entry.ns || entry.name || entry.id) !== PLUGIN_ID`")
		broken += 1
	})

	if (broken === 0) ok(6, "client half names " + NAME + " everywhere the host half does and matches entries by the one shape")
}

// --- rule 7: the Host kit behind a try ------------------------------------

/**
 * The try statement whose tryBlock holds `node`, if any. A try's catch and
 * finally blocks are not guarded by it: they run after the failure the guard
 * exists to survive, so a require there would still take the page down.
 *
 * A closure declared inside the try is not guarded by it either, and for the
 * same reason: its body runs when somebody calls it, which is after the try
 * block has returned. That is not something walking up from the require can
 * see -- the closure is lexically inside the tryBlock -- so the caller asks
 * `deferredPastTry` as well.
 */
function guardingTry(node: Ts.Node): Ts.TryStatement | null {
	let child: Ts.Node = node
	let current = node.parent
	while (current !== undefined) {
		// A try without a catch swallows nothing: `try { ... } finally {}` is
		// not a guard, whatever sits in its block.
		if (ts.isTryStatement(current) && current.tryBlock === child && current.catchClause !== undefined) {
			return current
		}
		child = current
		current = current.parent
	}
	return null
}

/**
 * Why the require is deferred past the try (the caller has already checked
 * that a try encloses it): the nearest deferring ancestor between the call and
 * the factory -- a function, an arrow, a method, a getter, or a class body (a
 * field initializer runs at `new`, after the try has returned). Null when the
 * path from the call to the factory has none, and a require that is not
 * inside the factory at all (a try at the module top level, say) is deferred
 * too: the factory never runs it, so it never throws into the guard smoke
 * exercises either.
 */
function deferredPastTry(node: Ts.Node, factory: Ts.FunctionLikeDeclaration): string | null {
	if (node === factory || node.pos < factory.pos || node.end > factory.end) {
		return "code outside the factory, so the loader runs it with no guard the factory could have provided"
	}
	let current: Ts.Node | undefined = node.parent
	while (current !== undefined && current !== factory) {
		if (ts.isClassLike(current)) {
			return "a class body inside the try, whose fields are evaluated at `new`, not where they are written"
		}
		if (ts.isFunctionLike(current)) {
			return "a function nested inside the try, so it runs when that function is called -- after the try has returned"
		}
		current = current.parent
	}
	return null
}

function ruleKit(sf: Ts.SourceFile, factory: Ts.FunctionLikeDeclaration | null): void {
	let broken = 0
	if (KITS.length === 0) {
		fail(7, "package.json", "dsh.client.external is empty, so no Host kit is declared and none can be required")
		return
	}
	const calls: Ts.CallExpression[] = []
	visit(sf, (node) => {
		if (ts.isCallExpression(node)) {
			// `(require)(kit)` and `(require as any)(kit)` are the same call.
			const callee = ts.isExpression(node.expression) ? assignedTarget(node.expression) : node.expression
			if (ts.isIdentifier(callee) && callee.text === "require") calls.push(node)
		}
	})
	const requested = new Map<string, Ts.CallExpression[]>()
	for (const kit of KITS) requested.set(kit, [])
	for (const call of calls) {
		if (call.arguments.length !== 1) {
			fail(7, at(sf, call), "`require` is called with " + call.arguments.length + " argument(s), so the gate cannot tell what it loads")
			broken += 1
			continue
		}
		const id = resolve(call.arguments[0])
		if (id === null) {
			fail(7, at(sf, call), "`require(" + snippet(sf, call.arguments[0]) + ")` does not resolve to a string constant, and this gate does not follow a dynamic require")
			broken += 1
			continue
		}
		const bucket = requested.get(id)
		if (bucket !== undefined) {
			bucket.push(call)
			continue
		}
		// The other direction: a module nobody declared. The Host's module table
		// holds the external list plus a fixed baseline, and an unguarded require
		// outside both fails when the bundle is materialized -- the whole client
		// half, not just the feature that asked. Guarded, it degrades instead.
		if (!HOST_BASELINE_MODULES.includes(id)) {
			let why: string | null = null
			if (factory === null) why = "in a file whose loader entry carries no factory this gate can read"
			else if (guardingTry(call) === null) why = "outside any try block"
			else {
				const deferred = deferredPastTry(call, factory)
				if (deferred !== null) why = "in " + deferred
			}
			if (why !== null) {
				fail(7, at(sf, call), "requires " + JSON.stringify(id) + ", which is neither declared in dsh.client.external nor a Host baseline module (" + HOST_BASELINE_MODULES.join(", ") + "), and it sits " + why + ": a module the Host did not ship would fail the whole client half")
				broken += 1
			}
		}
	}
	for (const [kit, kitCalls] of requested) {
		if (kitCalls.length === 0) {
			fail(7, CLIENT, "never requires " + kit + " (a kit declared in dsh.client.external must be required by the client half)")
			broken += 1
			continue
		}
		for (const call of kitCalls) {
			if (factory === null) {
				fail(7, at(sf, call), "the require of " + kit + " cannot be judged: the loader call carries no factory this gate can read, so there is no body the try is supposed to guard")
				broken += 1
				continue
			}
			if (guardingTry(call) === null) {
				fail(7, at(sf, call), "the require of " + kit + " is not inside a try block (a host without the kit would fail the page instead of degrading)")
				broken += 1
				continue
			}
			const deferred = deferredPastTry(call, factory)
			if (deferred !== null) {
				fail(7, at(sf, call), "the require of " + kit + " sits in " + deferred + " -- and the guard is not on its path")
				broken += 1
			}
		}
	}
	if (broken === 0) ok(7, KITS.join(", ") + " is declared and every require of it sits inside a try block of the factory")
}

// --- rule 8: the build constant -------------------------------------------

function ruleBuild(sf: Ts.SourceFile): void {
	const builds = declarationsNamed(sf, "BUILD")
	if (builds.length !== 1) {
		fail(8, CLIENT, builds.length + " BUILD declaration(s), expected exactly one (a running page could not say which build it is)")
		return
	}
	const value = resolve(builds[0].initializer)
	if (value === null) {
		fail(8, at(sf, builds[0]), "BUILD is not a string the gate can resolve (a literal, or a constant holding one, at most three hops)")
		return
	}
	if (value !== VERSION) {
		fail(8, at(sf, builds[0]), "BUILD " + JSON.stringify(value) + " != package version " + JSON.stringify(VERSION))
		return
	}
	// A later write changes what the page reports, so the version the
	// declaration promises is not the one the bundle carries.
	const rewrites = assignmentsTo(sf, "BUILD", builds[0])
	if (rewrites.length > 0) {
		for (const node of rewrites) {
			fail(8, at(sf, node), "BUILD is reassigned by `" + snippet(sf, node) + "` after its declaration")
		}
		return
	}
	ok(8, "client BUILD matches package version " + VERSION)
}

// --- run ------------------------------------------------------------------

ruleEngines()
rulePatch()
const host = parse(HOST, 5)
const clientSource = parse(CLIENT, 6)
if (host !== null) ruleHost(host)
if (clientSource !== null) {
	// The factory is what rules 6 and 7 are anchored to: rule 6 judges the
	// constants inside it, rule 7 asks whether a require runs while it runs.
	const clientFactory = clientFactoryOf(clientSource)
	ruleClient(clientSource)
	ruleKit(clientSource, clientFactory)
	ruleBuild(clientSource)
}

for (const line of okLines) console.log(line)
for (const line of failLines) console.log(line)
console.log("check-sources: " + okLines.length + " ok, " + failLines.length + " failed")
if (failLines.length) process.exit(1)