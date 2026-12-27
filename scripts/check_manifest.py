#!/usr/bin/env python3
"""Manifest and identity guard for this plugin (Python 3, stdlib only).

This is the family's check-manifest gate, ported to this repository's
"TypeScript sources + dist build artifacts" layout. Every expectation is
derived from package.json, so a rename is one edit there plus whatever this
file then reports; nothing here hardcodes the current name, because a pattern
that hardcodes it keeps passing after a half-done rename.

Rules (the numbering is the contract these two files are reviewed against):

   1  dsh.bundle.patch exists, is a file, and is published by `files`
   2  engines.dsh is a range a resolver accepts and that is not a wildcard, so a
      marketplace can act on it (judged in scripts/check_sources.ts, with the
      semver package: a hand-written range shape accepted `^0.*`, and a range
      every host satisfies installs the plugin onto hosts it never supported)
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
      and scripts/ is .py/.ts only (the workspace bans .sh/.ps1 outright). A
      directory the walk cannot list is a failure, not a skip: anything this
      rule looks for could be inside it. The `N entr(ies)` line counts every
      entry but the two root-level worktree artifacts (`.git` as a *file*,
      `.wt-link-fingerprint.json`), so the count does not move with the
      checkout shape
   11  docs/i18n.yaml blob hashes match the tree (skip, not ok, when absent)
   12  locale/ holds the display dictionaries the Host reads: every *.json
      entry is a regular file named after a language id, parses as an object
      with an object `meta`, carries a non-empty `meta.title`, and carries a
      `meta.description` that is a non-empty string whenever it is present at
      all; en.json exists (the Host resolves `<pkg>/locale/en.json` first, so
      without it no title is ever read at all). The reader passes the
      description through the same checker as the title, so a present-but-
      invalid description costs the plugin its entire display record; an
      absent description is legal, and an absent title is tolerated by the
      Host (the name falls back) — requiring one here is this repository's
      own policy
   13  every locale/*.json on disk is exported under its own name and
      published: the Host resolves the KEY `<pkg>/locale/<name>` through the
      package's `exports`, so a file that ships without its `./locale/<name>`
      entry — or with that entry pointing somewhere else — throws
      ERR_PACKAGE_PATH_NOT_EXPORTED and costs the plugin its entire metadata
      read. Rule 3 judges the opposite direction (every declared export
      exists and ships)

Rules 2 and 4-8 are NOT implemented here. They live in scripts/check_sources.ts
and are judged on parsed input rather than on file text: 2 on the semver
package, 4 on a real YAML parse of the bundle patch, 5-8 on the TypeScript AST.
Text matching is blind to comments, string literals and nested structure, which
this file proved on itself: a commented-out `export const name` passed, a
`candidate.ns === 'x'` inside a comment failed, a require nested one block
deeper in its own try was reported as unguarded, and a patch with two entries
under `insert` counted as three lines. Rule 2's shape regex had the same
trouble from the other side: it read `^0.*` as a range when semver reads it as
the whole 0.x line, and refused `1.0.0 - 2.0.0` and `v1.2.3`, which semver
accepts. check_sources.ts prints the ok:/FAIL: lines for 2 and 4-8 in this
file's format, so the pair still covers rules 1-13. This file runs 1, 3, 9, 10,
12 and 13 always, plus rule 11 when a record exists.

Run from the repository root: `python3 scripts/check_manifest.py`.
Exits 1 on any failure, and also when fewer than 4 rules could be checked:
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
#: is a stray artifact directory like any other and gets walked. A *link* to one
#: of these is not pruned -- links are judged by their own name, and a
#: symlink named src/dir.js pointing at ../docs is a .js entry however
#: harmless its target is.
ROOT_SKIP = {".git", "node_modules", "dist"}

#: A gate that checks nothing must never look green. Rules 1, 3, 9 and 10 run in
#: this file, rules 2 and 4-8 in scripts/check_sources.ts. Four is the number of
#: rules that always judge here; rule 11 only counts when docs/i18n.yaml gives it
#: a record, and an absent record is a skip, not a check.
MIN_RULES = 4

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

#: Root-level entries that exist only because this checkout is a *worktree*: git
#: writes `.git` as a file there (not a directory), and `_tools/wt_new.py` leaves
#: a link fingerprint. Both are still yielded by the walk and judged by name like
#: every other entry -- a stray name is a stray name wherever it came from -- but
#: they are left out of the `N entr(ies) on disk` count, so that count says the
#: same thing in a worktree as in a clone. Pruning a `.git` *directory* is
#: unchanged, and it happens first.
WORKTREE_ARTIFACTS = {".git", ".wt-link-fingerprint.json"}


def counted_entries(files):
    """The entries the `N entr(ies)` line counts.

    Everything but the two root-level worktree artifacts above -- root level
    only, because a `.git` anywhere else is a nested repository, which is a
    stray entry like any other. The count is what a reader checks against
    `ls`, so it should not move by two just because the checkout is a worktree.
    """
    return [rel for rel in files if not ("/" not in rel and rel in WORKTREE_ARTIFACTS)]


def walk_tree():
    """Every entry on disk (tracked or not), minus build artifacts and caches.

    The filesystem, not `git ls-files`: a stray .js that nobody staged is still
    a stray .js, and a gate that only sees the index goes green on it.

    `os.scandir` and not `os.walk`, because `os.walk` reports what it can stat
    as a *file*: a dangling symlink is in neither `filenames` nor `dirnames`,
    and a link whose name ends in .js but which points at a directory lands in
    `dirnames` and is never judged by name. Both are exactly the stray entry a
    name-based rule is here to catch, so every non-pruned entry is yielded --
    regular file, dangling link, file link, directory link -- and only real
    directories are descended into. A directory link is judged by its name and
    not followed: following it could walk outside the tree, or loop.

    A directory this process cannot list is reported as unreadable instead of
    being skipped: a gate that walks past a directory it cannot read goes green
    on whatever is inside it, and that is the one failure a name rule cannot
    afford. Returns `(entries, unreadable)`, both sorted.
    """
    out = []
    unreadable = []

    def walk(directory: Path, root_level: bool):
        try:
            entries = sorted(os.scandir(directory), key=lambda entry: entry.name)
        except OSError as error:
            unreadable.append((directory.relative_to(ROOT).as_posix(), error.strerror or str(error)))
            return
        for entry in entries:
            path = directory / entry.name
            if entry.is_symlink():
                # Judged by its own name; never followed, never descended.
                out.append(path.relative_to(ROOT).as_posix())
                continue
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                out.append(path.relative_to(ROOT).as_posix())
                continue
            if is_dir:
                if entry.name in PRUNE_ANYWHERE:
                    continue
                if root_level and entry.name in ROOT_SKIP:
                    continue
                # A directory is judged by its name too (`src/x.js/` is a
                # stray by name whatever it holds), and then descended into.
                out.append(path.relative_to(ROOT).as_posix())
                walk(path, False)
                continue
            out.append(path.relative_to(ROOT).as_posix())

    walk(ROOT, True)
    return sorted(out), sorted(unreadable)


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
        # The root "." key is the one legal spelling without a directory
        # prefix. Every other key must start with "./": Node refuses the whole
        # exports map with ERR_INVALID_PACKAGE_CONFIG on a key that does not,
        # which makes EVERY subpath of the package unimportable — measured in
        # the review that added this check (the plain-path checks below kept
        # passing while the package could not load at all).
        if subpath != "." and not (isinstance(subpath, str) and subpath.startswith("./")):
            fail(3, "package.json", f"exports[{subpath!r}] does not start with './' (Node refuses the whole exports map with ERR_INVALID_PACKAGE_CONFIG, so every subpath of the package is unimportable)")
            broken += 1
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
        # A package that exports a client half but never declares it is
        # dropped the same way: the Host only serves rows it was told about.
        if "./client" in (PKG.get("exports") or {}):
            fail(3, "package.json", "exports a ./client entry but declares no dsh.client, so the Host never serves the client half")
            return 1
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

    Every entry on disk is judged by its *name*, not just the ones git tracks
    and not just the ones that resolve to a file, and only the repository-root
    dist/, node_modules/ and .git/ are exempt: `src/dist/x.js` is a stray build
    artifact, not a build artifact. A dangling `src/stray.js` and a directory
    link `src/dir.js -> ../docs` are the two entries a name rule exists for, and
    they are the two `os.walk` could not see at all.

    A directory the walk cannot list is a failure, not a pass: everything the
    gate exists to catch could be inside it, and silence there reads as clean.
    """
    files, unreadable = walk_tree()
    broken = 0
    for rel, reason in unreadable:
        fail(10, rel, "cannot read directory (" + reason + "): whatever it holds is not judged")
        broken += 1
    for rel in files:
        # Lower-cased: `x.JS` is the same stray as `x.js` on a case-blind checkout.
        suffix = Path(rel).suffix.lower()
        if suffix in BAN_SOURCE:
            fail(10, rel, suffix + " name outside dist/ (a .js file is a build artifact only, 2026-12-16 ruling)")
            broken += 1
        if suffix in BAN_SCRIPT:
            fail(10, rel, suffix + " file (workspace scripts are Python 3 or TypeScript only)")
            broken += 1
    # scripts/ is read off the same walk, so a stray extension, a dangling link
    # or a directory link there is judged by the same name rule as everything
    # else. The walk already left out __pycache__, so the interpreter's own
    # .pyc files under scripts/ are not reported.
    for rel in files:
        if not rel.startswith("scripts/"):
            continue
        # A directory under scripts/ carries no script suffix; its name was
        # already judged by the ban lists above.
        if (ROOT / rel).is_dir():
            continue
        # Case-sensitive here, unlike the ban lists above: `.ts` and `.py` are
        # the spellings the toolchain on every supported host recognises.
        suffix = Path(rel).suffix
        if suffix in SCRIPT_EXT:
            continue
        shown = "an extension-less" if not suffix else suffix
        fail(10, rel, "scripts/ holds " + shown + " file (Python 3 .py or TypeScript .ts only)")
        broken += 1
    if broken == 0:
        ok(10, str(len(counted_entries(files))) + " entr(ies) on disk: no stray .mjs/.cjs/.js, no .sh/.ps1, scripts/ is .py/.ts only")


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


#: A language id in the spelling the Host accepts as a locale file name.
LANGUAGE_ID = re.compile(r"^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$")

LOCALE_DIR = ROOT / "locale"


def locale_entries():
    """Every locale/*.json entry on disk, regular file or not.

    The Host reads every `*.json` beside its en.json and reads it as a file,
    so an entry that is a directory (or a link to one) is exactly as fatal as
    a malformed dictionary, and a filter that kept only regular files would
    hide it: `mkdir locale/x.json` used to ship green while the Host's reader
    threw EISDIR and cost the plugin its whole display record. Judged by name
    and not by what git tracks, like every other rule in this gate.
    """
    if not LOCALE_DIR.is_dir():
        return []
    return [path for path in sorted(LOCALE_DIR.iterdir()) if path.name.endswith(".json")]


def rule_locale_identity():
    """12: the display dictionaries the Host reads carry a usable title.

    The Host's metadata reader resolves `<pkg>/locale/en.json`, then reads that
    directory and resolves every `*.json` in it through the package's exports.
    A file that is not JSON, or whose `meta.title` is not a non-empty string,
    does not merely lose its translation: the reader throws and the plugin's
    whole metadata read fails, title and description included. Nothing else in
    this repository parses these files, so this rule is the only place a broken
    dictionary is caught before a Host sees it.
    """
    entries = locale_entries()
    if not entries:
        fail(12, "locale", "holds no *.json (a directory with nothing in it ships no display title)")
        return
    broken = 0
    languages = set()
    for path in entries:
        rel = path.relative_to(ROOT).as_posix()
        language = path.name[:-len(".json")]
        if LANGUAGE_ID.match(language) is None:
            fail(12, rel, "is not named after a language id (the Host refuses the directory on such a name)")
            broken += 1
            continue
        if language.lower() in languages:
            fail(12, rel, "repeats the language " + language.lower() + " (the Host refuses a duplicated dictionary)")
            broken += 1
            continue
        languages.add(language.lower())
        if not path.is_file():
            fail(12, rel, "is not a regular file (the Host reads every *.json in the directory, so a directory here throws and costs the plugin its whole display record)")
            broken += 1
            continue
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            fail(12, rel, "is not readable JSON: " + str(error))
            broken += 1
            continue
        if not isinstance(parsed, dict):
            fail(12, rel, "is not a JSON object (the Host reads the file as one)")
            broken += 1
            continue
        meta = parsed.get("meta") if isinstance(parsed, dict) else None
        if meta is not None and not isinstance(meta, dict):
            fail(12, rel, "meta is not an object (the Host reads it as one)")
            broken += 1
            continue
        title = meta.get("title") if isinstance(meta, dict) else None
        # Requiring a title is this repository's own policy: the Host itself
        # tolerates an absent one (that language drops out of the map and the
        # display name falls back to the package name) but refuses one that is
        # present and not a non-empty string, and a dictionary without a title
        # ships nothing to read.
        if not isinstance(title, str) or title.strip() == "":
            fail(12, rel, "has no non-empty meta.title string (required by this repository; the Host refuses a present-but-invalid title and falls back to the package name when the title is absent)")
            broken += 1
        # The description goes through the same checker as the title, so a
        # description that is present and not a non-empty string is Host-fatal;
        # an absent one is legal, exactly like an absent title. Presence is
        # keyed, not None-ness: the Host's checker treats only the key being
        # MISSING as absent and refuses a JSON `null` like any other non-string.
        if isinstance(meta, dict) and "description" in meta:
            description = meta["description"]
            if not isinstance(description, str) or description.strip() == "":
                fail(12, rel, "has a meta.description that is not a non-empty string (the Host passes the description through the same checker as the title, so this throws and costs the plugin its whole display record; a JSON null counts as present)")
                broken += 1
    if "en" not in languages:
        fail(12, "locale", "has no en.json (the Host resolves <pkg>/locale/en.json first, so no title is read without it)")
        broken += 1
    if broken == 0:
        ok(12, str(len(entries)) + " locale file(s): each a regular file named for a language, valid JSON, with a meta.title (en present)")


def rule_locale_exports():
    """13: every locale file is reachable through the package's `exports`.

    Rule 3 judges exports -> tree. This is the opposite direction, and it is the
    one a new language silently breaks: the Host reads the directory and resolves
    each file through the package's exports, so a file that ships without an
    entry throws `ERR_PACKAGE_PATH_NOT_EXPORTED` and takes the plugin's whole
    metadata read with it — the same failure as a malformed dictionary.
    """
    files = [path for path in locale_entries() if path.is_file()]
    exports = PKG.get("exports") or {}
    if not isinstance(exports, dict):
        # Node accepts a string-shorthand exports; rule 3 refuses it on its
        # own terms. Fail cleanly here instead of crashing on .get(), so the
        # run's other verdicts and the summary still print.
        fail(13, "package.json", "exports is not an object (a string shorthand is legal Node, but rule 3 requires explicit paths, and this rule has nothing to judge)")
        return
    broken = 0
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        # The Host resolves the KEY <pkg>/locale/<name>, so the check is on the
        # key and on where that key points — not merely on the file appearing
        # somewhere among the targets (a file exported under another key used
        # to pass here while Node threw ERR_PACKAGE_PATH_NOT_EXPORTED).
        key = "./" + rel
        target = exports.get(key)
        if not isinstance(target, str):
            fail(13, rel, "has an exports key " + key + " whose target is not a plain string (Node would resolve a conditional target, but this repository's rule 3 requires a plain path)")
            broken += 1
        elif not target.startswith("./"):
            fail(13, key, "resolves to " + target + ", which Node refuses outright (an exports target must start with ./ : the Host's resolver throws ERR_INVALID_PACKAGE_TARGET for this spelling)")
            broken += 1
        elif bare(target) != rel:
            fail(13, key, "resolves to " + target + ", not to the file the Host reads (" + rel + ": a file exported under another name is unreachable where the Host looks)")
            broken += 1
        if not is_published(rel):
            fail(13, rel, "is not published by files (an unpublished locale file never reaches the installed package)")
            broken += 1
    if broken == 0:
        ok(13, str(len(files)) + " locale file(s) exported under their own name and published" if files else "no locale files to export")


RULES = [
    rule_bundle_patch,
    rule_exports,
    rule_readmes,
    rule_sources,
    rule_locale_identity,
    rule_locale_exports,
]


def failed_rules():
    return len({message.split("]")[0] for message in problems})


def main():
    executed = 0

    def verdicts():
        return len(checked) + len(problems)

    def run(rule):
        # A rule counts as executed only when it reached a verdict (an ok or a
        # FAIL). A rule that returns without judging anything is itself a
        # failure: this floor exists so that a gate which checks nothing can
        # never look green, and counting calls would let a stubbed rule hide.
        nonlocal executed
        before = verdicts()
        rule()
        if verdicts() == before:
            if len(skipped) == 0 or rule is not rule_i18n:
                fail(rule.__name__, "scripts/check_manifest.py", "reached no verdict (the rule body judged nothing)")
            return
        executed += 1

    for rule in RULES:
        run(rule)
    # Rule 11 skips when the record is absent, and a skip is not a check.
    run(rule_i18n)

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
        + " 条（规则 1、3、9、10、12、13，有 docs/i18n.yaml 时加规则 11）；规则 2、4-8 由 scripts/check_sources.ts 执行"
    )

    if problems:
        sys.exit(1)
    if executed < MIN_RULES:
        print("FAIL: only " + str(executed) + " rule(s) were checked, fewer than the " + str(MIN_RULES) + " this gate must run")
        sys.exit(1)


if __name__ == "__main__":
    main()
