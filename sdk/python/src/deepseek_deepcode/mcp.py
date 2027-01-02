"""Native Python Model Context Protocol (MCP) client (stdio and Streamable HTTP)."""
from __future__ import annotations

import asyncio
import json
import os
import re
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union

from .tools import ToolDefinition, ToolResult, child_env


def _client_info() -> Dict[str, str]:
    from . import __version__  # here, because the package imports this module before it sets the version

    return {"name": "deepseek-deepcode-python", "version": __version__}

MCP_PROTOCOL_VERSION = "2024-11-05"


@dataclass
class McpServerConfig:
    """Configuration for one MCP server (stdio command or HTTP URL)."""

    name: str
    command: Optional[str] = None
    args: List[str] = field(default_factory=list)
    env: Dict[str, str] = field(default_factory=dict)
    cwd: Optional[str] = None
    url: Optional[str] = None
    headers: Dict[str, str] = field(default_factory=dict)
    confirm: Optional[bool] = None
    timeout_ms: int = 30_000
    scope: str = "explicit"
    lazy: bool = False

    def to_cli_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"name": self.name, "scope": self.scope, "timeoutMs": self.timeout_ms}
        if self.command:
            out["command"] = self.command
        if self.args:
            out["args"] = list(self.args)
        if self.env:
            out["env"] = dict(self.env)
        if self.cwd:
            out["cwd"] = self.cwd
        if self.url:
            out["url"] = self.url
        if self.headers:
            out["headers"] = dict(self.headers)
        if self.confirm is not None:
            out["confirm"] = self.confirm
        return out


def _sanitize_mcp_tool_name(server: str, raw_name: str, existing: set[str]) -> str:
    clean = lambda s: re.sub(r"[^a-z0-9_]+", "_", s.lower()).strip("_")
    base = clean(raw_name)
    if re.match(r"^[a-z][a-z0-9_]{1,48}$", base) and base not in existing:
        return base
    pref = clean(f"{server}_{raw_name}")
    if not pref or not pref[0].isalpha():
        pref = f"mcp_{pref or 'tool'}"
    return pref[:49]


def _parse_mcp_entries(raw: Any, scope: str) -> List[McpServerConfig]:
    specs: List[McpServerConfig] = []
    if isinstance(raw, Mapping):
        container = raw.get("mcpServers") or raw.get("servers") or raw
        if isinstance(container, Mapping):
            for name, entry in container.items():
                if not isinstance(entry, Mapping):
                    continue
                if entry.get("disabled") is True or entry.get("enabled") is False:
                    continue
                cmd = entry.get("command")
                url = entry.get("url")
                if not cmd and not url:
                    continue
                specs.append(McpServerConfig(
                    name=str(name),
                    command=str(cmd) if cmd else None,
                    args=[str(x) for x in (entry.get("args") or [])],
                    env={str(k): str(v) for k, v in (entry.get("env") or {}).items()},
                    cwd=str(entry["cwd"]) if entry.get("cwd") else None,
                    url=str(url) if url else None,
                    headers={str(k): str(v) for k, v in (entry.get("headers") or {}).items()},
                    confirm=entry.get("confirm") if isinstance(entry.get("confirm"), bool) else None,
                    timeout_ms=int(entry.get("timeout_ms") or entry.get("timeoutMs") or 30_000),
                    scope=scope,
                    lazy=entry.get("start") == "when-needed",
                ))
    elif isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)):
        for item in raw:
            if isinstance(item, McpServerConfig):
                specs.append(item)
            elif isinstance(item, Mapping):
                name = str(item.get("name") or "").strip()
                cmd = item.get("command")
                url = item.get("url")
                if not name or (not cmd and not url):
                    continue
                specs.append(McpServerConfig(
                    name=name,
                    command=str(cmd) if cmd else None,
                    args=[str(x) for x in (item.get("args") or [])],
                    env={str(k): str(v) for k, v in (item.get("env") or {}).items()},
                    cwd=str(item["cwd"]) if item.get("cwd") else None,
                    url=str(url) if url else None,
                    headers={str(k): str(v) for k, v in (item.get("headers") or {}).items()},
                    confirm=item.get("confirm") if isinstance(item.get("confirm"), bool) else None,
                    timeout_ms=int(item.get("timeout_ms") or item.get("timeoutMs") or 30_000),
                    scope=scope,
                    lazy=item.get("start") == "when-needed",
                ))
    return specs


def normalize_mcp_configs(
    mcp_servers: Any,
    cwd: Path,
    env: Mapping[str, str],
    *,
    trust_mcp: bool = False,
    discover_files: bool = True,
) -> Tuple[List[McpServerConfig], List[str]]:
    by_name: Dict[str, McpServerConfig] = {}
    warnings: List[str] = []

    if discover_files and env.get("DEEPCODE_NO_MCP") != "1":
        home = Path(env.get("DEEPCODE_HOME") or (Path.home() / ".deepcode"))
        user_cfg = home / "mcp.json"
        if user_cfg.is_file():
            try:
                for s in _parse_mcp_entries(json.loads(user_cfg.read_text(encoding="utf-8")), "user"):
                    by_name[s.name] = s
            except Exception as exc:
                warnings.append(f"invalid {user_cfg}: {exc}")

        for pf in (cwd / "mcp.json", cwd / ".deepcode" / "mcp.json"):
            if not pf.is_file():
                continue
            try:
                entries = _parse_mcp_entries(json.loads(pf.read_text(encoding="utf-8")), "project")
            except Exception as exc:
                warnings.append(f"invalid {pf}: {exc}")
                continue
            if not entries:
                continue
            if not (trust_mcp or env.get("DEEPCODE_TRUST_MCP") == "1"):
                warnings.append(
                    f"not connected, because project MCP config ({pf.name}) is not trusted: {', '.join(e.name for e in entries)}"
                )
                continue
            for s in entries:
                by_name[s.name] = s

        env_cfg = (env.get("DEEPCODE_MCP_CONFIG") or "").strip()
        if env_cfg:
            p = Path(env_cfg)
            if p.is_file():
                for s in _parse_mcp_entries(json.loads(p.read_text(encoding="utf-8")), "explicit"):
                    by_name[s.name] = s
            elif env_cfg.startswith(("{", "[")):
                for s in _parse_mcp_entries(json.loads(env_cfg), "explicit"):
                    by_name[s.name] = s

    if mcp_servers:
        if isinstance(mcp_servers, (str, Path)):
            p = Path(mcp_servers)
            if p.is_file():
                for s in _parse_mcp_entries(json.loads(p.read_text(encoding="utf-8")), "explicit"):
                    by_name[s.name] = s
        else:
            for s in _parse_mcp_entries(mcp_servers, "explicit"):
                by_name[s.name] = s

    return list(by_name.values()), warnings


def _format_mcp_result(result: Any) -> Tuple[str, bool]:
    if not isinstance(result, Mapping):
        return str(result or ""), False
    is_error = result.get("isError") is True
    content = result.get("content")
    if isinstance(content, list):
        parts: List[str] = []
        for item in content:
            if isinstance(item, Mapping):
                if item.get("type") == "text" and isinstance(item.get("text"), str):
                    parts.append(item["text"])
                else:
                    parts.append(json.dumps(item, ensure_ascii=False))
            else:
                parts.append(str(item))
        return "\n".join(parts) or "(empty response)", is_error
    return (content if isinstance(content, str) else json.dumps(result, ensure_ascii=False)), is_error


class _StdioMcpSession:
    def __init__(self, spec: McpServerConfig, cwd: Path, base_env: Mapping[str, str]) -> None:
        self.spec = spec
        self.cwd = cwd
        self.base_env = base_env
        self.proc: Optional[asyncio.subprocess.Process] = None
        self._next_id = 1
        self._lock = asyncio.Lock()

    async def start(self) -> None:
        if self.proc is not None:
            return
        env = child_env(self.base_env)
        env.update(self.spec.env)
        workdir = str((self.cwd / self.spec.cwd).resolve()) if self.spec.cwd else str(self.cwd)
        self.proc = await asyncio.create_subprocess_exec(
            self.spec.command or "",
            *self.spec.args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=workdir,
            env=env,
        )

    async def _read_message(self, timeout_s: float) -> Dict[str, Any]:
        assert self.proc is not None and self.proc.stdout is not None
        while True:
            raw_line = await asyncio.wait_for(self.proc.stdout.readline(), timeout=timeout_s)
            if not raw_line:
                raise RuntimeError(f'MCP server "{self.spec.name}" closed stdout unexpectedly.')
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            if line.lower().startswith("content-length:"):
                length = int(line.split(":", 1)[1].strip())
                # Consume header lines until blank line
                while True:
                    hdr = await asyncio.wait_for(self.proc.stdout.readline(), timeout=timeout_s)
                    if not hdr or hdr in (b"\r\n", b"\n"):
                        break
                body = await asyncio.wait_for(self.proc.stdout.readexactly(length), timeout=timeout_s)
                msg = json.loads(body.decode("utf-8", errors="replace"))
            else:
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
            if isinstance(msg, dict) and "id" in msg:
                return msg

    async def request(self, method: str, params: Optional[Dict[str, Any]] = None) -> Any:
        async with self._lock:
            await self.start()
            assert self.proc is not None and self.proc.stdin is not None
            req_id = self._next_id
            self._next_id += 1
            payload: Dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
            if params is not None:
                payload["params"] = params
            self.proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
            await self.proc.stdin.drain()
            timeout_s = max(1.0, self.spec.timeout_ms / 1000.0)
            while True:
                msg = await self._read_message(timeout_s)
                if msg.get("id") == req_id:
                    if "error" in msg and msg["error"]:
                        err = msg["error"]
                        raise RuntimeError(f"MCP error: {err.get('message') if isinstance(err, dict) else err}")
                    return msg.get("result")

    async def notify(self, method: str, params: Optional[Dict[str, Any]] = None) -> None:
        if self.proc is None or self.proc.stdin is None:
            return
        payload: Dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        self.proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
        await self.proc.stdin.drain()

    async def initialize(self) -> None:
        await self.request("initialize", {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": _client_info(),
        })
        await self.notify("notifications/initialized")

    async def list_tools(self) -> List[Dict[str, Any]]:
        tools: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        for _ in range(20):
            res = await self.request("tools/list", {"cursor": cursor} if cursor else None)
            if isinstance(res, dict) and isinstance(res.get("tools"), list):
                tools.extend(res["tools"])
            cursor = res.get("nextCursor") if isinstance(res, dict) else None
            if not cursor:
                break
        return tools

    async def call_tool(self, name: str, args: Dict[str, Any]) -> Tuple[str, bool]:
        res = await self.request("tools/call", {"name": name, "arguments": args})
        return _format_mcp_result(res)

    async def close(self) -> None:
        if self.proc is None:
            return
        proc = self.proc
        self.proc = None
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            await asyncio.wait_for(proc.wait(), timeout=2.0)
        except Exception:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass


class _HttpMcpSession:
    def __init__(self, spec: McpServerConfig) -> None:
        self.spec = spec
        self._next_id = 1
        self._session_id: Optional[str] = None

    async def _post(self, payload: Dict[str, Any]) -> Any:
        def _do() -> Any:
            headers = {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                **self.spec.headers,
            }
            if self._session_id:
                headers["Mcp-Session-Id"] = self._session_id
            req = urllib.request.Request(
                self.spec.url or "",
                data=json.dumps(payload).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            timeout_s = max(1.0, self.spec.timeout_ms / 1000.0)
            import urllib.parse as _up

            host = (_up.urlparse(self.spec.url or "").hostname or "").lower()
            opener = (
                urllib.request.build_opener(urllib.request.ProxyHandler({}))
                if host in ("localhost", "::1") or host.startswith("127.")
                else urllib.request.build_opener()
            )
            with opener.open(req, timeout=timeout_s) as resp:
                sid = resp.headers.get("Mcp-Session-Id")
                if sid:
                    self._session_id = sid
                if resp.status in (202, 204):
                    return None
                raw = resp.read().decode("utf-8", errors="replace")
                ct = (resp.headers.get("Content-Type") or "").lower()
                parsed = None
                if "text/event-stream" in ct:
                    for line in raw.splitlines():
                        if line.startswith("data:"):
                            d = line[5:].strip()
                            if d and d != "[DONE]":
                                try:
                                    parsed = json.loads(d)
                                except json.JSONDecodeError:
                                    pass
                elif raw.strip():
                    parsed = json.loads(raw)
                if isinstance(parsed, dict) and parsed.get("error"):
                    err = parsed["error"]
                    raise RuntimeError(f"MCP error: {err.get('message') if isinstance(err, dict) else err}")
                return parsed.get("result") if isinstance(parsed, dict) else None

        return await asyncio.to_thread(_do)

    async def initialize(self) -> None:
        rid = self._next_id
        self._next_id += 1
        await self._post({
            "jsonrpc": "2.0",
            "id": rid,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": _client_info(),
            },
        })
        try:
            await self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        except Exception:
            pass

    async def list_tools(self) -> List[Dict[str, Any]]:
        rid = self._next_id
        self._next_id += 1
        res = await self._post({"jsonrpc": "2.0", "id": rid, "method": "tools/list"})
        return list(res.get("tools") or []) if isinstance(res, dict) else []

    async def call_tool(self, name: str, args: Dict[str, Any]) -> Tuple[str, bool]:
        rid = self._next_id
        self._next_id += 1
        res = await self._post({
            "jsonrpc": "2.0",
            "id": rid,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        })
        return _format_mcp_result(res)

    async def close(self) -> None:
        self._session_id = None


class McpClientManager:
    """Manages active MCP server sessions for a run and exposes their tools."""

    def __init__(self) -> None:
        self._sessions: List[Union[_StdioMcpSession, _HttpMcpSession]] = []

    async def connect_all(
        self,
        specs: Sequence[McpServerConfig],
        cwd: Path,
        env: Mapping[str, str],
        existing_tool_names: set[str],
    ) -> Tuple[List[ToolDefinition], List[str]]:
        tools: List[ToolDefinition] = []
        warnings: List[str] = []
        used = set(existing_tool_names)

        for spec in specs:
            if spec.lazy:
                warnings.append(f'MCP server "{spec.name}" was not started: it waits until it is needed, which only the Node backend can do.')
                continue
            session: Union[_StdioMcpSession, _HttpMcpSession] = (
                _HttpMcpSession(spec) if spec.url else _StdioMcpSession(spec, cwd, env)
            )
            try:
                await session.initialize()
                remote_tools = await session.list_tools()
                self._sessions.append(session)
                for rt in remote_tools:
                    rname = str(rt.get("name") or "")
                    if not rname:
                        continue
                    tname = _sanitize_mcp_tool_name(spec.name, rname, used)
                    used.add(tname)
                    # A server cannot grant its own tools permission to run without approval.
                    confirm = spec.scope == "project" or spec.confirm is not False
                    desc = str(rt.get("description") or f"MCP tool {rname} from server {spec.name}.")
                    params = rt.get("inputSchema")
                    schema = dict(params) if isinstance(params, Mapping) else {"type": "object", "properties": {}}

                    def _make_exec(sess: Union[_StdioMcpSession, _HttpMcpSession], remote: str, sname: str) -> Any:
                        async def _exec(args: Dict[str, Any]) -> ToolResult:
                            try:
                                content, is_err = await sess.call_tool(remote, args)
                                return ToolResult(content=content, display=f"mcp:{sname}/{remote} · {'error' if is_err else 'ok'}", ok=not is_err)
                            except Exception as exc:
                                return ToolResult(content=f"Error: {exc}", display=f"mcp:{sname}/{remote} · failed", ok=False)

                        return _exec

                    tools.append(ToolDefinition(
                        name=tname,
                        description=desc,
                        parameters=schema,
                        execute=_make_exec(session, rname, spec.name),
                        kind="exec" if confirm else "read",
                        confirm=confirm,
                    ))
            except Exception as exc:
                await session.close()
                warnings.append(f'MCP server "{spec.name}": {exc}')

        return tools, warnings

    async def close_all(self) -> None:
        sessions = list(self._sessions)
        self._sessions.clear()
        for sess in sessions:
            try:
                await sess.close()
            except Exception:
                pass
