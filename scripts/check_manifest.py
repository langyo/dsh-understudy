#!/usr/bin/env python3
"""Manifest and identity guard for dsh-understudy (Python 3, stdlib only).

This is the family's check-manifest gate, ported to this repository's
"TypeScript sources + dist build artifacts" layout. Every expectation is
derived from package.json, so a rename is one edit there plus whatever this
file then reports; nothing here hardcodes the current name, because a pattern
that hardcodes it keeps passing after a half-done rename.

Rules (the numbering is the contract these two files are reviewed against):

   1  dsh.bundle.patch exists, is a file, and is published by `files`
   2  engines.dsh is a semver range shape (an optional >=/<=/>/</=/^/~ before a
      three-part version, several comparators joined by spaces or `||`), so a
      marketplace can act on it; a free-form string reads as "matches
      everything" and installs the plugin onto hosts it never supported
   3  every `exports` subpath target exists and is inside `files`; and when the
      package declares dsh.client, platform is `web` and external is a
      non-empty list of module ids (a wrong platform makes the Host drop the
      whole client entry silently; an empty allow-list leaves the client half
      nothing it may load)
   4  cordis.patch.yml is one insert list carrying exactly one entry whose id
      and name are strings equal to each other and to the package name
   5  the host half (src/host/index.ts) derives its identity from package.json
   6  the client half (src/client/client.ts) agrees on that identity
   7  the client requires the Host UI kit inside a try block
   8  the client BUILD constant equals the package version
   9  every README documents the documented install command
  10  no .mjs/.cjs/.js outside the repository-root dist/, no .sh/.ps1 anywhere,
      and scripts/ is .py/.ts only (the workspace bans .sh/.ps1 outright)
  11  docs/i18n.yaml blob hashes match the tree (skip, not ok, when absent)

Rules 4-8 are NOT implemented here. They live in scripts/check_sources.ts and
are judged on parsed input rather than on file text: 4 on a real YAML parse of
the bundle patch, 5-8 on the TypeScript AST. Text matching is blind to comments,
string literals and nested structure, which this file proved on itself: a
commented-out `export const name` passed, a `candidate.ns === 'x'` inside a
comment failed, a require nested one block deeper in its own try was reported as
unguarded, and a patch with two entries under `insert` counted as three lines.
check_sources.ts prints the ok:/FAIL: lines for 4-8 in this file's format, so
the pair still covers rules 1-11. This file runs 1-3 and 9-11: five rules always,
plus rule 11 when a record exists.

Run from the repository root: `python3 scripts/check_manifest.py`.
Exits 1 on any failure, and also when fewer than 5 rules could be checked:
a gate that checks nothing must never look green.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

#: Directories that hold build artifacts, installed packages or VCS metadata.
#: Only the repository-root ones are skipped: a dist/ nested inside the sources
#: is a stray artifact directory like any other and gets walked.
ROOT_SKIP = {".git", "node_modules", "dist"}

#: A gate that checks nothing must never look green. Rules 1-3 and 9-10 run in
#: this file, rules 4-8 in scripts/check_sources.ts. Five is the number of rules
#: that always judge here; rule 11 only counts when docs/i18n.yaml gives it a
#: record, and an absent record is a skip, not a check.
MIN_RULES = 5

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


#: Directory names pruned wherever they appear: VCS metadata and Python bytecode
#: caches are not sources, and a __pycache__ under scripts/ is the interpreter's
#: own artifact, not a stray file the gate should report.
PRUNE_ANYWHERE = {".git", "__pycache__"}


def walk_tree():
    """Every file on disk (tracked or not), minus build artifacts and caches.

    The filesystem, not `git ls-files`: a stray .js that nobody staged is still
    a stray .js, and a gate that only sees the index goes green on it.
    """
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        here = Path(dirpath)
        dirnames[:] = [name for name in dirnames if name not in PRUNE_ANYWHERE]
        if here == ROOT:
            dirnames[:] = [name for name in dirnames if name not in ROOT_SKIP]
        dirnames.sort()
        for name in sorted(filenames):
            path = here / name
            # A symlink is judged by its own name, like any other entry: it is
            # walked past (never followed, so a link to a directory cannot
            # expand the walk), but it is still a file the gate sees, and a
            # `src/stray.js` pointing at README.md is still a .js in the tree.
            if path.is_dir() and not path.is_symlink():
                continue
            if not path.exists():
                continue
            out.append(path.relative_to(ROOT).as_posix())
    return sorted(out)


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


#: A semver range as npm spells it: an optional operator, a version of one to
#: three numeric parts (with optional pre-release/build tails), or several such
#: comparators joined by spaces or by `||`. Partial versions are legal on
#: purpose: `^3` and `^0.2` mean ranges to npm, and this family declares
#: `^<major>` for npm dependencies, so rejecting them would refuse the spelling
#: the workspace itself mandates. This is a shape check, not a semver solver: it
#: rejects a value no resolver would accept (`banana`, `latest`, `*`, `^0.*`),
#: and it does not judge whether a given host version falls inside a range.
RANGE_TOKEN = r"(?:[<>]=?|[=^~])?\s*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?"
RANGE = re.compile(r"^\s*" + RANGE_TOKEN + r"(?:\s+" + RANGE_TOKEN + r")*(?:\s*\|\|\s*" + RANGE_TOKEN + r"(?:\s+" + RANGE_TOKEN + r")*)*\s*$")


def rule_engines():
    """2: the host compatibility range a marketplace reads.

    The value has to be a range a resolver can act on. A free-form string such
    as "banana" reads as compatible with everything to the marketplace that
    parses it, which is worse than an absent range: the install goes ahead and
    the plugin fails on a host it never supported.
    """
    engines = (PKG.get("engines") or {}).get("dsh")
    if not isinstance(engines, str) or engines.strip() == "":
        fail(2, "package.json", "engines.dsh is missing (marketplaces cannot judge host compatibility without it)")
        return
    if RANGE.match(engines) is None:
        fail(2, "package.json", f"engines.dsh = {engines!r} is not a semver range (a version comparator, optionally with >=/<=/>/</=/^/~, or several joined by ||)")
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
    broken += client_declaration()

    if broken == 0:
        ok(3, f"exports and the client declaration are consistent: {len(exports)} entry point(s) exist and are published")


def client_declaration():
    """3 (continued): the client half's declaration, when the package has one.

    A package that declares dsh.client promises the Host a web client. The Host
    reads `platform` to decide whether the row applies to the running host: a
    missing or wrong platform makes it drop the whole client entry without a
    word, so the plugin installs and simply has no client half. `external` is
    the kit allow-list the client half resolves through, and an empty one means
    the client half has nothing it is allowed to load.
    """
    client = (PKG.get("dsh") or {}).get("client")
    if client is None:
        return 0
    if not isinstance(client, dict):
        fail(3, "package.json", "dsh.client is not an object (the Host reads it as one)")
        return 1
    broken = 0
    platform = client.get("platform")
    if platform != "web":
        shown = "missing" if platform is None else repr(platform)
        fail(3, "package.json", "dsh.client.platform is " + shown + ", expected 'web' (a host that does not match the platform drops the whole client entry)")
        broken += 1
    external = client.get("external")
    if not isinstance(external, list) or not external:
        fail(3, "package.json", "dsh.client.external is not a non-empty list (it is the kit allow-list the client half resolves through)")
        broken += 1
    elif not all(isinstance(entry, str) and entry.strip() != "" for entry in external):
        fail(3, "package.json", "dsh.client.external holds a non-string or empty entry (each entry is a module id)")
        broken += 1
    return broken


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
    """10: no stray .mjs/.cjs/.js outside the root dist/, no .sh/.ps1 anywhere.

    Every file on disk is judged, not just the ones git tracks, and only the
    repository-root dist/, node_modules/ and .git/ are exempt: `src/dist/x.js`
    is a stray build artifact, not a build artifact.
    """
    files = walk_tree()
    broken = 0
    for rel in files:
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
            if path.is_dir():
                continue
            # Pruned trees are pruned here too: a __pycache__ under scripts/ holds
            # the interpreter's own .pyc files, and the walk above already skips
            # that directory.
            if any(part in PRUNE_ANYWHERE for part in path.relative_to(ROOT).parts):
                continue
            if path.suffix not in SCRIPT_EXT:
                shown = path.suffix if path.suffix else "an extension-less"
                fail(10, path.relative_to(ROOT).as_posix(), "scripts/ holds " + shown + " file (Python 3 .py or TypeScript .ts only)")
                broken += 1
    if broken == 0:
        ok(10, str(len(files)) + " file(s) on disk: no stray .mjs/.cjs/.js, no .sh/.ps1, scripts/ is .py/.ts only")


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
        return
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


RULES = [
    rule_bundle_patch,
    rule_engines,
    rule_exports,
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
    # Rule 11 counts as executed only when it judged: an absent record is a
    # skip, and a skip is not a check.
    skipped_before = len(skipped)
    rule_i18n()
    if len(skipped) == skipped_before:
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
    print(
        "check-manifest: 本脚本执行了 " + str(executed)
        + " 条（1-3、9-11）；规则 4-8 由 scripts/check_sources.ts 执行"
    )

    if problems:
        sys.exit(1)
    if executed < MIN_RULES:
        print("FAIL: only " + str(executed) + " rule(s) were checked, fewer than the " + str(MIN_RULES) + " this gate must run")
        sys.exit(1)


if __name__ == "__main__":
    main()
