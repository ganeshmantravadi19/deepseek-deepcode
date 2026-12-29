"""Client for the deepcode CLI (one-shot JSON mode).

Requires Node 22.18+ on PATH (or ``node=`` / ``DEEPCODE_NODE``) and ``DEEPSEEK_API_KEY``
in the environment (or ``api_key=``). The CLI itself has zero npm dependencies.
"""
from __future__ import annotations

import json
import os
import shutil
import signal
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
        """True only when the agent finished.

        Other values of ``status``: ``incomplete`` (the reply was cut off), ``limit`` (step
        limit reached), ``cancelled`` and ``error``. ``text`` then holds what there is so far.
        """
        return self.status == "done"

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
            "Node.js 22.18+ was not found. Install a current Node.js (https://nodejs.org) or pass node='/path/to/node'."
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
        Load plugins (default True): the user's own from ``~/.deepcode/plugins``, and those in
        ``<cwd>/.deepcode/plugins`` only after ``deepcode plugins trust`` was run there.
    env:
        Extra environment variables merged over the current process environment.
    timeout:
        Default time limit in seconds (None = no limit). When it is reached, deepcode and the
        commands it started are stopped.
    extra_args:
        More options for the CLI, for example ``["--no-color"]``. They are passed on as they
        are: ``--auto-approve`` here allows every write and command.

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
        # Only this object's own settings decide: a value left in the shell must not approve writes.
        env.pop("DEEPCODE_AUTO_APPROVE", None)
        env.update({str(k): str(v) for k, v in self.env.items()})
        key = api_key if api_key is not None else self.api_key
        if key:
            env["DEEPSEEK_API_KEY"] = key
        return env

    def _command(self, *, cwd: Optional[str], auto_approve: bool) -> List[str]:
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
        return cmd

    def _too_old(self) -> str:
        """Explain an old Node.js, which fails on the bundled TypeScript files with a puzzling error."""
        try:
            out = subprocess.run([self.node, "--version"], capture_output=True, text=True, timeout=15).stdout.strip()
            major, minor = (int(part) for part in out.lstrip("v").split(".")[:2])
        except (OSError, ValueError, subprocess.SubprocessError):
            return ""
        # Node runs TypeScript files by default from 22.18 and, in the 23 line, from 23.6.
        if (major, minor) >= (22, 18) and not (major == 23 and minor < 6):
            return ""
        return f"deepcode needs Node.js 22.18 or newer (not 23.0 to 23.5), but {self.node} is {out}. Install a current Node.js (https://nodejs.org) or pass node=."

    @staticmethod
    def _stop(proc: "subprocess.Popen[bytes]") -> None:
        """End deepcode together with the commands it runs."""
        if os.name == "nt":
            taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
            subprocess.run([str(taskkill), "/pid", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
        else:
            proc.send_signal(signal.SIGTERM)  # deepcode then stops its own commands
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:
                pass
        proc.kill()
        proc.communicate()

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
        commands unattended. ``DEEPCODE_AUTO_APPROVE`` in the environment is ignored.

        ``check=True`` raises :class:`DeepCodeError` unless the run finished.
        """
        if not prompt or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        cmd = self._command(cwd=cwd, auto_approve=auto_approve)
        limit = timeout if timeout is not None else self.timeout
        try:
            # The prompt goes through standard input: Windows limits a command line to 32,767 characters.
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=self._build_env(api_key),
                cwd=self.cwd if Path(self.cwd).is_dir() else None,
            )
            try:
                raw_out, raw_err = proc.communicate(prompt.encode("utf-8", "replace"), timeout=limit)
            except subprocess.TimeoutExpired as exc:
                self._stop(proc)
                raise DeepCodeError(f"deepcode timed out after {limit} s") from exc
            except BaseException:
                self._stop(proc)
                raise
        except OSError as exc:
            raise DeepCodeError(f"could not start deepcode: {exc}") from exc

        stdout = raw_out.decode("utf-8", "replace").strip()
        if not stdout:
            old = self._too_old()
            if old:
                raise DeepCodeNotFoundError(old)
            detail = raw_err.decode("utf-8", "replace").strip().splitlines()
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
        if check and not result.ok:
            raise DeepCodeError(result.error or f"deepcode did not finish (status: {result.status or 'unknown'})")
        return result

    def ask(self, prompt: str, **kwargs: Any) -> str:
        """Run one prompt and return only the assistant's final text."""
        return self.run(prompt, **kwargs).text

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"DeepCode(cwd={self.cwd!r}, model={self.model!r}, cli={str(self.cli)!r})"
