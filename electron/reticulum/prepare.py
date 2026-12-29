#!/usr/bin/env python3
"""
Puts the Reticulum that Hub runs with into a folder: the published package in the
version and with the hash of requirements.txt, and Hub's changes to it
(patches/*.patch, in the order of their names) on top. Python finds it there with
the folder on PYTHONPATH; what else is installed on the computer stays as it is.

    prepare.py [--wheel FILE] FOLDER    downloads the package, or takes FILE
    prepare.py --check FOLDER           ends with 0 when everything is in place

The packages in packages.txt are installed with pip by whoever calls this.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REQUIREMENTS = HERE / "requirements.txt"
PATCHES = sorted((HERE / "patches").glob("*.patch"))
MARKER = "prepared"
HUNK = re.compile(r"@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@")


def fingerprint() -> str:
    """Of the package and all changes: a folder made from others is made anew."""
    digest = hashlib.sha256()
    for path in [REQUIREMENTS, *PATCHES]:
        digest.update(path.read_bytes().replace(b"\r\n", b"\n"))
    return digest.hexdigest()


def missing(folder: Path) -> list[str]:
    reasons = [name for name in ("cryptography", "serial", "websockets") if importlib.util.find_spec(name) is None]
    if "websockets" not in reasons and importlib.metadata.version("websockets") != "14.2":
        reasons.append("websockets 14.2")
    marker = folder / MARKER
    if not marker.is_file() or marker.read_text() != fingerprint() or not (folder / "RNS" / "__init__.py").is_file():
        reasons.append("RNS")
    return reasons


def download(folder: Path) -> Path:
    subprocess.run(
        [sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary=:all:", "--require-hashes",
         "-r", str(REQUIREMENTS), "-d", str(folder)],
        check=True, env={**os.environ, "PIP_DISABLE_PIP_VERSION_CHECK": "1"})
    return next(folder.glob("rns-*.whl"))


def apply_patch(root: Path, text: str) -> None:
    """Each line has to stand exactly where the patch says: the package never changes."""
    lines = text.splitlines(keepends=True)
    at = 0
    while at < len(lines):
        if not lines[at].startswith("--- "):
            at += 1
            continue
        old_name, new_name = (line[4:].strip() for line in lines[at:at + 2])
        path = root / new_name[2:]
        old = [] if old_name == "/dev/null" else path.read_text(encoding="utf-8").splitlines(keepends=True)
        new, done = [], 0
        at += 2
        while at < len(lines) and (hunk := HUNK.match(lines[at])):
            start, old_left, new_left = int(hunk[1]), int(hunk[2] or 1), int(hunk[3] or 1)
            begin = start - 1 if old_left else start
            new += old[done:begin]
            done = begin
            at += 1
            while old_left or new_left:
                kind, line = lines[at][0], lines[at][1:]
                if kind != "+":
                    if done >= len(old) or old[done] != line:
                        raise ValueError(f"{new_name[2:]}:{done + 1} is not what the patch expects")
                    done += 1
                    old_left -= 1
                if kind != "-":
                    new.append(line)
                    new_left -= 1
                at += 1
        with path.open("w", encoding="utf-8", newline="\n") as file:
            file.write("".join(new + old[done:]))


def prepare(folder: Path, wheel: Path | None) -> None:
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder.parent, prefix="reticulum-") as temporary:
        work = Path(temporary)
        wheel = wheel or download(work)
        found = hashlib.sha256(wheel.read_bytes()).hexdigest()
        if f"sha256:{found}" not in REQUIREMENTS.read_text():
            sys.exit(f"{wheel.name} is not the package in {REQUIREMENTS.name}: its hash is {found}")
        made = work / "made"
        with zipfile.ZipFile(wheel) as package:
            package.extractall(made)
        for patch in PATCHES:
            try:
                apply_patch(made, patch.read_text(encoding="utf-8"))
            except ValueError as exc:
                sys.exit(f"{patch.name}: {exc}")
        (made / MARKER).write_text(fingerprint())
        if folder.exists():
            shutil.rmtree(folder)
        made.replace(folder)
    print(f"Reticulum with {len(PATCHES)} changes is in {folder}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Puts the Reticulum that Hub runs with into a folder")
    parser.add_argument("folder", type=Path)
    parser.add_argument("--wheel", type=Path, default=os.environ.get("QORTAL_RETICULUM_WHEEL") or None)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check:
        reasons = missing(args.folder)
        if reasons:
            sys.exit("missing: " + ", ".join(reasons))
        return
    prepare(args.folder.resolve(), args.wheel)


if __name__ == "__main__":
    main()
