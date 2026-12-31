"""Client for deepcode: native Python engine + bundled Node/standalone CLI.

By default (``backend="auto"``), :class:`DeepCode` drives the bundled CLI, which
has every tool, plugins, sessions and the mode for local models. Without a
Node.js that can run it (22.18+, not 23.0 to 23.5), it falls back to the native
Python engine, which has the core coding tools only. ``backend="cli"`` or
``backend="python"`` fixes the choice.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import shutil
import signal
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, Iterator, List, Mapping, Optional, Sequence

from .engine import NativePythonEngine, StreamEvent
from .mcp import normalize_mcp_configs
from .policy import ApprovalPolicy, parse_allowed_commands, resolve_approval_callback
from .telemetry import DeepCodeHooks, TelemetryRecorder
from .tools import normalize_python_tools


class DeepCodeError(RuntimeError):
    """A deepcode run failed (CLI error, unreadable output, or agent error with check=True)."""


class DeepCodeNotFoundError(DeepCodeError):
    """The deepcode CLI or Node.js could not be located."""


class DeepCodeBudgetError(DeepCodeError):
    """The run stopped because estimated cost reached ``max_budget_usd``."""


@dataclass
class RunResult:
    """Result of one deepcode turn."""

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
        """True only when the agent finished cleanly (``status == "done"``)."""
        return self.status == "done"

    @property
    def tool_names(self) -> List[str]:
        return [str(t.get("name", "")) for t in self.tools]

    @classmethod
    def from_payload(cls, data: Mapping[str, Any]) -> "RunResult":
        return cls(
            status=str(data.get("status", "")),
            text=str(data.get("text", "")),
            tools=list(data.get("tools") or []),
            edits=list(data.get("edits") or []),
            usage=dict(data.get("usage") or {}),
            cost_usd=float(data.get("cost_usd") or 0.0),
            model=str(data.get("model", "")),
            turns=int(data.get("turns") or 0),
            error=data.get("error"),
            raw=dict(data),
        )


def bundled_cli_path() -> Path:
    """Path to the bundled Node CLI entry point (``.../node/src/cli.ts``)."""
    return Path(__file__).resolve().parent / "node" / "src" / "cli.ts"


def bundled_binary_path() -> Optional[Path]:
    """Path to a bundled standalone deepcode binary if present (no Node.js needed)."""
    bin_dir = Path(__file__).resolve().parent / "bin"
    candidates = ("deepcode.exe", "deepcode") if os.name == "nt" else ("deepcode",)
    for name in candidates:
        p = bin_dir / name
        if p.is_file():
            return p
    return None


def _is_script_cli(p: Path) -> bool:
    return p.suffix.lower() in (".ts", ".js", ".mjs", ".cjs")


def _find_node(explicit: Optional[str] = None) -> str:
    node = explicit or os.environ.get("DEEPCODE_NODE") or "node"
    resolved = shutil.which(node) or (node if Path(node).is_file() else None)
    if not resolved:
        raise DeepCodeNotFoundError(
            "Node.js 22.18+ was not found. Install a current Node.js (https://nodejs.org), pass node='/path/to/node', "
            "or use backend='python', which needs no Node.js."
        )
    return resolved


def _find_cli(explicit: Optional[str] = None) -> Path:
    candidate = explicit or os.environ.get("DEEPCODE_CLI")
    if candidate:
        p = Path(candidate).expanduser().resolve()
        if not p.is_file():
            raise DeepCodeNotFoundError(f"DEEPCODE_CLI points to a missing file: {p}")
        return p
    binary = bundled_binary_path()
    if binary is not None:
        return binary
    bundled = bundled_cli_path()
    if bundled.is_file():
        return bundled
    raise DeepCodeNotFoundError(
        "The bundled deepcode CLI was not found. Reinstall deepseek-deepcode, or set DEEPCODE_CLI to deepcode/src/cli.ts."
    )


def _node_too_old(node: str) -> str:
    """Explain an old Node.js, which fails on the bundled TypeScript files with a puzzling error."""
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15).stdout.strip()
        major, minor = (int(part) for part in out.lstrip("v").split(".")[:2])
    except (OSError, ValueError, subprocess.SubprocessError):
        return ""
    # Node runs TypeScript files by default from 22.18 and, in the 23 line, from 23.6.
    if (major, minor) >= (22, 18) and not (major == 23 and minor < 6):
        return ""
    return f"deepcode needs Node.js 22.18 or newer (not 23.0 to 23.5), but {node} is {out}. Install a current Node.js (https://nodejs.org), pass node=, or use backend='python'."


def _cli_can_run() -> bool:
    if bundled_binary_path() is not None:
        return True
    node = shutil.which("node")
    return bool(node and bundled_cli_path().is_file() and not _node_too_old(node))


def _run_coro_sync(coro: Any) -> Any:
    """Run an async coroutine from synchronous code, even if an event loop is already running."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    import concurrent.futures

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


class DeepCode:
    """Drive deepcode from Python (sync, async, and real-time streaming).

    ``backend="auto"`` drives the bundled CLI when a suitable Node.js is there
    and the smaller native Python engine otherwise; :attr:`backend` says which.
    """

    def __init__(
        self,
        *,
        cwd: Optional[str] = None,
        model: Optional[str] = None,
        api_key: Optional[str] = None,
        cli: Optional[str] = None,
        node: Optional[str] = None,
        backend: Optional[str] = None,
        plugins: bool = True,
        env: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
        extra_args: Optional[List[str]] = None,
        tools: Optional[Sequence[Any]] = None,
        mcp_servers: Optional[Any] = None,
        trust_mcp: bool = False,
        approve_edits: Optional[bool] = None,
        approve_shell: Optional[bool] = None,
        allowed_commands: Optional[Sequence[str]] = None,
        on_approval: Optional[Callable[..., Any]] = None,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        hooks: Optional[DeepCodeHooks] = None,
        on_event: Optional[Callable[[StreamEvent], Any]] = None,
        tracer: Optional[Any] = None,
    ) -> None:
        self.cwd = str(Path(cwd or os.getcwd()).expanduser().resolve())
        self.model = model
        self.api_key = api_key
        self.plugins = plugins
        self.env = dict(env or {})
        self.timeout = timeout
        self.extra_args = list(extra_args or [])
        self.tools = list(tools or [])
        self.mcp_servers = mcp_servers
        self.trust_mcp = trust_mcp
        self.approve_edits = approve_edits
        self.approve_shell = approve_shell
        self.allowed_commands = list(allowed_commands) if allowed_commands is not None else []
        self.on_approval = on_approval
        self.max_budget_usd = max_budget_usd
        self.max_iterations = max_iterations
        self.hooks = hooks
        self.on_event = on_event
        self.tracer = tracer

        req_backend = (backend or os.environ.get("DEEPCODE_BACKEND") or "auto").strip().lower()
        if req_backend not in ("auto", "python", "cli"):
            raise ValueError(f"Unsupported backend {req_backend!r}; choose 'auto', 'python', or 'cli'.")

        explicit_cli = cli or os.environ.get("DEEPCODE_CLI")
        node_wanted = node or os.environ.get("DEEPCODE_NODE")
        use_cli = req_backend == "cli" or (req_backend == "auto" and bool(explicit_cli or node_wanted or _cli_can_run()))

        self.cli: Optional[Path] = None
        self.node: Optional[str] = None
        if use_cli:
            self.backend = "cli"
            self.cli = _find_cli(cli)
            if _is_script_cli(self.cli):
                self.node = _find_node(node)
        else:
            self.backend = "python"
            bundled = bundled_binary_path() or (bundled_cli_path() if bundled_cli_path().is_file() else None)
            self.cli = bundled

    # -- internals ---------------------------------------------------------

    def _build_env(
        self,
        api_key: Optional[str],
        *,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        traceparent: Optional[str] = None,
    ) -> Dict[str, str]:
        env = dict(os.environ)
        # Only this object's own settings decide: a value left in the shell must not approve writes.
        env.pop("DEEPCODE_AUTO_APPROVE", None)
        env.pop("DEEPCODE_APPROVE_EDITS", None)
        env.pop("DEEPCODE_APPROVE_SHELL", None)
        env.update({str(k): str(v) for k, v in self.env.items()})
        key = api_key if api_key is not None else self.api_key
        if key:
            env["DEEPSEEK_API_KEY"] = key
        budget = max_budget_usd if max_budget_usd is not None else self.max_budget_usd
        if budget is not None:
            env["DEEPCODE_MAX_BUDGET_USD"] = str(budget)
        iters = max_iterations if max_iterations is not None else self.max_iterations
        if iters is not None:
            env["DEEPCODE_MAX_ITERATIONS"] = str(iters)
        if traceparent:
            env["TRACEPARENT"] = traceparent
        return env

    def _resolve_policy(
        self,
        *,
        auto_approve: bool = False,
        approve_edits: Optional[bool] = None,
        approve_shell: Optional[bool] = None,
        allowed_commands: Optional[Sequence[str]] = None,
    ) -> ApprovalPolicy:
        edits = approve_edits if approve_edits is not None else self.approve_edits
        shell = approve_shell if approve_shell is not None else self.approve_shell
        cmds = list(allowed_commands) if allowed_commands is not None else list(self.allowed_commands)
        if not cmds and self.env.get("DEEPCODE_ALLOWED_COMMANDS"):
            cmds = parse_allowed_commands(self.env["DEEPCODE_ALLOWED_COMMANDS"])
        return ApprovalPolicy(
            auto_approve=auto_approve,
            approve_edits=edits,
            approve_shell=shell,
            allowed_commands=cmds,
        )

    def _resolve_hooks(self, on_event: Optional[Callable[[StreamEvent], Any]] = None) -> DeepCodeHooks:
        base = self.hooks or DeepCodeHooks()
        cb = on_event or self.on_event
        if cb is None:
            return base
        prev = base.on_event
        if prev is None:
            return DeepCodeHooks(
                on_turn_start=base.on_turn_start,
                on_turn_end=base.on_turn_end,
                on_thinking_delta=base.on_thinking_delta,
                on_text_delta=base.on_text_delta,
                on_tool_start=base.on_tool_start,
                on_tool_output=base.on_tool_output,
                on_tool_end=base.on_tool_end,
                on_approval=base.on_approval,
                on_budget_limit=base.on_budget_limit,
                on_event=cb,
                on_span=base.on_span,
            )

        async def _both(ev: StreamEvent) -> None:
            r1 = prev(ev)
            if inspect.isawaitable(r1):
                await r1
            r2 = cb(ev)
            if inspect.isawaitable(r2):
                await r2

        return DeepCodeHooks(
            on_turn_start=base.on_turn_start,
            on_turn_end=base.on_turn_end,
            on_thinking_delta=base.on_thinking_delta,
            on_text_delta=base.on_text_delta,
            on_tool_start=base.on_tool_start,
            on_tool_output=base.on_tool_output,
            on_tool_end=base.on_tool_end,
            on_approval=base.on_approval,
            on_budget_limit=base.on_budget_limit,
            on_event=_both,
            on_span=base.on_span,
        )

    def _command(
        self,
        *,
        cwd: Optional[str],
        policy: ApprovalPolicy,
        stream_json: bool = False,
        rpc_stdio: bool = False,
        max_budget_usd: Optional[float] = None,
        trust_mcp: bool = False,
    ) -> List[str]:
        assert self.cli is not None
        cmd: List[str] = [self.node, str(self.cli)] if self.node else [str(self.cli)]
        if rpc_stdio:
            cmd += ["-p", "--stream-json", "--rpc-stdio"]
        elif stream_json:
            cmd += ["-p", "--stream-json"]
        else:
            cmd += ["-p", "--json"]
        cmd += ["--cwd", str(Path(cwd).expanduser().resolve()) if cwd else self.cwd]
        if self.model:
            cmd += ["--model", self.model]
        if policy.auto_approve:
            cmd += ["--auto-approve"]
        if policy.approve_edits is True:
            cmd += ["--approve-edits"]
        elif policy.approve_edits is False:
            cmd += ["--no-approve-edits"]
        if policy.approve_shell is True:
            cmd += ["--approve-shell"]
        elif policy.approve_shell is False:
            cmd += ["--no-approve-shell"]
        if policy.allowed_commands:
            cmd += ["--allowed-commands", json.dumps(policy.allowed_commands)]
        budget = max_budget_usd if max_budget_usd is not None else self.max_budget_usd
        if budget is not None:
            cmd += ["--max-budget-usd", str(budget)]
        if trust_mcp or self.trust_mcp:
            cmd += ["--trust-mcp"]
        if not self.plugins:
            cmd += ["--no-plugins"]
        cmd += self.extra_args
        return cmd

    def _too_old(self) -> str:
        if not self.node:
            return ""
        return _node_too_old(self.node)

    @staticmethod
    def _stop(proc: "subprocess.Popen[bytes]") -> None:
        if os.name == "nt":
            taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
            subprocess.run([str(taskkill), "/pid", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
        else:
            try:
                proc.send_signal(signal.SIGTERM)
                proc.wait(5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.communicate()
        except Exception:
            pass

    @staticmethod
    async def _stop_async(proc: "asyncio.subprocess.Process") -> None:
        if proc.returncode is not None:
            return
        if os.name == "nt":
            taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
            subprocess.run([str(taskkill), "/pid", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
        else:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            except Exception:
                pass
        if proc.returncode is None:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass

    @staticmethod
    def _check_result(result: RunResult, check: bool) -> RunResult:
        if check and not result.ok:
            if result.status == "budget_exceeded":
                raise DeepCodeBudgetError(result.error or "deepcode stopped at max_budget_usd")
            raise DeepCodeError(result.error or f"deepcode did not finish (status: {result.status or 'unknown'})")
        return result

    # -- async streaming & execution ---------------------------------------

    async def _stream_cli(
        self,
        prompt: str,
        *,
        cwd: Optional[str],
        api_key: Optional[str],
        policy: ApprovalPolicy,
        on_approval: Optional[Callable[..., Any]],
        tools: Sequence[Any],
        mcp_servers: Any,
        trust_mcp: bool,
        max_budget_usd: Optional[float],
        max_iterations: Optional[int],
        timeout: Optional[float],
        hooks: DeepCodeHooks,
    ) -> AsyncIterator[StreamEvent]:
        run_cwd = Path(cwd).expanduser().resolve() if cwd else Path(self.cwd)
        py_tools = {t.name: t for t in normalize_python_tools(tools)}
        mcp_specs, _ = normalize_mcp_configs(mcp_servers, run_cwd, self.env, trust_mcp=trust_mcp, discover_files=False)
        use_rpc = bool(py_tools or on_approval is not None or mcp_specs)

        telemetry = TelemetryRecorder(tracer=self.tracer, on_span=hooks.on_span, env=self.env)
        root_span = telemetry.start_span(
            "deepcode.run",
            {
                "gen_ai.system": "deepseek",
                "gen_ai.request.model": self.model or self.env.get("DEEPCODE_MODEL") or "deepseek-flash",
                "deepcode.cwd": str(run_cwd),
                "deepcode.backend": "cli",
            },
        )
        cmd = self._command(
            cwd=str(run_cwd),
            policy=policy,
            stream_json=True,
            rpc_stdio=use_rpc,
            max_budget_usd=max_budget_usd,
            trust_mcp=trust_mcp,
        )
        env = self._build_env(
            api_key,
            max_budget_usd=max_budget_usd,
            max_iterations=max_iterations,
            traceparent=telemetry.traceparent(root_span.record.span_id),
        )
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
            cwd=str(run_cwd) if run_cwd.is_dir() else None,
        )
        assert proc.stdin is not None and proc.stdout is not None
        open_tool_spans: Dict[str, Any] = {}
        final_status = "error"
        final_error: Optional[str] = None
        deadline = (asyncio.get_running_loop().time() + timeout) if timeout is not None else None

        try:
            if use_rpc:
                start_msg: Dict[str, Any] = {
                    "type": "start",
                    "prompt": prompt,
                    "tools": [t.to_rpc_spec() for t in py_tools.values()],
                    "mcp_servers": [s.to_cli_dict() for s in mcp_specs],
                    "policy": policy.to_rpc_dict(),
                    "has_approval_callback": on_approval is not None,
                }
                budget = max_budget_usd if max_budget_usd is not None else self.max_budget_usd
                if budget is not None:
                    start_msg["max_budget_usd"] = budget
                proc.stdin.write((json.dumps(start_msg) + "\n").encode("utf-8"))
                await proc.stdin.drain()
            else:
                proc.stdin.write(prompt.encode("utf-8", "replace"))
                await proc.stdin.drain()
                proc.stdin.close()

            saw_complete = False
            while True:
                remaining = None
                if deadline is not None:
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        await self._stop_async(proc)
                        raise DeepCodeError(f"deepcode timed out after {timeout} s")
                try:
                    raw_line = await (asyncio.wait_for(proc.stdout.readline(), timeout=remaining) if remaining is not None else proc.stdout.readline())
                except asyncio.TimeoutError as exc:
                    await self._stop_async(proc)
                    raise DeepCodeError(f"deepcode timed out after {timeout} s") from exc
                if not raw_line:
                    break
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(data, dict):
                    continue

                # Handle bidirectional JSON-RPC callbacks from the CLI
                if data.get("type") == "rpc_request":
                    rpc_id = str(data.get("id", ""))
                    method = str(data.get("method", ""))
                    params = data.get("params") if isinstance(data.get("params"), dict) else {}
                    resp_payload: Dict[str, Any] = {"type": "rpc_response", "id": rpc_id}
                    try:
                        if method == "tool_call":
                            tname = str(params.get("name", ""))
                            targs = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
                            tdef = py_tools.get(tname)
                            if tdef is None:
                                resp_payload["error"] = f"Unknown Python callback tool: {tname}"
                            else:
                                tres = await tdef.execute(targs)
                                resp_payload["result"] = {"content": tres.content, "display": tres.display, "ok": tres.ok}
                        elif method == "approve":
                            if on_approval is None:
                                resp_payload["result"] = {"decision": "no"}
                            else:
                                dec = await resolve_approval_callback(
                                    on_approval,
                                    str(params.get("tool", "")),
                                    params.get("arguments") if isinstance(params.get("arguments"), dict) else {},
                                    {"summary": params.get("summary"), "preview": params.get("preview")},
                                )
                                resp_payload["result"] = dec
                        else:
                            resp_payload["error"] = f"Unknown RPC method: {method}"
                    except Exception as exc:
                        resp_payload["error"] = str(exc)
                    proc.stdin.write((json.dumps(resp_payload) + "\n").encode("utf-8"))
                    await proc.stdin.drain()
                    continue

                # Support legacy single-JSON-object scripts if they emit status without type
                if "type" not in data and "status" in data:
                    data = {"type": "turn_complete", **data}

                ev = StreamEvent.from_dict(data)
                if ev.type == "tool_start":
                    open_tool_spans[ev.call_id] = telemetry.start_span(
                        "gen_ai.execute_tool",
                        {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": ev.name, "gen_ai.tool.call.id": ev.call_id},
                        parent_span_id=root_span.record.span_id,
                    )
                elif ev.type == "tool_end":
                    sp = open_tool_spans.pop(ev.call_id, None)
                    if sp is not None:
                        telemetry.end_span(sp, {"deepcode.tool.ok": bool(ev.ok), "deepcode.tool.duration_ms": ev.duration_ms or 0}, error=None if ev.ok else (ev.display or "tool error"))
                elif ev.type == "step_complete":
                    sp = telemetry.start_span(
                        "gen_ai.chat",
                        {"gen_ai.operation.name": "chat", "gen_ai.system": "deepseek", "deepcode.iteration": ev.iteration},
                        parent_span_id=root_span.record.span_id,
                        kind="CLIENT",
                    )
                    telemetry.end_span(sp, {
                        "gen_ai.response.finish_reason": ev.finish_reason or "stop",
                        "gen_ai.usage.input_tokens": ev.usage.get("prompt_tokens", 0),
                        "gen_ai.usage.output_tokens": ev.usage.get("completion_tokens", 0),
                        "deepcode.cost_usd": ev.cost_usd,
                    })
                elif ev.type == "turn_complete":
                    saw_complete = True
                    ev.run_result = RunResult.from_payload(data)
                    final_status = ev.run_result.status
                    final_error = ev.run_result.error

                if hooks.on_event is not None:
                    r = hooks.on_event(ev)
                    if inspect.isawaitable(r):
                        await r
                yield ev

            await proc.wait()
            if not saw_complete:
                err_bytes = await proc.stderr.read() if proc.stderr else b""
                detail = err_bytes.decode("utf-8", errors="replace").strip().splitlines()
                tail = detail[-1] if detail else f"exit code {proc.returncode}"
                raise DeepCodeError(f"deepcode produced no turn_complete event ({tail})")
        finally:
            await self._stop_async(proc)
            for sp in open_tool_spans.values():
                telemetry.end_span(sp, error="cancelled")
            telemetry.end_span(root_span, {"deepcode.status": final_status}, error=None if final_status == "done" else (final_error or final_status))
            telemetry.flush()

    async def stream(
        self,
        prompt: str,
        *,
        auto_approve: bool = False,
        approve_edits: Optional[bool] = None,
        approve_shell: Optional[bool] = None,
        allowed_commands: Optional[Sequence[str]] = None,
        on_approval: Optional[Callable[..., Any]] = None,
        tools: Optional[Sequence[Any]] = None,
        mcp_servers: Optional[Any] = None,
        trust_mcp: Optional[bool] = None,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        cwd: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: Optional[float] = None,
        on_event: Optional[Callable[[StreamEvent], Any]] = None,
    ) -> AsyncIterator[StreamEvent]:
        """Stream real-time :class:`StreamEvent` objects as the agent thinks, calls tools, and replies."""
        if not prompt or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        policy = self._resolve_policy(
            auto_approve=auto_approve,
            approve_edits=approve_edits,
            approve_shell=approve_shell,
            allowed_commands=allowed_commands,
        )
        eff_approval = on_approval if on_approval is not None else self.on_approval
        eff_tools = list(self.tools) + list(tools or [])
        eff_mcp = mcp_servers if mcp_servers is not None else self.mcp_servers
        eff_trust_mcp = self.trust_mcp if trust_mcp is None else trust_mcp
        eff_timeout = timeout if timeout is not None else self.timeout
        eff_hooks = self._resolve_hooks(on_event)

        if self.backend == "cli":
            async for ev in self._stream_cli(
                prompt,
                cwd=cwd,
                api_key=api_key,
                policy=policy,
                on_approval=eff_approval,
                tools=eff_tools,
                mcp_servers=eff_mcp,
                trust_mcp=eff_trust_mcp,
                max_budget_usd=max_budget_usd,
                max_iterations=max_iterations,
                timeout=eff_timeout,
                hooks=eff_hooks,
            ):
                yield ev
            return

        run_cwd = Path(cwd).expanduser().resolve() if cwd else Path(self.cwd)
        env = self._build_env(api_key, max_budget_usd=max_budget_usd, max_iterations=max_iterations)
        engine = NativePythonEngine(run_cwd, env)
        gen = engine.stream(
            prompt,
            model=self.model,
            api_key=api_key if api_key is not None else self.api_key,
            policy=policy,
            on_approval=eff_approval,
            tools=eff_tools,
            mcp_servers=eff_mcp,
            trust_mcp=eff_trust_mcp,
            max_budget_usd=max_budget_usd if max_budget_usd is not None else self.max_budget_usd,
            max_iterations=max_iterations if max_iterations is not None else self.max_iterations,
            hooks=eff_hooks,
            tracer=self.tracer,
            result_factory=RunResult.from_payload,
        )
        deadline = (asyncio.get_running_loop().time() + eff_timeout) if eff_timeout is not None else None
        try:
            while True:
                remaining = (deadline - asyncio.get_running_loop().time()) if deadline is not None else None
                if remaining is not None and remaining <= 0:
                    raise DeepCodeError(f"deepcode timed out after {eff_timeout} s")
                try:
                    ev = await (asyncio.wait_for(gen.__anext__(), timeout=remaining) if remaining is not None else gen.__anext__())
                except StopAsyncIteration:
                    break
                except asyncio.TimeoutError as exc:
                    raise DeepCodeError(f"deepcode timed out after {eff_timeout} s") from exc
                yield ev
        finally:
            await gen.aclose()

    async def arun(
        self,
        prompt: str,
        *,
        auto_approve: bool = False,
        approve_edits: Optional[bool] = None,
        approve_shell: Optional[bool] = None,
        allowed_commands: Optional[Sequence[str]] = None,
        on_approval: Optional[Callable[..., Any]] = None,
        tools: Optional[Sequence[Any]] = None,
        mcp_servers: Optional[Any] = None,
        trust_mcp: Optional[bool] = None,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        cwd: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: Optional[float] = None,
        on_event: Optional[Callable[[StreamEvent], Any]] = None,
        check: bool = False,
    ) -> RunResult:
        """Asynchronously run one prompt and return a :class:`RunResult`."""
        final_res: Optional[RunResult] = None
        async for ev in self.stream(
            prompt,
            auto_approve=auto_approve,
            approve_edits=approve_edits,
            approve_shell=approve_shell,
            allowed_commands=allowed_commands,
            on_approval=on_approval,
            tools=tools,
            mcp_servers=mcp_servers,
            trust_mcp=trust_mcp,
            max_budget_usd=max_budget_usd,
            max_iterations=max_iterations,
            cwd=cwd,
            api_key=api_key,
            timeout=timeout,
            on_event=on_event,
        ):
            if ev.type == "turn_complete" and isinstance(ev.run_result, RunResult):
                final_res = ev.run_result
        if final_res is None:
            raise DeepCodeError("deepcode stream ended without a turn_complete event")
        return self._check_result(final_res, check)

    async def aask(self, prompt: str, **kwargs: Any) -> str:
        """Asynchronously run one prompt and return only the final assistant text."""
        return (await self.arun(prompt, **kwargs)).text

    # -- synchronous API ---------------------------------------------------

    def stream_sync(self, prompt: str, **kwargs: Any) -> Iterator[StreamEvent]:
        """Synchronously iterate over :class:`StreamEvent`s."""
        events: List[StreamEvent] = []

        async def _collect() -> None:
            async for ev in self.stream(prompt, **kwargs):
                events.append(ev)

        _run_coro_sync(_collect())
        return iter(events)

    def _run_cli_classic(
        self,
        prompt: str,
        *,
        policy: ApprovalPolicy,
        cwd: Optional[str],
        api_key: Optional[str],
        timeout: Optional[float],
        max_budget_usd: Optional[float],
        max_iterations: Optional[int],
        trust_mcp: bool,
        check: bool,
    ) -> RunResult:
        cmd = self._command(
            cwd=cwd,
            policy=policy,
            stream_json=False,
            rpc_stdio=False,
            max_budget_usd=max_budget_usd,
            trust_mcp=trust_mcp,
        )
        limit = timeout if timeout is not None else self.timeout
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=self._build_env(api_key, max_budget_usd=max_budget_usd, max_iterations=max_iterations),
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

        return self._check_result(RunResult.from_payload(data), check)

    def run(
        self,
        prompt: str,
        *,
        auto_approve: bool = False,
        approve_edits: Optional[bool] = None,
        approve_shell: Optional[bool] = None,
        allowed_commands: Optional[Sequence[str]] = None,
        on_approval: Optional[Callable[..., Any]] = None,
        tools: Optional[Sequence[Any]] = None,
        mcp_servers: Optional[Any] = None,
        trust_mcp: Optional[bool] = None,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        cwd: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: Optional[float] = None,
        on_event: Optional[Callable[[StreamEvent], Any]] = None,
        check: bool = False,
    ) -> RunResult:
        """Run one prompt synchronously and return a :class:`RunResult`."""
        if not prompt or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        eff_approval = on_approval if on_approval is not None else self.on_approval
        eff_tools = list(self.tools) + list(tools or [])
        eff_mcp = mcp_servers if mcp_servers is not None else self.mcp_servers
        eff_event = on_event or self.on_event
        needs_stream_or_rpc = bool(eff_approval is not None or eff_tools or eff_mcp or eff_event is not None or self.hooks is not None)

        if self.backend == "cli" and not needs_stream_or_rpc:
            policy = self._resolve_policy(
                auto_approve=auto_approve,
                approve_edits=approve_edits,
                approve_shell=approve_shell,
                allowed_commands=allowed_commands,
            )
            return self._run_cli_classic(
                prompt,
                policy=policy,
                cwd=cwd,
                api_key=api_key,
                timeout=timeout,
                max_budget_usd=max_budget_usd,
                max_iterations=max_iterations,
                trust_mcp=self.trust_mcp if trust_mcp is None else trust_mcp,
                check=check,
            )

        return _run_coro_sync(
            self.arun(
                prompt,
                auto_approve=auto_approve,
                approve_edits=approve_edits,
                approve_shell=approve_shell,
                allowed_commands=allowed_commands,
                on_approval=on_approval,
                tools=tools,
                mcp_servers=mcp_servers,
                trust_mcp=trust_mcp,
                max_budget_usd=max_budget_usd,
                max_iterations=max_iterations,
                cwd=cwd,
                api_key=api_key,
                timeout=timeout,
                on_event=on_event,
                check=check,
            )
        )

    def ask(self, prompt: str, **kwargs: Any) -> str:
        """Run one prompt and return only the assistant's final text."""
        return self.run(prompt, **kwargs).text

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return f"DeepCode(cwd={self.cwd!r}, model={self.model!r}, backend={self.backend!r})"
