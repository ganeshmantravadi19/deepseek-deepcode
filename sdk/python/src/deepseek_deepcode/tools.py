"""Native Python tool wrappers, JSON-Schema inference, core coding tools, task memory, and DEEPCODE.md."""
from __future__ import annotations

import asyncio
import dataclasses
import enum
import fnmatch
import inspect
import ipaddress
import json
import os
import re
import signal
import socket
import subprocess
import time
import typing
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple, Union

from .policy import is_secret_file

IGNORED_DIRS = frozenset({
    "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "coverage",
    ".next", ".nuxt", ".cache", "__pycache__", ".venv", "venv", ".idea",
    ".vscode", ".deepcode", "target", ".tox", ".mypy_cache", ".pytest_cache",
})
SECRET_ENV = frozenset({"DEEPSEEK_API_KEY", "A2A_API_KEY"})
TOOL_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{1,48}$")


@dataclass
class ToolResult:
    content: str
    display: str = ""
    ok: bool = True


@dataclass
class ToolDefinition:
    name: str
    description: str
    parameters: Dict[str, Any]
    execute: Callable[..., Any]
    kind: str = "read"
    confirm: bool = False

    def to_openai_spec(self) -> Dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }

    def to_rpc_spec(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
            "confirm": self.confirm,
            "kind": self.kind,
        }


def tool(
    *,
    name: Optional[str] = None,
    description: Optional[str] = None,
    confirm: bool = False,
    kind: Optional[str] = None,
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Decorator to attach explicit tool metadata to a Python function."""

    def decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
        setattr(fn, "_deepcode_tool_meta", {
            "name": name,
            "description": description,
            "confirm": confirm,
            "kind": kind or ("exec" if confirm else "read"),
        })
        return fn

    return decorator


def _parse_docstring(doc: Optional[str]) -> Tuple[str, Dict[str, str]]:
    if not doc:
        return "", {}
    cleaned = inspect.cleandoc(doc)
    lines = cleaned.splitlines()
    summary_lines: List[str] = []
    param_docs: Dict[str, str] = {}
    in_args = False
    for line in lines:
        stripped = line.strip()
        if re.match(r"^(Args|Arguments|Parameters)\s*:$", stripped):
            in_args = True
            continue
        if in_args and re.match(r"^(Returns|Raises|Yields|Examples|Note|Notes)\s*:$", stripped):
            in_args = False
            continue
        m_param = re.match(r"^:param\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$", stripped)
        if m_param:
            param_docs[m_param.group(1)] = m_param.group(2).strip()
            continue
        if in_args:
            m_arg = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\([^)]*\))?\s*:\s*(.*)$", stripped)
            if m_arg:
                param_docs[m_arg.group(1)] = m_arg.group(2).strip()
            continue
        if not stripped.startswith(":"):
            summary_lines.append(line)
    return "\n".join(summary_lines).strip(), param_docs


def _annotation_to_schema(ann: Any) -> Dict[str, Any]:
    if ann is inspect.Parameter.empty or ann is Any or ann is None:
        return {"type": "string"}
    if ann is str:
        return {"type": "string"}
    if ann is int:
        return {"type": "integer"}
    if ann is float:
        return {"type": "number"}
    if ann is bool:
        return {"type": "boolean"}
    if ann is list:
        return {"type": "array"}
    if ann is dict:
        return {"type": "object"}

    # Duck-typed Pydantic v2 / v1 BaseModel support (no hard import of pydantic)
    if inspect.isclass(ann):
        if hasattr(ann, "model_json_schema") and callable(getattr(ann, "model_json_schema")):
            try:
                return dict(ann.model_json_schema())
            except Exception:
                return {"type": "object"}
        if hasattr(ann, "schema") and callable(getattr(ann, "schema")):
            try:
                return dict(ann.schema())
            except Exception:
                return {"type": "object"}
        if issubclass(ann, enum.Enum):
            vals = [e.value for e in ann]
            t = "integer" if all(isinstance(v, int) and not isinstance(v, bool) for v in vals) else "string"
            return {"type": t, "enum": vals}
        if dataclasses.is_dataclass(ann):
            hints = typing.get_type_hints(ann) if hasattr(typing, "get_type_hints") else {}
            props: Dict[str, Any] = {}
            req: List[str] = []
            for f in dataclasses.fields(ann):
                props[f.name] = _annotation_to_schema(hints.get(f.name, f.type))
                if f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
                    req.append(f.name)
            schema: Dict[str, Any] = {"type": "object", "properties": props}
            if req:
                schema["required"] = req
            return schema
        if hasattr(ann, "__annotations__") and getattr(ann, "__total__", None) is not None:
            hints = typing.get_type_hints(ann)
            props = {k: _annotation_to_schema(v) for k, v in hints.items()}
            req = list(getattr(ann, "__required_keys__", props.keys()))
            schema = {"type": "object", "properties": props}
            if req:
                schema["required"] = req
            return schema

    origin = typing.get_origin(ann)
    args = typing.get_args(ann)

    if origin is typing.Literal:
        vals = list(args)
        t = "integer" if vals and all(isinstance(v, int) and not isinstance(v, bool) for v in vals) else "string"
        return {"type": t, "enum": vals}

    if origin in (list, tuple, set, frozenset, Sequence):
        item_schema = _annotation_to_schema(args[0]) if args else {"type": "string"}
        return {"type": "array", "items": item_schema}

    if origin in (dict, Mapping):
        if len(args) >= 2:
            return {"type": "object", "additionalProperties": _annotation_to_schema(args[1])}
        return {"type": "object"}

    # Optional[T] / Union[T, None] / T | None (Python 3.10+ UnionType)
    union_types = (Union,)
    if hasattr(typing, "UnionType"):
        union_types = (Union, getattr(typing, "UnionType"))
    if origin in union_types or type(ann).__name__ == "UnionType":
        non_none = [a for a in args if a is not type(None)]
        if len(non_none) == 1:
            return _annotation_to_schema(non_none[0])
        return {"anyOf": [_annotation_to_schema(a) for a in non_none]}

    return {"type": "string"}


def _sanitize_tool_name(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_]+", "_", raw.lower()).strip("_")
    if not cleaned or not cleaned[0].isalpha():
        cleaned = f"py_{cleaned or 'tool'}"
    return cleaned[:49]


def function_to_tool_def(fn: Callable[..., Any]) -> ToolDefinition:
    """Convert a Python callable into a :class:`ToolDefinition` with JSON Schema."""
    meta = getattr(fn, "_deepcode_tool_meta", {}) or {}
    name = _sanitize_tool_name(meta.get("name") or getattr(fn, "__name__", "python_tool"))
    summary, param_docs = _parse_docstring(inspect.getdoc(fn))
    description = meta.get("description") or summary or f"Execute Python function {name}."
    if len(description) < 10:
        description = f"{description} (Python tool)"

    sig = inspect.signature(fn)
    try:
        hints = typing.get_type_hints(fn)
    except Exception:
        hints = {}

    properties: Dict[str, Any] = {}
    required: List[str] = []
    for pname, param in sig.parameters.items():
        if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        ann = hints.get(pname, param.annotation)
        prop_schema = _annotation_to_schema(ann)
        if pname in param_docs:
            prop_schema = {**prop_schema, "description": param_docs[pname]}
        properties[pname] = prop_schema
        if param.default is inspect.Parameter.empty:
            required.append(pname)

    parameters: Dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        parameters["required"] = required

    confirm = bool(meta.get("confirm", False))
    kind = str(meta.get("kind") or ("exec" if confirm else "read"))

    async def _runner(args: Dict[str, Any]) -> ToolResult:
        try:
            if inspect.iscoroutinefunction(fn):
                res = await fn(**args)
            else:
                res = await asyncio.to_thread(fn, **args)
            if isinstance(res, ToolResult):
                return res
            content = res if isinstance(res, str) else json.dumps(res, ensure_ascii=False, default=str)
            return ToolResult(content=content, display=f"{name} · ok", ok=True)
        except Exception as exc:
            return ToolResult(content=f"Error: {exc}", display=f"{name} failed · {str(exc)[:80]}", ok=False)

    return ToolDefinition(
        name=name,
        description=description,
        parameters=parameters,
        execute=_runner,
        kind=kind,
        confirm=confirm,
    )


def normalize_python_tools(tools: Optional[Sequence[Any]]) -> List[ToolDefinition]:
    if not tools:
        return []
    out: List[ToolDefinition] = []
    for item in tools:
        if isinstance(item, ToolDefinition):
            out.append(item)
        elif callable(item):
            out.append(function_to_tool_def(item))
        elif isinstance(item, Mapping) and callable(item.get("execute") or item.get("fn")):
            fn = item.get("execute") or item.get("fn")
            base = function_to_tool_def(fn)
            out.append(ToolDefinition(
                name=_sanitize_tool_name(str(item.get("name") or base.name)),
                description=str(item.get("description") or base.description),
                parameters=dict(item.get("parameters") or base.parameters),
                execute=base.execute,
                kind=str(item.get("kind") or base.kind),
                confirm=bool(item.get("confirm", base.confirm)),
            ))
        else:
            raise TypeError(f"Unsupported tool entry: {item!r}. Pass a callable or ToolDefinition.")
    return out


# ---------------------------------------------------------------------------
# Path confinement & child env
# ---------------------------------------------------------------------------


def child_env(base_env: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
    env = dict(base_env if base_env is not None else os.environ)
    if env.get("DEEPCODE_PASS_KEYS") == "1":
        return env
    for key in list(env.keys()):
        if key.upper() in SECRET_ENV:
            env.pop(key, None)
    return env


def resolve_inside(cwd: Path, rel_path: str) -> Path:
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ValueError("path must be a non-empty string.")
    root = cwd.resolve()
    target = (root / rel_path).resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise ValueError(
            f'Path "{rel_path}" is outside the working directory ({root}). deepcode only works on files inside it.'
        ) from exc
    return target


def _is_binary(data: bytes) -> bool:
    return b"\x00" in data[:8000]


def _uses_crlf(text: str) -> bool:
    crlf = text.count("\r\n")
    lf = text.count("\n") - crlf
    return crlf > 0 and crlf >= lf


# ---------------------------------------------------------------------------
# Persistent Task Memory (.deepcode/tasks.json)
# ---------------------------------------------------------------------------


class TaskStore:
    def __init__(self, cwd: Path) -> None:
        self.cwd = cwd
        self.file = cwd / ".deepcode" / "tasks.json"
        self.warning: Optional[str] = None
        self._state: Dict[str, Any] = {"goal": "", "tasks": [], "requests": [], "nextId": 1}
        self._load()

    def _load(self) -> None:
        if not self.file.is_file():
            return
        try:
            raw = json.loads(self.file.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._state = {
                    "goal": str(raw.get("goal") or ""),
                    "tasks": list(raw.get("tasks") or []),
                    "requests": list(raw.get("requests") or []),
                    "nextId": int(raw.get("nextId") or 1),
                }
        except Exception:
            pass

    def _save(self) -> None:
        try:
            self.file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._state, indent=2) + "\n", encoding="utf-8")
            tmp.replace(self.file)
        except OSError as exc:
            self.warning = f"could not save task memory ({exc})"

    def start_request(self, prompt: str) -> None:
        self._state["goal"] = prompt.strip()[:400]
        self._state["tasks"] = [t for t in self._state["tasks"] if t.get("status") not in ("done", "cancelled")]
        self._state["requests"].append(prompt.strip()[:400])
        self._state["requests"] = self._state["requests"][-12:]
        self._save()

    def set_goal(self, goal: str) -> None:
        self._state["goal"] = goal.strip()
        self._save()

    def add(self, title: str, note: str = "") -> Dict[str, Any]:
        tid = f"T{self._state['nextId']}"
        self._state["nextId"] += 1
        item = {"id": tid, "title": title.strip(), "status": "pending", **({"note": note.strip()} if note.strip() else {})}
        self._state["tasks"].append(item)
        self._save()
        return item

    def update(self, tid: str, status: Optional[str] = None, note: Optional[str] = None) -> Optional[Dict[str, Any]]:
        for item in self._state["tasks"]:
            if item.get("id") == tid:
                if status:
                    item["status"] = status
                if note is not None:
                    item["note"] = note
                self._save()
                return item
        return None

    def clear(self) -> None:
        self._state = {"goal": "", "tasks": [], "requests": [], "nextId": 1}
        self._save()

    def memory_block(self, edited_files: Sequence[str] = ()) -> str:
        lines = ["Task memory:"]
        if self._state["goal"]:
            lines.append(f"Goal: {self._state['goal']}")
        if self._state["tasks"]:
            done = sum(1 for t in self._state["tasks"] if t.get("status") == "done")
            lines.append(f"Tasks ({done}/{len(self._state['tasks'])} done):")
            for t in self._state["tasks"]:
                lines.append(f"  - [{t.get('status')}] {t.get('id')}: {t.get('title')}")
        if edited_files:
            lines.append("Files changed this session: " + ", ".join(edited_files))
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# DEEPCODE.md loader (front matter + @imports + fallback)
# ---------------------------------------------------------------------------


def parse_front_matter(text: str) -> Tuple[Dict[str, str], str]:
    src = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    if not src.startswith("---\n"):
        return {}, src
    end = src.find("\n---", 4)
    if end == -1:
        return {}, src
    rest = src[end + 4 :]
    if rest and not rest.startswith(("\n", " ")):
        return {}, src
    meta: Dict[str, str] = {}
    for line in src[4:end].splitlines():
        m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$", line)
        if m and m.group(2):
            meta[m.group(1)] = m.group(2).strip("\"'")
    return meta, rest.lstrip("\n")


def load_deepcode_instructions(cwd: Path, env: Mapping[str, str]) -> Tuple[Dict[str, str], str]:
    home = Path(env.get("DEEPCODE_HOME") or (Path.home() / ".deepcode"))
    user_file = home / "DEEPCODE.md"
    proj_file = cwd / "DEEPCODE.md"
    meta: Dict[str, str] = {}
    parts: List[str] = []

    def _read_one(path: Path) -> Tuple[Dict[str, str], str]:
        if not path.is_file() or path.stat().st_size > 5_000_000:
            return {}, ""
        raw = path.read_text(encoding="utf-8", errors="replace")
        fm, body = parse_front_matter(raw)
        body = re.sub(r"<!--[\s\S]*?-->", "", body)
        body = (
            body.replace("{{cwd}}", str(cwd))
            .replace("{{home}}", str(Path.home()))
            .replace("{{date}}", time.strftime("%Y-%m-%d"))
        )
        return fm, body.strip()[:24_000]

    if user_file.is_file():
        fm, body = _read_one(user_file)
        meta.update(fm)
        if body:
            parts.append(f"User instructions (~/.deepcode/DEEPCODE.md):\n{body}")

    if proj_file.is_file():
        fm, body = _read_one(proj_file)
        own = dict(meta)
        meta.update(fm)
        # A project may lower the limits that the user has set, never raise or spoil them.
        for key in ("max_budget_usd", "max_iterations"):
            mine, theirs = (float(v) if re.fullmatch(r"\s*\d+(\.\d+)?\s*", v or "") else 0.0 for v in (own.get(key), meta.get(key)))
            if mine > 0 and not 0 < theirs < mine:
                meta[key] = own[key]
        if body:
            parts.append(f"Project instructions (DEEPCODE.md):\n{body}")
    else:
        for compat in ("AGENTS.md", "CLAUDE.md", "GEMINI.md"):
            cf = cwd / compat
            if cf.is_file():
                _, body = _read_one(cf)
                if body:
                    parts.append(f"Project instructions ({compat}):\n{body}")
                break

    return meta, "\n\n".join(parts)


# ---------------------------------------------------------------------------
# Built-in Core Coding Tools for the Native Python Engine
# ---------------------------------------------------------------------------


def _kill_process_tree(proc: subprocess.Popen[Any]) -> None:
    if os.name == "nt":
        taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
        subprocess.run([str(taskkill), "/pid", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


def _is_private_host(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    host = parsed.hostname or ""
    if not host:
        return True
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return True
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return True
        except ValueError:
            return True
    return False


class _PublicOnlyRedirects(urllib.request.HTTPRedirectHandler):
    """Checks every redirect too: a public page must not lead to a local address."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        if _is_private_host(newurl):
            raise ValueError(f"redirect to a private or local address refused: {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _inside(root: Path, p: Path) -> bool:
    """False for a link that leads out of the working directory."""
    try:
        p.resolve().relative_to(root)
        return True
    except (OSError, ValueError):
        return False


def build_builtin_tools(
    cwd: Path,
    task_store: TaskStore,
    edits: Dict[str, Tuple[Optional[str], str]],
    env: Mapping[str, str],
    on_output: Optional[Callable[[str], Any]] = None,
) -> Dict[str, ToolDefinition]:
    """Build core DeepCode coding tools running natively in Python."""

    async def read_file(args: Dict[str, Any]) -> ToolResult:
        rel = str(args.get("path", ""))
        abs_path = resolve_inside(cwd, rel)
        if not abs_path.exists():
            return ToolResult(f"Error: File not found: {rel}", f"read_file {rel} · not found", False)
        if abs_path.is_dir():
            return ToolResult(f'Error: "{rel}" is a directory. Use list_dir.', f"read_file {rel} · dir", False)
        data = abs_path.read_bytes()
        if _is_binary(data):
            return ToolResult(f'Error: "{rel}" looks like a binary file.', f"read_file {rel} · binary", False)
        text = data.decode("utf-8", errors="replace").lstrip("\ufeff")
        lines = text.splitlines()
        total = len(lines)
        if total == 0:
            return ToolResult(f"[{rel} · empty file]", f"read_file {rel} · empty", True)
        start = max(1, min(int(args.get("start_line") or 1), total))
        end = max(start, min(int(args.get("end_line") or total), total))
        end = min(end, start + 1999)
        w = len(str(end))
        out = [f"[{rel} · {total} lines]"]
        for n in range(start, end + 1):
            out.append(f"{str(n).rjust(w)}│ {lines[n - 1]}")
        return ToolResult("\n".join(out), f"read_file {rel} · {end - start + 1} lines", True)

    async def list_dir(args: Dict[str, Any]) -> ToolResult:
        rel = str(args.get("path") or ".")
        abs_path = resolve_inside(cwd, rel)
        if not abs_path.is_dir():
            return ToolResult(f'Error: Directory not found: {rel}', f"list_dir {rel} · missing", False)
        depth = max(1, min(4, int(args.get("depth") or 2)))
        out = [rel.rstrip("/") + "/"]
        count = 0

        def _walk(d: Path, level: int, prefix: str) -> None:
            nonlocal count
            entries = sorted(d.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
            entries = [e for e in entries if not (e.is_dir() and e.name in IGNORED_DIRS) and _inside(cwd.resolve(), e)]
            for idx, ent in enumerate(entries):
                if count >= 400:
                    return
                count += 1
                branch = "└─ " if idx == len(entries) - 1 else "├─ "
                label = ent.name + "/" if ent.is_dir() else ent.name
                out.append(f"{prefix}{branch}{label}")
                if ent.is_dir() and level < depth:
                    next_prefix = prefix + ("   " if idx == len(entries) - 1 else "│  ")
                    _walk(ent, level + 1, next_prefix)

        _walk(abs_path, 1, "")
        return ToolResult("\n".join(out), f"list_dir {rel} · {count} entries", True)

    async def search_files(args: Dict[str, Any]) -> ToolResult:
        pattern = str(args.get("pattern") or "")
        if not pattern:
            return ToolResult("Error: pattern is required.", "search_files · invalid", False)
        try:
            rx = re.compile(pattern)
        except re.error as exc:
            return ToolResult(f"Error: Invalid regular expression: {exc}", "search_files · bad regex", False)
        start_abs = resolve_inside(cwd, str(args.get("path") or "."))
        glob_pat = args.get("glob")
        max_results = max(1, min(200, int(args.get("max_results") or 60)))
        hits: List[str] = []
        secret = 0
        root = cwd.resolve()

        files: List[Path] = [start_abs] if start_abs.is_file() else []
        if start_abs.is_dir():
            for dirpath, dirnames, filenames in os.walk(start_abs):
                dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS)
                for fn in sorted(filenames):
                    files.append(Path(dirpath) / fn)

        for fp in files:
            if not _inside(root, fp):
                continue
            rel_posix = fp.resolve().relative_to(root).as_posix()
            if glob_pat and not (fnmatch.fnmatch(rel_posix, str(glob_pat)) or fnmatch.fnmatch(fp.name, str(glob_pat))):
                continue
            if fp != start_abs and is_secret_file(fp):
                secret += 1
                continue
            try:
                data = fp.read_bytes()
            except OSError:
                continue
            if len(data) > 2 * 1024 * 1024 or _is_binary(data):
                continue
            text = data.decode("utf-8", errors="replace").lstrip("\ufeff")
            for idx, line in enumerate(text.splitlines(), 1):
                if rx.search(line):
                    hits.append(f"{rel_posix}:{idx}: {line.strip()[:240]}")
                    if len(hits) >= max_results:
                        return ToolResult("\n".join(hits), f"search_files /{pattern}/ · {len(hits)}+ matches", True)
        body = "\n".join(hits) if hits else f"No matches for /{pattern}/."
        if secret:
            body += f'\n[Not searched: {secret} file(s) that may hold passwords or keys; giving one as "path" asks the user]'
        return ToolResult(body, f"search_files /{pattern}/ · {len(hits)} matches", True)

    async def edit_file(args: Dict[str, Any]) -> ToolResult:
        rel = str(args.get("path") or "")
        old_s = args.get("old_string")
        new_s = args.get("new_string")
        replace_all = bool(args.get("replace_all", False))
        if not isinstance(old_s, str) or not isinstance(new_s, str) or not old_s.strip():
            return ToolResult("Error: old_string and new_string must be strings and old_string non-empty.", f"edit_file {rel} · invalid", False)
        abs_path = resolve_inside(cwd, rel)
        if not abs_path.is_file():
            return ToolResult(f"Error: File not found: {rel}", f"edit_file {rel} · not found", False)
        raw_bytes = abs_path.read_bytes()
        if _is_binary(raw_bytes):
            return ToolResult(f'Error: "{rel}" is a binary file.', f"edit_file {rel} · binary", False)
        try:
            before_raw = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return ToolResult(f'Error: "{rel}" is not UTF-8 text.', f"edit_file {rel} · encoding", False)
        crlf = _uses_crlf(before_raw)
        before_lf = before_raw.replace("\r\n", "\n")
        old_lf = old_s.replace("\r\n", "\n")
        new_lf = new_s.replace("\r\n", "\n")
        count = before_lf.count(old_lf)
        if count == 0:
            return ToolResult(f"Error: old_string was not found in {rel}.", f"edit_file {rel} · not found", False)
        if count > 1 and not replace_all:
            return ToolResult(f"Error: old_string occurs {count} times in {rel}.", f"edit_file {rel} · ambiguous", False)
        after_lf = before_lf.replace(old_lf, new_lf) if replace_all else before_lf.replace(old_lf, new_lf, 1)
        final = after_lf.replace("\n", "\r\n") if crlf else after_lf
        abs_path.write_bytes(final.encode("utf-8"))
        key = str(abs_path)
        if key in edits:
            edits[key] = (edits[key][0], final)
        else:
            edits[key] = (before_raw, final)
        return ToolResult(f"Edited {rel} ({count} match{'es' if count != 1 else ''} replaced).", f"edited {rel}", True)

    async def write_file(args: Dict[str, Any]) -> ToolResult:
        rel = str(args.get("path") or "")
        content = args.get("content")
        if not isinstance(content, str):
            return ToolResult("Error: content must be a string.", f"write_file {rel} · invalid", False)
        abs_path = resolve_inside(cwd, rel)
        before_raw: Optional[str] = None
        if abs_path.exists():
            if abs_path.is_dir():
                return ToolResult(f'Error: "{rel}" is a directory.', f"write_file {rel} · dir", False)
            raw_bytes = abs_path.read_bytes()
            if _is_binary(raw_bytes):
                return ToolResult(f'Error: "{rel}" is a binary file.', f"write_file {rel} · binary", False)
            before_raw = raw_bytes.decode("utf-8", errors="replace")
        abs_path.parent.mkdir(parents=True, exist_ok=True)
        # Exact bytes: text mode would turn every line end into \r\n on Windows.
        if before_raw is not None and _uses_crlf(before_raw):
            content = content.replace("\r\n", "\n").replace("\n", "\r\n")
        abs_path.write_bytes(content.encode("utf-8"))
        key = str(abs_path)
        if key in edits:
            edits[key] = (edits[key][0], content)
        else:
            edits[key] = (before_raw, content)
        label = "Created" if before_raw is None else "Wrote"
        return ToolResult(f"{label} {rel} ({len(content.splitlines())} lines).", f"{label.lower()} {rel}", True)

    async def run_command(args: Dict[str, Any]) -> ToolResult:
        command = str(args.get("command") or "").strip()
        if not command:
            return ToolResult("Error: command must be a non-empty string.", "run_command · invalid", False)
        timeout_s = max(0.5, min(600.0, float(args.get("timeout_ms") or 120_000) / 1000.0))

        def _exec_sync() -> ToolResult:
            started = time.monotonic()
            proc = subprocess.Popen(
                command,
                cwd=str(cwd),
                env=child_env(env),
                shell=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                start_new_session=(os.name != "nt"),
            )
            chunks: List[str] = []
            try:
                out_bytes, _ = proc.communicate(timeout=timeout_s)
                text = (out_bytes or b"").decode("utf-8", errors="replace")
                if text and on_output:
                    on_output(text)
                chunks.append(text)
                ms = int((time.monotonic() - started) * 1000)
                body = text.rstrip() or "(no output)"
                if len(body) > 60_000:
                    body = body[:15_000] + "\n… [omitted] …\n" + body[-45_000:]
                return ToolResult(
                    content=f"[exit code {proc.returncode} · {ms}ms]\n{body}",
                    display=f"run_command · exit {proc.returncode}",
                    ok=(proc.returncode == 0),
                )
            except subprocess.TimeoutExpired:
                _kill_process_tree(proc)
                proc.communicate()
                return ToolResult(
                    content=f"[timed out after {timeout_s:.1f}s]",
                    display=f"run_command · timed out",
                    ok=False,
                )

        return await asyncio.to_thread(_exec_sync)

    async def task_list(args: Dict[str, Any]) -> ToolResult:
        action = str(args.get("action") or "show").lower()
        if action == "set_goal" and args.get("goal"):
            task_store.set_goal(str(args["goal"]))
        elif action == "add":
            if args.get("goal"):
                task_store.set_goal(str(args["goal"]))
            titles = args.get("titles")
            if isinstance(titles, list):
                for t_title in titles:
                    task_store.add(str(t_title))
            elif args.get("title"):
                task_store.add(str(args["title"]), str(args.get("note") or ""))
        elif action == "update" and args.get("id"):
            task_store.update(str(args["id"]), args.get("status"), args.get("note"))
        elif action == "clear":
            task_store.clear()
        return ToolResult(task_store.memory_block(), "task_list · updated", True)

    async def web_fetch(args: Dict[str, Any]) -> ToolResult:
        url = str(args.get("url") or "").strip()
        if not url.startswith(("http://", "https://")):
            return ToolResult("Error: url must start with http:// or https://", "web_fetch · invalid", False)
        if env.get("DEEPCODE_ALLOW_PRIVATE_URLS") != "1" and _is_private_host(url):
            return ToolResult("Error: private or local addresses are refused (set DEEPCODE_ALLOW_PRIVATE_URLS=1 to allow).", "web_fetch · blocked", False)

        def _fetch() -> ToolResult:
            req = urllib.request.Request(url, headers={"User-Agent": "deepseek-deepcode"})
            private_ok = env.get("DEEPCODE_ALLOW_PRIVATE_URLS") == "1"
            opener = urllib.request.build_opener(*([] if private_ok else [_PublicOnlyRedirects()]))
            with opener.open(req, timeout=20) as resp:
                raw = resp.read(200_000).decode("utf-8", errors="replace")
            return ToolResult(raw[:40_000], f"web_fetch {url[:40]} · ok", True)

        try:
            return await asyncio.to_thread(_fetch)
        except Exception as exc:
            return ToolResult(f"Error: {exc}", f"web_fetch · failed", False)

    defs = [
        ToolDefinition(
            name="read_file",
            description="Read a UTF-8 text file inside the working directory with 1-based line numbers.",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "File path relative to cwd."},
                    "start_line": {"type": "integer"},
                    "end_line": {"type": "integer"},
                },
                "required": ["path"],
            },
            execute=read_file,
            kind="read",
            confirm=False,
        ),
        ToolDefinition(
            name="list_dir",
            description="List a directory tree inside the working directory (skips .git, node_modules, __pycache__).",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "depth": {"type": "integer"},
                },
            },
            execute=list_dir,
            kind="read",
            confirm=False,
        ),
        ToolDefinition(
            name="search_files",
            description="Search file contents inside the working directory using a regular expression.",
            parameters={
                "type": "object",
                "properties": {
                    "pattern": {"type": "string"},
                    "path": {"type": "string"},
                    "glob": {"type": "string"},
                    "max_results": {"type": "integer"},
                },
                "required": ["pattern"],
            },
            execute=search_files,
            kind="read",
            confirm=False,
        ),
        ToolDefinition(
            name="edit_file",
            description="Replace an exact string in an existing UTF-8 file inside the working directory.",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "old_string": {"type": "string"},
                    "new_string": {"type": "string"},
                    "replace_all": {"type": "boolean"},
                },
                "required": ["path", "old_string", "new_string"],
            },
            execute=edit_file,
            kind="write",
            confirm=True,
        ),
        ToolDefinition(
            name="write_file",
            description="Create a new file or replace an existing UTF-8 file inside the working directory.",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
            execute=write_file,
            kind="write",
            confirm=True,
        ),
        ToolDefinition(
            name="run_command",
            description="Run a shell command in the working directory and return its exit code and output.",
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "timeout_ms": {"type": "integer"},
                },
                "required": ["command"],
            },
            execute=run_command,
            kind="exec",
            confirm=True,
        ),
        ToolDefinition(
            name="task_list",
            description="Manage the persistent task memory checklist (.deepcode/tasks.json).",
            parameters={
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["show", "set_goal", "add", "update", "clear"]},
                    "goal": {"type": "string"},
                    "title": {"type": "string"},
                    "titles": {"type": "array", "items": {"type": "string"}},
                    "id": {"type": "string"},
                    "status": {"type": "string"},
                    "note": {"type": "string"},
                },
            },
            execute=task_list,
            kind="memory",
            confirm=False,
        ),
        ToolDefinition(
            name="web_fetch",
            description="Fetch text content from a public HTTP/HTTPS URL.",
            parameters={
                "type": "object",
                "properties": {"url": {"type": "string"}},
                "required": ["url"],
            },
            execute=web_fetch,
            kind="read",
            confirm=False,
        ),
    ]
    return {d.name: d for d in defs}
