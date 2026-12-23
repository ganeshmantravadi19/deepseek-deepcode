"""Client for the deepcode CLI (one-shot JSON mode).

Requires Node 24+ on PATH (or ``node=`` / ``DEEPCODE_NODE``) and ``DEEPSEEK_API_KEY``
in the environment (or ``api_key=``). The CLI itself has zero npm dependencies.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional


class DeepCodeError(RuntimeError):
    """A deepcode run failed (CLI error, unreadable output, or agent error with check=True)."""


class DeepCodeNotFoundError(DeepCodeError):
    """The deepcode CLI or Node.js could not be located."""


@dataclass
class RunResult:
    """Result of one deepcode turn (``deepcode -p --json``)."""

    status: str = ""
    text: str = ""
    tools: List[Dict[str, Any]] = field(default_factory=list)
    edits: List[str] = field(default_factory=list)
    usage: Dict[str, Any] = field(default_factory=dict)
    cost_usd: float = 0.0
    model: str = ""
    turns: int = 0
    error: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        """True when the agent finished (or hit the step limit) without an error."""
        return self.status in ("done", "limit")

    @property
    def tool_names(self) -> List[str]:
        return [str(t.get("name", "")) for t in self.tools]


def bundled_cli_path() -> Path:
    """Path to the bundled CLI entry point (``.../node/src/cli.ts``)."""
    return Path(__file__).resolve().parent / "node" / "src" / "cli.ts"


def _find_node(explicit: Optional[str] = None) -> str:
    node = explicit or os.environ.get("DEEPCODE_NODE") or "node"
    resolved = shutil.which(node) or (node if Path(node).is_file() else None)
    if not resolved:
        raise DeepCodeNotFoundError(
            "Node.js 24+ was not found. Install Node 24 (https://nodejs.org) or pass node='/path/to/node'."
        )
    return resolved


def _find_cli(explicit: Optional[str] = None) -> Path:
    candidate = explicit or os.environ.get("DEEPCODE_CLI")
    if candidate:
        p = Path(candidate).expanduser().resolve()
        if not p.is_file():
            raise DeepCodeNotFoundError(f"DEEPCODE_CLI points to a missing file: {p}")
        return p
    bundled = bundled_cli_path()
    if bundled.is_file():
        return bundled
    raise DeepCodeNotFoundError(
        "The bundled deepcode CLI was not found. Reinstall deepseek-deepcode, or set DEEPCODE_CLI to deepcode/src/cli.ts."
    )


class DeepCode:
    """Drive deepcode from Python.

    Parameters
    ----------
    cwd:
        Working directory the agent operates in (defaults to the current directory).
    model:
        Model id sent to DeepSeek (default: the CLI's ``deepseek-flash``).
    api_key:
        DeepSeek API key. When omitted, ``DEEPSEEK_API_KEY`` from the environment is used.
    cli:
        Path to the CLI entry point (default: the bundled ``src/cli.ts`` or ``DEEPCODE_CLI``).
    node:
        Node.js executable (default: ``node`` on PATH or ``DEEPCODE_NODE``).
    plugins:
        Load plugins from ``~/.deepcode/plugins`` and ``<cwd>/.deepcode/plugins`` (default True).
    env:
        Extra environment variables merged over the current process environment.
    timeout:
        Default subprocess timeout in seconds (None = no timeout).

    Example
    -------
    >>> dc = DeepCode(cwd=".")
    >>> res = dc.run("Summarise what this repository does")
    >>> print(res.text)
    """

    def __init__(
        self,
        *,
        cwd: Optional[str] = None,
        model: Optional[str] = None,
        api_key: Optional[str] = None,
        cli: Optional[str] = None,
        node: Optional[str] = None,
        plugins: bool = True,
        env: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
        extra_args: Optional[List[str]] = None,
    ) -> None:
        self.cwd = str(Path(cwd or os.getcwd()).expanduser().resolve())
        self.model = model
        self.api_key = api_key
        self.cli = _find_cli(cli)
        self.node = _find_node(node)
        self.plugins = plugins
        self.env = dict(env or {})
        self.timeout = timeout
        self.extra_args = list(extra_args or [])

    # -- internals ---------------------------------------------------------

    def _build_env(self, api_key: Optional[str]) -> Dict[str, str]:
        env = dict(os.environ)
        env.update({str(k): str(v) for k, v in self.env.items()})
        key = api_key if api_key is not None else self.api_key
        if key:
            env["DEEPSEEK_API_KEY"] = key
        return env

    def _command(self, prompt: str, *, cwd: Optional[str], auto_approve: bool) -> List[str]:
        cmd: List[str] = [
            self.node,
            str(self.cli),
            "-p",
            "--json",
            "--cwd",
            str(Path(cwd).expanduser().resolve()) if cwd else self.cwd,
        ]
        if self.model:
            cmd += ["--model", self.model]
        if auto_approve:
            cmd += ["--auto-approve"]
        if not self.plugins:
            cmd += ["--no-plugins"]
        cmd += self.extra_args
        cmd += ["--", prompt]
        return cmd

    # -- public API --------------------------------------------------------

    def run(
        self,
        prompt: str,
        *,
        auto_approve: bool = False,
        cwd: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: Optional[float] = None,
        check: bool = False,
    ) -> RunResult:
        """Run one prompt and return a :class:`RunResult`.

        Without ``auto_approve=True``, file writes and shell commands are
        refused by the agent (the model is told the user rejected them), so
        only read-only work happens. Pass ``auto_approve=True`` in trusted,
        sandboxed automation where you want the agent to edit files and run
        commands unattended.
        """
        if not prompt or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        cmd = self._command(prompt, cwd=cwd, auto_approve=auto_approve)
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=self._build_env(api_key),
                timeout=timeout if timeout is not None else self.timeout,
                cwd=self.cwd if Path(self.cwd).is_dir() else None,
            )
        except subprocess.TimeoutExpired as exc:
            raise DeepCodeError(f"deepcode timed out after {exc.timeout} s") from exc
        except OSError as exc:
            raise DeepCodeError(f"could not start deepcode: {exc}") from exc

        stdout = (proc.stdout or "").strip()
        if not stdout:
            detail = (proc.stderr or "").strip().splitlines()
            tail = detail[-1] if detail else f"exit code {proc.returncode}"
            raise DeepCodeError(f"deepcode produced no output ({tail})")
        try:
            data = json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise DeepCodeError(
                f"deepcode returned unreadable output (exit {proc.returncode}): {stdout[:300]!r}"
            ) from exc
        if not isinstance(data, dict):
            raise DeepCodeError(f"unexpected deepcode output: {stdout[:300]!r}")

        result = RunResult(
            status=str(data.get("status", "")),
            text=str(data.get("text", "")),
            tools=list(data.get("tools") or []),
            edits=list(data.get("edits") or []),
            usage=dict(data.get("usage") or {}),
            cost_usd=float(data.get("cost_usd") or 0.0),
            model=str(data.get("model", "")),
            turns=int(data.get("turns") or 0),
            error=data.get("error"),
            raw=data,
        )
        if check and result.status == "error":
            raise DeepCodeError(result.error or "deepcode reported an error")
        return result

    def ask(self, prompt: str, **kwargs: Any) -> str:
        """Run one prompt and return only the assistant's final text."""
        return self.run(prompt, **kwargs).text

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"DeepCode(cwd={self.cwd!r}, model={self.model!r}, cli={str(self.cli)!r})"
