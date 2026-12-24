"""``python -m deepseek_deepcode`` / ``deepseek-deepcode`` command line wrapper."""
from __future__ import annotations

import argparse
import sys
from typing import List, Optional

from . import __version__
from .client import DeepCode, DeepCodeError


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="deepseek-deepcode",
        description="Run the deepcode coding agent (bundled Node CLI) from Python.",
    )
    parser.add_argument("prompt", nargs="?", help="Prompt to run in one shot. Omit to start the interactive deepcode CLI.")
    parser.add_argument("--cwd", default=None, help="Working directory (default: current directory).")
    parser.add_argument("--model", default=None, help="Model id (default deepseek-flash).")
    parser.add_argument("--auto-approve", action="store_true", help="Allow file writes and shell commands without asking.")
    parser.add_argument("--no-plugins", action="store_true", help="Do not load plugins.")
    parser.add_argument("--json", action="store_true", help="Print the raw JSON result instead of text.")
    parser.add_argument("--version", action="store_true", help="Print the SDK version.")
    args = parser.parse_args(argv)
    # A Windows console or pipe often uses an old code page that cannot hold every letter.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")

    if args.version:
        print(f"deepseek-deepcode {__version__}")
        return 0

    try:
        dc = DeepCode(cwd=args.cwd, model=args.model, plugins=not args.no_plugins)
        if not args.prompt:
            # Hand over to the interactive CLI (inherits the terminal).
            import subprocess

            cmd = [dc.node, str(dc.cli)]
            if args.cwd:
                cmd += ["--cwd", dc.cwd]
            if args.model:
                cmd += ["--model", args.model]
            if args.no_plugins:
                cmd += ["--no-plugins"]
            if args.auto_approve:
                cmd += ["--auto-approve"]
            if args.json:
                cmd += ["--json"]
            return subprocess.call(cmd)
        result = dc.run(args.prompt, auto_approve=args.auto_approve)
        if args.json:
            import json

            print(json.dumps(result.raw, indent=2, ensure_ascii=False))
        else:
            if result.text or result.ok:
                print(result.text)
            if not result.ok:
                print(f"Error: {result.error or result.status}", file=sys.stderr)
        return 0 if result.ok else 1
    except DeepCodeError as exc:
        print(f"deepseek-deepcode: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
