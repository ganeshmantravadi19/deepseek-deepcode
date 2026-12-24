#!/usr/bin/env python3
"""Copy the Node CLI (src, plugins, package.json) into the Python package for wheel builds.

Usage:  python scripts/sync_node.py        (from sdk/python/)
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SDK = HERE.parent
REPO = SDK.parent.parent          # deepcode/
DEST = SDK / "src" / "deepseek_deepcode" / "node"


def main() -> int:
    src_dir = REPO / "src"
    if not (src_dir / "cli.ts").is_file():
        print(f"Node CLI sources not found at {src_dir}", file=sys.stderr)
        return 1
    if DEST.exists():
        shutil.rmtree(DEST)
    shutil.copytree(src_dir, DEST / "src")
    plugins = REPO / "plugins"
    if plugins.is_dir():
        (DEST / "plugins").mkdir(parents=True, exist_ok=True)
        for f in plugins.iterdir():
            if f.is_file() and f.name.endswith((".mjs", ".js", ".ts", ".json")):
                shutil.copy2(f, DEST / "plugins" / f.name)
    shutil.copy2(REPO / "package.json", DEST / "package.json")
    readme = REPO / "README.md"
    if readme.is_file():
        shutil.copy2(readme, DEST / "README.md")
    shutil.copy2(REPO / "LICENSE", DEST / "LICENSE")
    # The licence file of the Python package itself: setuptools adds it to the wheel and the sdist.
    shutil.copy2(REPO / "LICENSE", SDK / "LICENSE")
    files = sum(1 for _ in DEST.rglob("*") if _.is_file())
    print(f"Synced Node CLI into {DEST} ({files} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
