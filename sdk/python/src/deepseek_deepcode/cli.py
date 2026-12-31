"""``python -m deepseek_deepcode`` / ``deepseek-deepcode`` command line wrapper."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from typing import List, Optional

from . import __version__
from .client import DeepCode, DeepCodeError, StreamEvent
from .policy import parse_allowed_commands


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="deepseek-deepcode",
        description="Run the deepcode coding agent (native Python engine or bundled CLI).",
    )
    parser.add_argument("prompt", nargs="?", help="Prompt to run in one shot. Omit to start the interactive deepcode CLI.")
    parser.add_argument("--cwd", default=None, help="Working directory (default: current directory).")
    parser.add_argument("--model", default=None, help="Model id (default deepseek-flash).")
    parser.add_argument("--backend", choices=["auto", "python", "cli"], default=None, help="Execution backend (default auto).")
    parser.add_argument("--auto-approve", action="store_true", help="Allow file writes and shell commands without asking.")
    parser.add_argument("--approve-edits", action="store_true", default=None, help="Auto-approve file edits/writes without approving shell commands.")
    parser.add_argument("--approve-shell", action="store_true", default=None, help="Auto-approve shell commands.")
    parser.add_argument("--allowed-commands", default=None, help="Comma-separated or JSON array of allowed shell command prefixes.")
    parser.add_argument("--max-budget-usd", type=float, default=None, help="Halt the turn if estimated cost reaches this USD cap.")
    parser.add_argument("--mcp-config", default=None, help="Path to an mcp.json configuration file.")
    parser.add_argument("--trust-mcp", action="store_true", help="Trust project-local mcp.json servers.")
    parser.add_argument("--no-plugins", action="store_true", help="Do not load plugins.")
    parser.add_argument("--json", action="store_true", help="Print the raw JSON result instead of text.")
    parser.add_argument("--stream-json", action="store_true", help="Stream newline-delimited JSON events in real time.")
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
        allowed = parse_allowed_commands(args.allowed_commands) if args.allowed_commands else None
        dc = DeepCode(
            cwd=args.cwd,
            model=args.model,
            backend=args.backend,
            plugins=not args.no_plugins,
            approve_edits=args.approve_edits,
            approve_shell=args.approve_shell,
            allowed_commands=allowed,
            max_budget_usd=args.max_budget_usd,
            mcp_servers=args.mcp_config,
            trust_mcp=args.trust_mcp,
        )
        if not args.prompt:
            # Hand over to the interactive CLI (inherits the terminal), which needs the CLI backend.
            cli_dc = dc if dc.backend == "cli" else DeepCode(cwd=args.cwd, model=args.model, backend="cli", plugins=not args.no_plugins)
            assert cli_dc.cli is not None
            cmd = [cli_dc.node, str(cli_dc.cli)] if cli_dc.node else [str(cli_dc.cli)]
            if args.cwd:
                cmd += ["--cwd", cli_dc.cwd]
            if args.model:
                cmd += ["--model", args.model]
            if args.no_plugins:
                cmd += ["--no-plugins"]
            if args.auto_approve:
                cmd += ["--auto-approve"]
            if args.approve_edits:
                cmd += ["--approve-edits"]
            if args.approve_shell:
                cmd += ["--approve-shell"]
            for flag, value in (("--allowed-commands", args.allowed_commands), ("--max-budget-usd", args.max_budget_usd), ("--mcp-config", args.mcp_config)):
                if value is not None:
                    cmd += [flag, str(value)]
            if args.trust_mcp:
                cmd += ["--trust-mcp"]
            if args.json:
                cmd += ["--json"]
            return subprocess.call(cmd)

        if args.stream_json:
            def _emit(ev: StreamEvent) -> None:
                print(json.dumps(ev.raw or {"type": ev.type}, ensure_ascii=False), flush=True)

            result = dc.run(args.prompt, auto_approve=args.auto_approve, on_event=_emit)
            return 0 if result.ok else 1

        result = dc.run(args.prompt, auto_approve=args.auto_approve)
        if args.json:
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
