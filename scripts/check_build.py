#!/usr/bin/env python3
"""Build drift guard for dsh-understudy (Python 3, stdlib only).

dist/ is a committed build artifact: it ships inside `files` and a profile
layer loads it straight from the installed package, so a stale dist/ is a
plugin running yesterday's code while reporting today's version. This gate
rebuilds the TypeScript sources into a scratch directory and refuses a dist/
that does not match them, file for file and byte for byte.

The compiler is the repository's own dev dependency, node_modules/.bin/tsc
(installed by `npm ci`); set UNDERSTUDY_TSC to point the gate at another
binary, and a tsc on PATH is used when the dev dependency is absent.

Run from the repository root: `python3 scripts/check_build.py`.
Exits 1 when the compiler fails (its stdout and stderr are passed through),
when dist/ is absent, or when the trees differ in file set or in any byte.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"

problems = []
checked = []


def fail(message):
    problems.append(message)


def ok(message):
    checked.append(message)


def report():
    for message in checked:
        print("ok: " + message)
    for message in problems:
        print("FAIL: " + message)
    print(
        "check-build: " + str(len(checked)) + " ok, " + str(len(problems))
        + " problem(s), " + str(len(files_of(DIST))) + " file(s) in dist/"
    )
    sys.exit(1 if problems else 0)


def files_of(root):
    """Every file under `root`, as sorted posix paths relative to it."""
    if not root.is_dir():
        return set()
    return {path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_file()}


def first_difference(have, want):
    """The offset of the first differing byte, or the shorter length."""
    for offset in range(min(len(have), len(want))):
        if have[offset] != want[offset]:
            return offset
    return min(len(have), len(want))


def compare(built_root):
    """Report every difference between the rebuilt tree and the shipped dist/."""
    built = files_of(built_root)
    shipped = files_of(DIST)
    missing = sorted(built - shipped)
    extra = sorted(shipped - built)
    drifted = []
    for rel in sorted(built & shipped):
        want = (built_root / rel).read_bytes()
        have = (DIST / rel).read_bytes()
        if want != have:
            drifted.append((rel, len(have), len(want), first_difference(have, want)))

    for rel in missing:
        fail("dist/" + rel + " is missing (the build produces it, the committed dist/ does not have it)")
    for rel in extra:
        fail("dist/" + rel + " is not produced by the sources any more (stale artifact)")
    for rel, have_len, want_len, offset in drifted:
        fail(
            "dist/" + rel + " drifted from its source (committed " + str(have_len)
            + " byte(s), rebuilt " + str(want_len) + " byte(s), first difference at byte "
            + str(offset) + ")"
        )
    if missing or extra or drifted:
        fail("run `npm run build` and commit the result; dist/ is the artifact the plugin loads")
    else:
        ok("dist/ matches the sources byte for byte: " + str(len(built)) + " file(s)")


def find_compiler():
    """UNDERSTUDY_TSC, else the dev dependency, else whatever is on PATH."""
    override = os.environ.get("UNDERSTUDY_TSC")
    if override:
        return override, "UNDERSTUDY_TSC"
    local = ROOT / "node_modules" / ".bin" / "tsc"
    if local.is_file():
        return str(local), "node_modules/.bin/tsc (the dev dependency)"
    on_path = shutil.which("tsc")
    if on_path:
        return on_path, "PATH"
    return None, "nowhere"


def main():
    compiler, origin = find_compiler()
    if compiler is None or not Path(compiler).is_file():
        fail("the TypeScript compiler was not found (run npm ci, or set UNDERSTUDY_TSC to the binary to use)")
        report()
    ok("compiler: " + compiler + " (from " + origin + ")")

    if not (ROOT / "tsconfig.json").is_file():
        fail("tsconfig.json is missing, so dist/ cannot be reproduced from the sources")
        report()

    scratch = Path(tempfile.mkdtemp(prefix="understudy-build-"))
    try:
        built_root = scratch / "dist"
        done = subprocess.run(
            [compiler, "-p", "tsconfig.json", "--outDir", str(built_root)],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
        )
        if done.returncode != 0:
            fail("tsc failed with exit " + str(done.returncode) + " (the sources do not compile)")
            for stream in (done.stdout, done.stderr):
                for line in (stream or "").splitlines():
                    print(line, file=sys.stderr)
            report()
        ok("tsc rebuilt the sources with `" + compiler + " -p tsconfig.json`")

        built = files_of(built_root)
        if not built:
            fail("the rebuild produced no file (tsconfig no longer emits, or rootDir moved)")
            report()
        if not DIST.is_dir():
            fail("dist/ does not exist (the build output is committed, so it must be there)")
            report()
        compare(built_root)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    main()
    report()
