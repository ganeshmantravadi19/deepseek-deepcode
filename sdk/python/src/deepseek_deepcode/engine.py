"""Zero-dependency Native Python Engine for deepcode (async SSE + tool loop).

Eliminates the external Node.js 24 runtime requirement for Python users.
Automatically uses ``httpx`` when installed, or falls back to Python's stdlib
HTTP client with non-blocking queue-based SSE streaming.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, List, Mapping, Optional, Sequence, Set, Tuple

from .mcp import McpClientManager, McpServerConfig, normalize_mcp_configs
from .policy import SENDS_OUT, ApprovalPolicy, command_names_secret, evaluate_approval_policy, resolve_approval_callback, secret_file_in
from .telemetry import DeepCodeHooks, TelemetryRecorder
from .tools import (
    TaskStore,
    ToolDefinition,
    ToolResult,
    build_builtin_tools,
    load_deepcode_instructions,
    normalize_python_tools,
)

try:  # Optional httpx acceleration when installed
    import httpx as _httpx  # type: ignore[import-not-found]
except ImportError:
    _httpx = None


@dataclass
class StreamEvent:
    """One real-time event emitted by :meth:`DeepCode.stream`."""

    type: str
    delta: str = ""
    name: str = ""
    call_id: str = ""
    arguments: Optional[Dict[str, Any]] = None
    ok: Optional[bool] = None
    display: Optional[str] = None
    result: Optional[str] = None
    chunk: str = ""
    iteration: int = 0
    finish_reason: Optional[str] = None
    status: Optional[str] = None
    text: str = ""
    tools: List[Dict[str, Any]] = field(default_factory=list)
    edits: List[str] = field(default_factory=list)
    turns: int = 0
    usage: Dict[str, Any] = field(default_factory=dict)
    cost_usd: float = 0.0
    model: str = ""
    error: Optional[str] = None
    warnings: List[str] = field(default_factory=list)
    duration_ms: Optional[int] = None
    raw: Dict[str, Any] = field(default_factory=dict)
    run_result: Optional[Any] = None

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "StreamEvent":
        return cls(
            type=str(data.get("type", "")),
            delta=str(data.get("delta", "")),
            name=str(data.get("name", "")),
            call_id=str(data.get("call_id", "")),
            arguments=data.get("arguments") if isinstance(data.get("arguments"), dict) else None,
            ok=data.get("ok") if isinstance(data.get("ok"), bool) else None,
            display=data.get("display"),
            result=data.get("result"),
            chunk=str(data.get("chunk", "")),
            iteration=int(data.get("iteration") or 0),
            finish_reason=data.get("finish_reason"),
            status=data.get("status"),
            text=str(data.get("text", "")),
            tools=list(data.get("tools") or []),
            edits=list(data.get("edits") or []),
            turns=int(data.get("turns") or 0),
            usage=dict(data.get("usage") or {}),
            cost_usd=float(data.get("cost_usd") or 0.0),
            model=str(data.get("model", "")),
            error=data.get("error"),
            warnings=list(data.get("warnings") or []),
            duration_ms=int(data["duration_ms"]) if isinstance(data.get("duration_ms"), (int, float)) else None,
            raw=dict(data),
        )


def _num_env(env: Mapping[str, str], key: str, default: float) -> float:
    raw = env.get(key)
    if raw is None or not str(raw).strip():
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _parse_usage(raw: Any) -> Dict[str, int]:
    if not isinstance(raw, Mapping):
        return {}
    prompt = int(raw.get("prompt_tokens") or 0)
    completion = int(raw.get("completion_tokens") or 0)
    cache_hit = int(raw.get("prompt_cache_hit_tokens") or 0)
    cache_miss = int(raw.get("prompt_cache_miss_tokens") or 0)
    pcd = raw.get("prompt_tokens_details")
    if isinstance(pcd, Mapping) and cache_hit == 0:
        cache_hit = int(pcd.get("cached_tokens") or 0)
    if cache_hit == 0 and cache_miss == 0:
        cache_miss = prompt
    elif cache_miss == 0:
        cache_miss = max(0, prompt - cache_hit)
    reasoning = int(raw.get("reasoning_tokens") or 0)
    ctd = raw.get("completion_tokens_details")
    if isinstance(ctd, Mapping) and reasoning == 0:
        reasoning = int(ctd.get("reasoning_tokens") or 0)
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "reasoning_tokens": reasoning,
        "cache_hit_tokens": cache_hit,
        "cache_miss_tokens": cache_miss,
    }


def _add_usage(a: Dict[str, int], b: Mapping[str, int]) -> Dict[str, int]:
    return {
        "prompt_tokens": a["prompt_tokens"] + int(b.get("prompt_tokens", 0)),
        "completion_tokens": a["completion_tokens"] + int(b.get("completion_tokens", 0)),
        "reasoning_tokens": a["reasoning_tokens"] + int(b.get("reasoning_tokens", 0)),
        "cache_hit_tokens": a["cache_hit_tokens"] + int(b.get("cache_hit_tokens", 0)),
        "cache_miss_tokens": a["cache_miss_tokens"] + int(b.get("cache_miss_tokens", 0)),
    }


def _cost_usd(usage: Mapping[str, int], prices: Tuple[float, float, float]) -> float:
    p_in, p_cache, p_out = prices
    return (
        usage.get("cache_miss_tokens", 0) * p_in
        + usage.get("cache_hit_tokens", 0) * p_cache
        + usage.get("completion_tokens", 0) * p_out
    ) / 1_000_000.0


def _serialize_messages(messages: Sequence[Dict[str, Any]], keep_reasoning: bool) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for m in messages:
        row: Dict[str, Any] = {"role": m["role"], "content": m.get("content")}
        if m["role"] == "assistant":
            if m.get("tool_calls"):
                row["tool_calls"] = m["tool_calls"]
            if keep_reasoning and m.get("reasoning_content"):
                row["reasoning_content"] = m["reasoning_content"]
        if m["role"] == "tool" and m.get("tool_call_id"):
            row["tool_call_id"] = m["tool_call_id"]
        out.append(row)
    return out


class _LlmStreamError(RuntimeError):
    def __init__(self, message: str, status: Optional[int] = None, retryable: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.retryable = retryable


async def _iter_sse_lines(
    url: str,
    headers: Dict[str, str],
    body: Dict[str, Any],
    timeout_s: float,
    abort_event: threading.Event,
) -> AsyncIterator[str]:
    """Stream SSE lines asynchronously via httpx (if installed) or stdlib urllib."""
    if _httpx is not None:
        async with _httpx.AsyncClient(timeout=_httpx.Timeout(timeout_s, connect=30.0)) as client:
            try:
                async with client.stream("POST", url, headers=headers, json=body) as resp:
                    if resp.status_code >= 400:
                        raw = (await resp.aread()).decode("utf-8", errors="replace")
                        raise _LlmStreamError(
                            f"DeepSeek API error {resp.status_code}: {raw[:300]}",
                            status=resp.status_code,
                            retryable=resp.status_code == 429 or resp.status_code >= 500,
                        )
                    async for line in resp.aiter_lines():
                        if abort_event.is_set():
                            return
                        yield line
            except _LlmStreamError:
                raise
            except Exception as exc:
                raise _LlmStreamError(f"Could not reach the DeepSeek API ({exc}).", retryable=True) from exc
        return

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[Tuple[str, Any]] = asyncio.Queue()
    payload_bytes = json.dumps(body).encode("utf-8")
    # Ends this one request; abort_event is for the whole turn, which goes on with the next request.
    closed = threading.Event()

    def _worker() -> None:
        req = urllib.request.Request(url, data=payload_bytes, headers=headers, method="POST")
        try:
            host = (urllib.parse.urlparse(url).hostname or "").lower()
            if host in ("localhost", "::1") or host.startswith("127."):
                # Never send loopback traffic through an HTTP(S)_PROXY.
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            else:
                opener = urllib.request.build_opener()
            with opener.open(req, timeout=timeout_s) as resp:
                while not (closed.is_set() or abort_event.is_set()):
                    raw_line = resp.readline()
                    if not raw_line:
                        break
                    loop.call_soon_threadsafe(queue.put_nowait, ("line", raw_line.decode("utf-8", errors="replace")))
            loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            loop.call_soon_threadsafe(
                queue.put_nowait,
                (
                    "error",
                    _LlmStreamError(
                        f"DeepSeek API error {exc.code}: {err_body[:300]}",
                        status=exc.code,
                        retryable=exc.code == 429 or exc.code >= 500,
                    ),
                ),
            )
        except Exception as exc:
            loop.call_soon_threadsafe(
                queue.put_nowait,
                ("error", _LlmStreamError(f"Could not reach the DeepSeek API ({exc}).", retryable=True)),
            )

    thread = threading.Thread(target=_worker, daemon=True)
    thread.start()
    try:
        while True:
            kind, item = await queue.get()
            if kind == "line":
                yield item
            elif kind == "error":
                raise item
            else:
                break
    finally:
        closed.set()


async def _call_hook(fn: Optional[Callable[..., Any]], *args: Any) -> None:
    if fn is None:
        return
    try:
        res = fn(*args)
        if inspect.isawaitable(res):
            await res
    except Exception:
        pass


class NativePythonEngine:
    """In-process Python agent loop with streaming SSE, Python tools, MCP, scoped approvals, OTel, and budget caps."""

    def __init__(self, cwd: Path, env: Mapping[str, str]) -> None:
        self.cwd = cwd
        self.env = dict(env)

    def _build_system_prompt(self, instructions: str, memory_block: str) -> str:
        parts = [
            "You are deepcode, a coding agent working on the user's machine.\n\n"
            f"Environment:\n- Working directory: {self.cwd}\n"
            f"- Date: {time.strftime('%Y-%m-%d')}\n"
            "- Approval: read-only tools run automatically; writes and shell commands follow the active approval policy.\n"
            "- Read files before editing them. Reply concisely in Markdown."
        ]
        if instructions:
            parts.append(instructions)
        if memory_block:
            parts.append(memory_block)
        return "\n\n".join(parts)

    async def stream(
        self,
        prompt: str,
        *,
        model: Optional[str] = None,
        api_key: Optional[str] = None,
        policy: Optional[ApprovalPolicy] = None,
        on_approval: Optional[Callable[..., Any]] = None,
        tools: Optional[Sequence[Any]] = None,
        mcp_servers: Optional[Any] = None,
        trust_mcp: bool = False,
        max_budget_usd: Optional[float] = None,
        max_iterations: Optional[int] = None,
        hooks: Optional[DeepCodeHooks] = None,
        tracer: Optional[Any] = None,
        result_factory: Optional[Callable[[Dict[str, Any]], Any]] = None,
    ) -> AsyncIterator[StreamEvent]:
        env = dict(self.env)
        fm_meta, instructions = load_deepcode_instructions(self.cwd, env)
        for fm_key, env_key in (
            ("model", "DEEPCODE_MODEL"),
            ("thinking", "DEEPCODE_THINKING"),
            ("reasoning_effort", "DEEPCODE_REASONING_EFFORT"),
            ("max_tokens", "DEEPCODE_MAX_TOKENS"),
            ("max_iterations", "DEEPCODE_MAX_ITERATIONS"),
            ("max_budget_usd", "DEEPCODE_MAX_BUDGET_USD"),
        ):
            if fm_key in fm_meta and not env.get(env_key):
                env[env_key] = fm_meta[fm_key]

        resolved_key = (api_key if api_key is not None else env.get("DEEPSEEK_API_KEY") or "").strip()
        resolved_model = (model or env.get("DEEPCODE_MODEL") or "deepseek-flash").strip()
        api_url = (env.get("DEEPCODE_API_URL") or env.get("DEEPSEEK_API_URL") or "https://api.deepseek.com/chat/completions").strip()
        thinking = env.get("DEEPCODE_THINKING", "enabled").strip() != "disabled"
        reasoning_effort = env.get("DEEPCODE_REASONING_EFFORT", "low").strip()
        max_tokens = max(256, int(_num_env(env, "DEEPCODE_MAX_TOKENS", 16000)))
        max_iter = max(1, int(max_iterations if max_iterations is not None else _num_env(env, "DEEPCODE_MAX_ITERATIONS", 30)))
        budget_env = _num_env(env, "DEEPCODE_MAX_BUDGET_USD", 0.0)
        budget_limit = max_budget_usd if max_budget_usd is not None else (budget_env if budget_env > 0 else None)
        idle_timeout_s = max(5.0, _num_env(env, "DEEPCODE_TIMEOUT", 120.0))
        prices = (
            _num_env(env, "DEEPCODE_PRICE_INPUT", 0.28),
            _num_env(env, "DEEPCODE_PRICE_CACHE_INPUT", 0.028),
            _num_env(env, "DEEPCODE_PRICE_OUTPUT", 0.42),
        )

        active_policy = policy or ApprovalPolicy()
        active_hooks = hooks or DeepCodeHooks()
        telemetry = TelemetryRecorder(tracer=tracer, on_span=active_hooks.on_span, env=env)
        usage = {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "reasoning_tokens": 0,
            "cache_hit_tokens": 0,
            "cache_miss_tokens": 0,
        }
        tool_records: List[Dict[str, Any]] = []
        edits: Dict[str, Tuple[Optional[str], str]] = {}
        warnings: List[str] = []
        session_allow: Set[str] = set()
        secret_read = False
        task_store = TaskStore(self.cwd)
        task_store.start_request(prompt)
        mcp_manager = McpClientManager()
        abort_event = threading.Event()

        def _make_complete(status: str, text: str, error: Optional[str] = None, finish_reason: Optional[str] = None) -> StreamEvent:
            cost = round(_cost_usd(usage, prices), 6)
            rel_edits: List[str] = []
            root = self.cwd.resolve()
            for abs_str in edits.keys():
                try:
                    rel_edits.append(Path(abs_str).resolve().relative_to(root).as_posix())
                except ValueError:
                    rel_edits.append(abs_str)
            payload: Dict[str, Any] = {
                "type": "turn_complete",
                "status": status,
                "error": error,
                "finish_reason": finish_reason,
                "warnings": warnings or None,
                "text": text.strip(),
                "tools": tool_records,
                "edits": rel_edits,
                "turns": 1,
                "usage": dict(usage),
                "cost_usd": cost,
                "model": resolved_model,
            }
            ev = StreamEvent.from_dict(payload)
            if result_factory is not None:
                ev.run_result = result_factory(payload)
            return ev

        if not resolved_key:
            ev = _make_complete("error", "", error="DEEPSEEK_API_KEY is not set")
            await _call_hook(active_hooks.on_event, ev)
            yield ev
            return

        root_span = telemetry.start_span(
            "deepcode.run",
            {
                "gen_ai.system": "deepseek",
                "gen_ai.request.model": resolved_model,
                "deepcode.cwd": str(self.cwd),
                "deepcode.backend": "python",
                "deepcode.max_iterations": max_iter,
                **({"deepcode.max_budget_usd": budget_limit} if budget_limit is not None else {}),
            },
        )
        await _call_hook(active_hooks.on_turn_start, {"prompt": prompt, "model": resolved_model})

        final_status = "error"
        final_error: Optional[str] = None
        final_text = ""

        try:
            # Register built-ins + Python tools + MCP tools
            registry = build_builtin_tools(self.cwd, task_store, edits, env)
            for ptool in normalize_python_tools(tools):
                registry[ptool.name] = ptool

            mcp_specs, mcp_warnings = normalize_mcp_configs(mcp_servers, self.cwd, env, trust_mcp=trust_mcp)
            warnings.extend(mcp_warnings)
            if mcp_specs:
                mcp_tools, conn_warnings = await mcp_manager.connect_all(mcp_specs, self.cwd, env, set(registry.keys()))
                warnings.extend(conn_warnings)
                for mt in mcp_tools:
                    registry[mt.name] = mt

            tool_specs = [t.to_openai_spec() for t in registry.values()]
            messages: List[Dict[str, Any]] = [{"role": "user", "content": prompt}]
            body_flags = {"stream_options": True, "reasoning_content": True, "reasoning_effort": True, "thinking": True}

            for iteration in range(max_iter):
                pre_cost = _cost_usd(usage, prices)
                if budget_limit is not None and pre_cost >= budget_limit:
                    final_status = "budget_exceeded"
                    final_error = f"Stopped at ${pre_cost:.6f} because max_budget_usd (${budget_limit}) was reached (DEEPCODE_MAX_BUDGET_USD)."
                    await _call_hook(active_hooks.on_budget_limit, pre_cost, budget_limit)
                    ev = _make_complete(final_status, final_text, error=final_error)
                    await _call_hook(active_hooks.on_event, ev)
                    yield ev
                    return

                edited_rel = [Path(p).name for p in edits.keys()]
                sys_prompt = self._build_system_prompt(instructions, task_store.memory_block(edited_rel))
                step_t0 = time.monotonic()
                llm_span = telemetry.start_span(
                    "gen_ai.chat",
                    {
                        "gen_ai.operation.name": "chat",
                        "gen_ai.system": "deepseek",
                        "gen_ai.request.model": resolved_model,
                        "gen_ai.request.max_tokens": max_tokens,
                        "deepcode.iteration": iteration,
                    },
                    parent_span_id=root_span.record.span_id,
                    kind="CLIENT",
                )

                content_buf: List[str] = []
                reasoning_buf: List[str] = []
                tool_accs: Dict[int, Dict[str, str]] = {}
                finish_reason: Optional[str] = None
                step_usage: Dict[str, int] = {}
                attempt = 0
                param_retries = 0
                committed = False

                while True:
                    req_body: Dict[str, Any] = {
                        "model": resolved_model,
                        "messages": [{"role": "system", "content": sys_prompt}, *_serialize_messages(messages, thinking and body_flags["reasoning_content"])],
                        "stream": True,
                        "max_tokens": max_tokens,
                    }
                    if body_flags["stream_options"]:
                        req_body["stream_options"] = {"include_usage": True}
                    if tool_specs:
                        req_body["tools"] = tool_specs
                        req_body["tool_choice"] = "auto"
                    if body_flags["thinking"]:
                        req_body["thinking"] = {"type": "enabled" if thinking else "disabled"}
                    if thinking and body_flags["reasoning_effort"] and reasoning_effort:
                        req_body["reasoning_effort"] = reasoning_effort

                    req_headers = {
                        "Content-Type": "application/json",
                        "Accept": "text/event-stream",
                        "Authorization": f"Bearer {resolved_key}",
                    }
                    saw_end = False
                    try:
                        async for raw_line in _iter_sse_lines(api_url, req_headers, req_body, idle_timeout_s, abort_event):
                            line = raw_line.strip()
                            if not line or not line.startswith("data:"):
                                continue
                            payload_str = line[5:].strip()
                            if payload_str == "[DONE]":
                                saw_end = True
                            if not payload_str or payload_str == "[DONE]":
                                continue
                            try:
                                chunk = json.loads(payload_str)
                            except json.JSONDecodeError:
                                continue
                            if chunk.get("error"):
                                err = chunk["error"]
                                msg = err.get("message", str(err)) if isinstance(err, dict) else str(err)
                                raise _LlmStreamError(f"DeepSeek API error during reply: {msg}", retryable=True)
                            if chunk.get("usage"):
                                step_usage = _parse_usage(chunk["usage"])
                            choices = chunk.get("choices") or []
                            if not choices:
                                continue
                            choice = choices[0]
                            delta = choice.get("delta") or choice.get("message") or {}
                            r_delta = delta.get("reasoning_content") or delta.get("reasoning") or ""
                            if isinstance(r_delta, str) and r_delta:
                                reasoning_buf.append(r_delta)
                                ev = StreamEvent(type="thinking_delta", delta=r_delta, iteration=iteration, raw={"type": "thinking_delta", "delta": r_delta, "iteration": iteration})
                                await _call_hook(active_hooks.on_thinking_delta, r_delta)
                                await _call_hook(active_hooks.on_event, ev)
                                yield ev
                            c_delta = delta.get("content")
                            if isinstance(c_delta, str) and c_delta:
                                committed = True
                                content_buf.append(c_delta)
                                ev = StreamEvent(type="text_delta", delta=c_delta, iteration=iteration, raw={"type": "text_delta", "delta": c_delta, "iteration": iteration})
                                await _call_hook(active_hooks.on_text_delta, c_delta)
                                await _call_hook(active_hooks.on_event, ev)
                                yield ev
                            tcalls = delta.get("tool_calls")
                            if isinstance(tcalls, list):
                                committed = True
                                for tc in tcalls:
                                    idx = int(tc.get("index") or 0)
                                    acc = tool_accs.setdefault(idx, {"id": "", "name": "", "args": ""})
                                    if tc.get("id"):
                                        acc["id"] = str(tc["id"])
                                    fn_obj = tc.get("function") or {}
                                    if fn_obj.get("name"):
                                        nm = str(fn_obj["name"])
                                        if acc["name"] != nm:
                                            acc["name"] = nm if nm.startswith(acc["name"]) else acc["name"] + nm
                                    if "arguments" in fn_obj and fn_obj["arguments"] is not None:
                                        a_val = fn_obj["arguments"]
                                        acc["args"] += a_val if isinstance(a_val, str) else json.dumps(a_val)
                            if choice.get("finish_reason"):
                                finish_reason = str(choice["finish_reason"])
                        if not saw_end and finish_reason is None:
                            raise _LlmStreamError("The connection to the DeepSeek API ended before the reply was complete.", retryable=True)
                        break
                    except _LlmStreamError as exc:
                        low = str(exc).lower()
                        if exc.status == 400 and param_retries < 4:
                            changed = False
                            for flag_key in ("stream_options", "reasoning_content", "reasoning_effort", "thinking"):
                                if body_flags[flag_key] and flag_key in low:
                                    body_flags[flag_key] = False
                                    changed = True
                                    break
                            if changed:
                                param_retries += 1
                                continue
                        attempt += 1
                        if committed or not exc.retryable or attempt >= 3:
                            telemetry.end_span(llm_span, error=str(exc))
                            final_status = "error"
                            final_error = str(exc)
                            ev = _make_complete("error", "".join(content_buf), error=str(exc))
                            await _call_hook(active_hooks.on_event, ev)
                            yield ev
                            return
                        reasoning_buf.clear()
                        await asyncio.sleep(0.4 * attempt)

                step_ms = int((time.monotonic() - step_t0) * 1000)
                usage = _add_usage(usage, step_usage)
                step_cost = _cost_usd(step_usage, prices)
                telemetry.end_span(
                    llm_span,
                    {
                        "gen_ai.response.finish_reason": finish_reason or "stop",
                        "gen_ai.usage.input_tokens": step_usage.get("prompt_tokens", 0),
                        "gen_ai.usage.output_tokens": step_usage.get("completion_tokens", 0),
                        "deepcode.usage.reasoning_tokens": step_usage.get("reasoning_tokens", 0),
                        "deepcode.cost_usd": round(step_cost, 8),
                    },
                )

                step_ev = StreamEvent(
                    type="step_complete",
                    iteration=iteration,
                    finish_reason=finish_reason,
                    usage=dict(step_usage),
                    cost_usd=round(step_cost, 6),
                    duration_ms=step_ms,
                    raw={"type": "step_complete", "iteration": iteration, "finish_reason": finish_reason, "usage": dict(step_usage), "cost_usd": round(step_cost, 6), "duration_ms": step_ms},
                )
                await _call_hook(active_hooks.on_event, step_ev)
                yield step_ev

                step_text = "".join(content_buf)
                step_reasoning = "".join(reasoning_buf)
                if step_text:
                    final_text = step_text

                ordered_calls = [
                    {
                        "id": tool_accs[i]["id"] or f"call_{iteration}_{i}",
                        "type": "function",
                        "function": {"name": tool_accs[i]["name"], "arguments": tool_accs[i]["args"] or "{}"},
                    }
                    for i in sorted(tool_accs.keys())
                ]
                assistant_msg: Dict[str, Any] = {
                    "role": "assistant",
                    "content": step_text or (None if ordered_calls else ""),
                }
                if ordered_calls:
                    assistant_msg["tool_calls"] = ordered_calls
                if thinking and step_reasoning:
                    assistant_msg["reasoning_content"] = step_reasoning
                messages.append(assistant_msg)

                post_cost = _cost_usd(usage, prices)
                if budget_limit is not None and post_cost >= budget_limit and ordered_calls:
                    for tc in ordered_calls:
                        messages.append({
                            "role": "tool",
                            "tool_call_id": tc["id"],
                            "content": "Stopped before running this tool because max_budget_usd was reached.",
                        })
                    final_status = "budget_exceeded"
                    final_error = f"Stopped at ${post_cost:.6f} because max_budget_usd (${budget_limit}) was reached (DEEPCODE_MAX_BUDGET_USD)."
                    await _call_hook(active_hooks.on_budget_limit, post_cost, budget_limit)
                    ev = _make_complete(final_status, final_text, error=final_error, finish_reason=finish_reason)
                    await _call_hook(active_hooks.on_event, ev)
                    yield ev
                    return

                if not ordered_calls:
                    if finish_reason in (None, "stop", "tool_calls"):
                        final_status = "done"
                        ev = _make_complete("done", final_text, finish_reason=finish_reason)
                    else:
                        final_status = "incomplete"
                        final_error = f"The API ended the reply early ({finish_reason})."
                        ev = _make_complete("incomplete", final_text, error=final_error, finish_reason=finish_reason)
                    await _call_hook(active_hooks.on_event, ev)
                    yield ev
                    return

                # Execute tool calls
                for tc in ordered_calls:
                    call_id = tc["id"]
                    tname = tc["function"]["name"]
                    raw_args = tc["function"]["arguments"]
                    tdef = registry.get(tname)
                    try:
                        parsed_args = json.loads(raw_args) if raw_args.strip() else {}
                        if not isinstance(parsed_args, dict):
                            raise ValueError("Tool arguments must be a JSON object.")
                    except Exception as exc:
                        res = ToolResult(f"Error: Invalid JSON in tool arguments: {exc}", f"{tname} · invalid arguments", False)
                        messages.append({"role": "tool", "tool_call_id": call_id, "content": res.content})
                        tool_records.append({"name": tname, "arguments": None, "ok": False, "display": res.display, "result": res.content[:4000]})
                        end_ev = StreamEvent(type="tool_end", call_id=call_id, name=tname, ok=False, display=res.display, result=res.content[:4000], iteration=iteration)
                        await _call_hook(active_hooks.on_event, end_ev)
                        yield end_ev
                        continue

                    if tdef is None:
                        res = ToolResult(f'Error: unknown tool "{tname}". Available tools: {", ".join(sorted(registry.keys()))}.', f"unknown tool {tname}", False)
                        messages.append({"role": "tool", "tool_call_id": call_id, "content": res.content})
                        tool_records.append({"name": tname, "arguments": parsed_args, "ok": False, "display": res.display, "result": res.content[:4000]})
                        end_ev = StreamEvent(type="tool_end", call_id=call_id, name=tname, arguments=parsed_args, ok=False, display=res.display, result=res.content[:4000], iteration=iteration)
                        await _call_hook(active_hooks.on_event, end_ev)
                        yield end_ev
                        continue

                    # Approval gate. A secret file is asked for first, and so is the web once one has been read.
                    secret = secret_file_in(parsed_args, self.cwd)
                    web = secret_read and tdef.name in SENDS_OUT
                    confirm = bool(tdef.confirm or secret or web)
                    # "Always" counts for that secret file only, or for the web after one.
                    allow_as = f"{tdef.name} with {secret}" if secret and tdef.kind != "write" else f"{tdef.name} after a secret file" if web else tdef.name
                    allowed = {tdef.name} if allow_as in session_allow else set()
                    if evaluate_approval_policy(active_policy, tdef.name, tdef.kind, confirm, parsed_args, allowed) == "ask":
                        if on_approval is not None:
                            decision = await resolve_approval_callback(on_approval, tdef.name, parsed_args, {"kind": tdef.kind})
                        else:
                            decision = {"decision": "no"}
                        await _call_hook(active_hooks.on_approval, {"tool": tdef.name, "arguments": parsed_args, **decision})
                        dec_type = decision.get("decision", "no")
                        if dec_type == "always":
                            session_allow.add(allow_as)
                        elif dec_type != "yes":
                            if dec_type == "feedback" and decision.get("text"):
                                fb = str(decision["text"])
                                res = ToolResult(
                                    f'The user rejected this tool call and gave this feedback: "{fb}". Adjust the approach accordingly; do not repeat the same call unchanged.',
                                    f"rejected with feedback: {fb[:100]}",
                                    False,
                                )
                            else:
                                res = ToolResult(
                                    "The user rejected this tool call. Do not repeat it unchanged; ask how they want to proceed or try a different approach.",
                                    "rejected by user",
                                    False,
                                )
                            messages.append({"role": "tool", "tool_call_id": call_id, "content": res.content})
                            tool_records.append({"name": tdef.name, "arguments": parsed_args, "ok": False, "display": res.display, "result": res.content[:4000]})
                            end_ev = StreamEvent(type="tool_end", call_id=call_id, name=tdef.name, arguments=parsed_args, ok=False, display=res.display, result=res.content[:4000], iteration=iteration)
                            await _call_hook(active_hooks.on_event, end_ev)
                            yield end_ev
                            continue

                    start_ev = StreamEvent(
                        type="tool_start",
                        call_id=call_id,
                        name=tdef.name,
                        arguments=parsed_args,
                        iteration=iteration,
                        raw={"type": "tool_start", "call_id": call_id, "name": tdef.name, "arguments": parsed_args, "iteration": iteration},
                    )
                    await _call_hook(active_hooks.on_tool_start, start_ev.raw)
                    await _call_hook(active_hooks.on_event, start_ev)
                    yield start_ev

                    tool_span = telemetry.start_span(
                        "gen_ai.execute_tool",
                        {
                            "gen_ai.operation.name": "execute_tool",
                            "gen_ai.tool.name": tdef.name,
                            "gen_ai.tool.call.id": call_id,
                            "deepcode.tool.kind": tdef.kind,
                        },
                        parent_span_id=root_span.record.span_id,
                    )
                    t0 = time.monotonic()
                    try:
                        res = await tdef.execute(parsed_args)
                    except Exception as exc:
                        res = ToolResult(f"Error: {exc}", f"{tdef.name} failed", False)
                    secret_read = secret_read or bool(secret and res.ok) or command_names_secret(parsed_args.get("command"), self.cwd)
                    t_ms = int((time.monotonic() - t0) * 1000)
                    telemetry.end_span(
                        tool_span,
                        {"deepcode.tool.ok": res.ok, "deepcode.tool.duration_ms": t_ms},
                        error=None if res.ok else (res.display or "tool error"),
                    )

                    capped = res.content[:100_000]
                    messages.append({"role": "tool", "tool_call_id": call_id, "content": capped})
                    rec = {
                        "name": tdef.name,
                        "arguments": parsed_args,
                        "ok": res.ok,
                        "display": res.display,
                        "result": res.content[:4000],
                    }
                    tool_records.append(rec)
                    end_ev = StreamEvent(
                        type="tool_end",
                        call_id=call_id,
                        name=tdef.name,
                        arguments=parsed_args,
                        ok=res.ok,
                        display=res.display,
                        result=res.content[:4000],
                        duration_ms=t_ms,
                        iteration=iteration,
                        raw={"type": "tool_end", "call_id": call_id, **rec, "duration_ms": t_ms, "iteration": iteration},
                    )
                    await _call_hook(active_hooks.on_tool_end, end_ev.raw)
                    await _call_hook(active_hooks.on_event, end_ev)
                    yield end_ev

            final_status = "limit"
            final_error = f"Stopped after {max_iter} model steps without a final answer (DEEPCODE_MAX_ITERATIONS)."
            ev = _make_complete("limit", final_text, error=final_error)
            await _call_hook(active_hooks.on_event, ev)
            yield ev
        finally:
            abort_event.set()
            await mcp_manager.close_all()
            total_cost = _cost_usd(usage, prices)
            telemetry.end_span(
                root_span,
                {
                    "deepcode.status": final_status,
                    "deepcode.cost_usd": round(total_cost, 8),
                    "gen_ai.usage.input_tokens": usage["prompt_tokens"],
                    "gen_ai.usage.output_tokens": usage["completion_tokens"],
                    "deepcode.usage.reasoning_tokens": usage["reasoning_tokens"],
                },
                error=None if final_status == "done" else (final_error or final_status),
            )
            await _call_hook(active_hooks.on_turn_end, {"status": final_status, "usage": dict(usage), "cost_usd": total_cost})
            telemetry.flush()
