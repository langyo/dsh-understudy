#!/usr/bin/env python3
"""Manifest and identity guard for dsh-understudy (Python 3, stdlib only).

This is the family's check-manifest gate, ported to this repository's
"TypeScript sources + dist build artifacts" layout. Every expectation is
derived from package.json, so a rename is one edit there plus whatever this
file then reports; nothing here hardcodes the current name, because a pattern
that hardcodes it keeps passing after a half-done rename.

Rules (the numbering is the contract this file is reviewed against):

   1  dsh.bundle.patch exists, is a file, and is published by `files`
   2  engines.dsh is a non-empty string
   3  every `exports` subpath target exists and is inside `files`
   4  cordis.patch.yml inserts this exact plugin id and name
   5  the host half (src/host/index.ts) derives its identity from package.json
   6  the client half (src/client/client.ts) agrees on that identity
   7  the Host UI kit is declared in dsh.client.external, and the client
      requires it inside a try/catch (judged by brace pairing, not line numbers)
   8  the client BUILD constant equals the package version
   9  every README documents the documented install command
  10  no .mjs/.cjs/.js outside dist/ and node_modules/, and scripts/ is .py/.ts
      only (the workspace bans .sh/.ps1 outright)
  11  docs/i18n.yaml blob hashes match the tree (skip, not ok, when absent)

Run from the repository root: `python3 scripts/check_manifest.py`.
Exits 1 on any failure, and also when fewer than 10 rules could be checked:
a gate that checks nothing must never look green.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

#: Never walked as sources: VCS metadata, installed packages, build output.
WALK_SKIP = {".git", "node_modules", "dist"}

#: A gate that checks nothing must never look green.
MIN_RULES = 10

#: The Host kit: declared in package.json, required by the client half.
HOST_KIT = "@deepseek-ai/dsh-client-ui-primitives"

HOST_SRC = "src/host/index.ts"
CLIENT_SRC = "src/client/client.ts"

#: Double quote, single quote and backtick, spelled without quoting them.
QUOTE_CHARS = {chr(34), chr(39), chr(96)}
BACKTICK = chr(96)

problems = []
checked = []
skipped = []


def fail(rule, where, message):
    problems.append(f"[{rule}] {where}: {message}")


def ok(rule, message):
    checked.append(f"[{rule}] {message}")


def text(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


def bare(path):
    return path[2:] if path.startswith("./") else path


def walk(root=None, skip=None):
    """Every file in the tree, minus the skipped directories, as posix paths."""
    root = ROOT if root is None else root
    skip = WALK_SKIP if skip is None else skip
    out = []
    for entry in sorted(root.rglob("*")):
        parts = entry.relative_to(root).parts
        if any(part in skip for part in parts):
            continue
        if entry.is_file() and not entry.is_symlink():
            out.append(entry.relative_to(root).as_posix())
    return out


def mask(source):
    """Blank out comments and string literals, keeping every offset in place.

    Brace pairing and keyword search then see code only. The mask has the same
    length as the source, so an offset found in one is valid in the other.
    """
    out = list(source)
    stack = ["code"]
    template_braces = []
    i = 0
    n = len(source)
    while i < n:
        char = source[i]
        mode = stack[-1]
        if mode == "code":
            if source.startswith("//", i):
                stack.append("//")
                out[i] = " "
                i += 1
                continue
            if source.startswith("/*", i):
                stack.append("/*")
                out[i] = out[i + 1] = " "
                i += 2
                continue
            if char in QUOTE_CHARS:
                stack.append(char)
                out[i] = " "
                i += 1
                continue
            if char == "{":
                if template_braces:
                    template_braces[-1] += 1
                i += 1
                continue
            if char == "}":
                if template_braces and template_braces[-1] == 0:
                    template_braces.pop()
                    stack.pop()
                    out[i] = " "
                    i += 1
                    continue
                if template_braces:
                    template_braces[-1] -= 1
                i += 1
                continue
            i += 1
            continue
        if mode == "//":
            if char == "\n":
                stack.pop()
                i += 1
                continue
            out[i] = " "
            i += 1
            continue
        if mode == "/*":
            if source.startswith("*/", i):
                stack.pop()
                out[i] = out[i + 1] = " "
                i += 2
                continue
            if char != "\n":
                out[i] = " "
            i += 1
            continue
        if char == "\\":
            out[i] = " "
            if i + 1 < n and source[i + 1] != "\n":
                out[i + 1] = " "
            i += 2
            continue
        if mode == BACKTICK and source.startswith("${", i):
            out[i] = out[i + 1] = " "
            i += 2
            stack.append("code")
            template_braces.append(0)
            continue
        if char == mode:
            stack.pop()
            out[i] = " "
            i += 1
            continue
        if char != "\n":
            out[i] = " "
        i += 1
    return "".join(out)


def brace_pairs(masked):
    stack = []
    pairs = []
    for index, char in enumerate(masked):
        if char == "{":
            stack.append(index)
        elif char == "}" and stack:
            pairs.append((stack.pop(), index))
    return pairs


def unguarded(source, index):
    """Why the code at `index` is not inside a try/catch, or None when it is."""
    masked = mask(source)
    outer = None
    for left, right in brace_pairs(masked):
        if left < index < right and (outer is None or left > outer[0]):
            outer = (left, right)
    if outer is None:
        return "is not inside any block"
    left, right = outer
    if re.search(r"\btry\s*$", masked[:left]) is None:
        return "sits in a block that is not a try body"
    if re.match(r"\s*catch\b", masked[right + 1:]) is None:
        return "sits in a try block with no catch, so a missing kit is fatal"
    return None


def literal(value):
    return re.escape(value)



# --- package.json is the one source of every expectation ------------------

PKG = json.loads(text("package.json"))
NAME = PKG.get("name")
if not isinstance(NAME, str) or NAME == "":
    print("FAIL: package.json has no name")
    sys.exit(1)

PUBLISHED = [bare(entry).rstrip("/") for entry in (PKG.get("files") or []) if isinstance(entry, str)]


def is_published(path):
    return any(path == entry or path.startswith(entry + "/") for entry in PUBLISHED)


BUNDLE = ((PKG.get("dsh") or {}).get("bundle") or {})
BUNDLE_PATCH = BUNDLE.get("patch")


def rule_bundle_patch():
    """1: the layer patch a marketplace installs must exist and ship."""
    if not isinstance(BUNDLE_PATCH, str) or BUNDLE_PATCH == "":
        fail(1, "package.json", "dsh.bundle.patch is missing (the package is not installable as a profile layer)")
        return
    path = bare(BUNDLE_PATCH)
    if not (ROOT / path).is_file():
        fail(1, "package.json", f"dsh.bundle.patch -> {path} does not exist")
        return
    if not is_published(path):
        fail(1, "package.json", f"dsh.bundle.patch -> {path} is outside files (the layer cannot load after install)")
        return
    ok(1, f"dsh.bundle.patch = {path} exists and is published")


def rule_engines():
    """2: the host compatibility range a marketplace reads."""
    engines = (PKG.get("engines") or {}).get("dsh")
    if not isinstance(engines, str) or engines.strip() == "":
        fail(2, "package.json", "engines.dsh is missing (marketplaces cannot judge host compatibility without it)")
        return
    ok(2, f"engines.dsh = {engines}")


def rule_exports():
    """3: every entry point must exist and be published."""
    exports = PKG.get("exports") or {}
    if not isinstance(exports, dict) or not exports:
        fail(3, "package.json", "exports is empty (nothing a consumer could import)")
        return
    if not PUBLISHED:
        fail(3, "package.json", "files is empty (npm would publish the whole checkout)")
        return
    broken = 0
    for subpath, target in exports.items():
        if not isinstance(target, str):
            fail(3, "package.json", f"exports[{subpath!r}] is not a plain path")
            broken += 1
            continue
        path = bare(target)
        if path == "package.json":
            continue
        if not (ROOT / path).is_file():
            fail(3, "package.json", f"exports[{subpath!r}] -> {path} does not exist")
            broken += 1
        elif not is_published(path):
            fail(3, "package.json", f"exports[{subpath!r}] -> {path} is outside files")
            broken += 1
    if broken == 0:
        ok(3, f"exports: {len(exports)} entry point(s) exist and are published")


def rule_bundle_id():
    """4: the patch must insert this exact plugin id and name."""
    if not isinstance(BUNDLE_PATCH, str) or BUNDLE_PATCH == "":
        fail(4, "package.json", "dsh.bundle.patch is missing, so the patch cannot be checked")
        return
    path = bare(BUNDLE_PATCH)
    if not (ROOT / path).is_file():
        fail(4, path, "bundle patch does not exist")
        return
    body = text(path)
    broken = 0
    for key in ("id", "name"):
        pattern = rf"^[ \t]*(?:-[ \t]*)?{key}:[ \t]*{literal(NAME)}[ \t]*$"
        if re.search(pattern, body, re.MULTILINE) is None:
            fail(4, path, f"insert entry does not set {key}: {NAME}")
            broken += 1
    if broken == 0:
        ok(4, f"{path} inserts {NAME}")


DQ = chr(34)
QUOTE_CLASS = "[" + chr(39) + chr(34) + "]"


def rule_host_half():
    """5: the host half takes its identity from package.json."""
    if not (ROOT / HOST_SRC).is_file():
        fail(5, HOST_SRC, "host half is missing")
        return
    body = text(HOST_SRC)
    broken = 0
    if re.search(r"export\s+const\s+name\s*=\s*" + QUOTE_CLASS + literal(NAME) + QUOTE_CLASS, body) is None:
        fail(5, HOST_SRC, "does not export the package name as its plugin name: " + NAME)
        broken += 1
    prefix = r"const\s+ROUTE_PREFIX\s*=\s*" + BACKTICK + r"/plugins/\$\{name\}" + BACKTICK
    if re.search(prefix, body) is None:
        fail(5, HOST_SRC, "ROUTE_PREFIX is not built as a /plugins/ template from the exported name")
        broken += 1
    for number, line in enumerate(body.splitlines(), 1):
        if "candidate.ns" not in line:
            continue
        if re.search(r"candidate\.ns\s*===\s*name", line) is None:
            fail(5, HOST_SRC, f"line {number} compares candidate.ns to something other than name: {line.strip()}")
            broken += 1
    if broken == 0:
        ok(5, "host half derives its identity from package.json (" + NAME + ")")


def rule_client_half():
    """6: the client half agrees on that identity."""
    if not (ROOT / CLIENT_SRC).is_file():
        fail(6, CLIENT_SRC, "client half is missing")
        return
    body = text(CLIENT_SRC)
    quoted = literal(NAME)
    checks = [
        (r"load\(\{\s*id:\s*" + DQ + quoted + DQ, "the module loader entry id does not match the package name"),
        (r"var\s+PLUGIN_ID\s*=\s*" + DQ + quoted + DQ, "PLUGIN_ID does not match the package name"),
        (r"var\s+ROUTE_PREFIX\s*=\s*" + DQ + "/plugins/" + DQ + r"\s*\+\s*PLUGIN_ID", "ROUTE_PREFIX is not built from PLUGIN_ID"),
        (r"return\s*\{\s*name:\s*PLUGIN_ID\s*,", "the module face does not return name: PLUGIN_ID"),
    ]
    broken = 0
    for pattern, message in checks:
        if re.search(pattern, body) is None:
            fail(6, CLIENT_SRC, message)
            broken += 1
    guard = r"\(\s*entry\.ns\s*\|\|\s*entry\.name\s*\|\|\s*entry\.id\s*\)\s*!==\s*PLUGIN_ID"
    for number, line in enumerate(body.splitlines(), 1):
        if "entry.ns" not in line:
            continue
        if re.search(guard, line) is None:
            fail(6, CLIENT_SRC, f"line {number} matches entries by a comparison other than (entry.ns || entry.name || entry.id) !== PLUGIN_ID")
            broken += 1
    if broken == 0:
        ok(6, "client half names " + NAME + " everywhere the host half does")


def rule_host_kit():
    """7: the kit is declared AND required behind a try/catch guard."""
    declared = ((PKG.get("dsh") or {}).get("client") or {}).get("external") or []
    broken = 0
    if HOST_KIT not in declared:
        fail(7, "package.json", "dsh.client.external does not declare " + HOST_KIT)
        broken += 1
    if not (ROOT / CLIENT_SRC).is_file():
        fail(7, CLIENT_SRC, "client half is missing, so its kit request cannot be checked")
        return
    body = text(CLIENT_SRC)
    index = -1
    for quote in (chr(34), chr(39)):
        at = body.find("require(" + quote + HOST_KIT + quote + ")")
        if at >= 0:
            index = at
            break
    if index < 0:
        # A declared kit that is never required is dead weight in the manifest,
        # so the absence is a failure, not a placeholder state.
        fail(7, CLIENT_SRC, "never requires " + HOST_KIT + " (a kit declared in dsh.client.external must be required by the client half)")
        broken += 1
    else:
        why = unguarded(body, index)
        if why is not None:
            fail(7, CLIENT_SRC, "the require of " + HOST_KIT + " " + why)
            broken += 1
    if broken == 0:
        ok(7, HOST_KIT + " is declared and is required inside a try/catch")


def rule_build():
    """8: the client build constant must equal the package version."""
    if not (ROOT / CLIENT_SRC).is_file():
        fail(8, CLIENT_SRC, "client half is missing, so BUILD cannot be read")
        return
    pattern = "var\\s+BUILD\\s*=\\s*" + DQ + "([^" + DQ + "]*)" + DQ
    match = re.search(pattern, text(CLIENT_SRC))
    version = PKG.get("version")
    if match is None:
        fail(8, CLIENT_SRC, "no BUILD constant (a running page could not say which build it is)")
    elif match.group(1) != version:
        fail(8, CLIENT_SRC, "BUILD " + match.group(1) + " != package version " + str(version))
    else:
        ok(8, "client BUILD matches package version " + str(version))


def rule_readmes():
    """9: the documented install command in every README."""
    install = "dsh plugin --profile web add " + NAME
    readmes = ["README.md"] if (ROOT / "README.md").is_file() else []
    docs = ROOT / "docs"
    if docs.is_dir():
        found = [path for path in docs.glob("*/README.md") if path.is_file()]
        readmes.extend(sorted(path.relative_to(ROOT).as_posix() for path in found))
    if not readmes:
        fail(9, "docs", "no README.md found (the documented install command has no home)")
        return
    broken = 0
    for path in readmes:
        if install not in text(path):
            fail(9, path, "does not document the install command: " + install)
            broken += 1
    if broken == 0:
        ok(9, str(len(readmes)) + " README(s) document: " + install)


BAN_SOURCE = {".mjs", ".cjs", ".js"}
BAN_SCRIPT = {".sh", ".ps1"}
SCRIPT_EXT = {".py", ".ts"}


def rule_sources():
    """10: no stray .mjs/.cjs/.js outside dist/, no .sh/.ps1 anywhere."""
    tracked = walk()
    broken = 0
    for rel in tracked:
        suffix = Path(rel).suffix
        if suffix in BAN_SOURCE:
            fail(10, rel, suffix + " file outside dist/ (a .js file is a build artifact only, 2026-12-16 ruling)")
            broken += 1
        if suffix in BAN_SCRIPT:
            fail(10, rel, suffix + " file (workspace scripts are Python 3 or TypeScript only)")
            broken += 1
    scripts = ROOT / "scripts"
    if scripts.is_dir():
        for path in sorted(scripts.rglob("*")):
            if not path.is_file() or path.is_symlink():
                continue
            if path.suffix not in SCRIPT_EXT:
                shown = path.suffix if path.suffix else "an extension-less"
                fail(10, path.relative_to(ROOT).as_posix(), "scripts/ holds " + shown + " file (Python 3 .py or TypeScript .ts only)")
                broken += 1
    if broken == 0:
        ok(10, str(len(tracked)) + " tracked file(s): no stray .mjs/.cjs/.js, scripts/ is .py/.ts only")


def git_hash_object(rel):
    try:
        done = subprocess.run(["git", "hash-object", rel], cwd=str(ROOT), capture_output=True, text=True)
    except OSError:
        return None
    if done.returncode != 0:
        return None
    return done.stdout.strip() or None


def rule_i18n():
    """11: the multilingual consistency record, skipped when it is absent."""
    path = ROOT / "docs" / "i18n.yaml"
    if not path.is_file():
        skipped.append("[11] docs/i18n.yaml is absent (no multilingual consistency record to verify yet)")
        return False
    broken = 0
    recorded = 0
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        target, _, digest = stripped.partition(":")
        target = target.strip()
        digest = digest.strip()
        recorded += 1
        if not (ROOT / target).is_file():
            fail(11, "docs/i18n.yaml", "line " + str(number) + " records " + target + ", which does not exist")
            broken += 1
            continue
        actual = git_hash_object(target)
        if actual is None:
            fail(11, "docs/i18n.yaml", "cannot read the git blob hash of " + target)
            broken += 1
        elif actual != digest:
            fail(11, "docs/i18n.yaml", target + " is " + actual + ", recorded as " + digest)
            broken += 1
    if recorded == 0:
        fail(11, "docs/i18n.yaml", "has no path/hash records")
        broken += 1
    if broken == 0:
        ok(11, "docs/i18n.yaml: " + str(recorded) + " README blob hash(es) match the working tree")
    return True


RULES = [
    rule_bundle_patch,
    rule_engines,
    rule_exports,
    rule_bundle_id,
    rule_host_half,
    rule_client_half,
    rule_host_kit,
    rule_build,
    rule_readmes,
    rule_sources,
]


def failed_rules():
    return len({message.split("]")[0] for message in problems})


def main():
    executed = 0
    for rule in RULES:
        rule()
        executed += 1
    if rule_i18n():
        executed += 1

    for message in checked:
        print("ok: " + message)
    for message in skipped:
        print("skip: " + message)
    for message in problems:
        print("FAIL: " + message)

    print(
        "check-manifest: " + str(len(checked)) + " ok, " + str(failed_rules()) + " failed, "
        + str(executed) + " rule(s) checked, " + str(len(skipped)) + " skipped, "
        + str(len(problems)) + " problem(s)"
    )

    if problems:
        sys.exit(1)
    if executed < MIN_RULES:
        print("FAIL: only " + str(executed) + " rule(s) were checked, fewer than the " + str(MIN_RULES) + " this gate must run")
        sys.exit(1)


if __name__ == "__main__":
    main()
