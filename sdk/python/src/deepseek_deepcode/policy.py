"""Granular approval policies and HITL approval callback resolution."""
from __future__ import annotations

import inspect
import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set

SHELL_TOOLS = frozenset({"run_command", "cloud_cli", "kubectl_cli"})
WRITE_TOOLS = frozenset({"edit_file", "write_file", "document_edit", "document_write", "drawio_create", "mermaid_create"})
DANGEROUS_SHELL_RE = re.compile(r"[;&|><`$()\r\n\x00%!]")


@dataclass
class ApprovalPolicy:
    """Scoped approval rules for confirm tools."""

    auto_approve: bool = False
    approve_edits: Optional[bool] = None
    approve_shell: Optional[bool] = None
    allowed_commands: List[str] = field(default_factory=list)

    def to_rpc_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"autoApprove": self.auto_approve}
        if self.approve_edits is not None:
            out["approveEdits"] = self.approve_edits
        if self.approve_shell is not None:
            out["approveShell"] = self.approve_shell
        if self.allowed_commands:
            out["allowedCommands"] = list(self.allowed_commands)
        return out


def parse_allowed_commands(raw: Optional[str]) -> List[str]:
    if not raw or not raw.strip():
        return []
    text = raw.strip()
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(x).strip() for x in parsed if str(x).strip()]
        except json.JSONDecodeError:
            pass
    return [part.strip() for part in text.split(",") if part.strip()]


def tokenize_command(command: str) -> Optional[List[str]]:
    """Tokenize a single shell command without executing it.

    Returns None when dangerous shell metacharacters, command chaining,
    redirection, subshells, variable substitution, or unclosed quotes are found.
    """
    if not isinstance(command, str):
        return None
    text = command.strip()
    if not text or DANGEROUS_SHELL_RE.search(text):
        return None

    tokens: List[str] = []
    cur: List[str] = []
    quote: Optional[str] = None
    has_token = False
    i = 0
    n = len(text)

    while i < n:
        ch = text[i]
        if quote is not None:
            if ch == quote:
                quote = None
            elif ch == "\\" and quote == '"' and i + 1 < n and text[i + 1] in ('"', "\\"):
                i += 1
                cur.append(text[i])
            else:
                cur.append(ch)
            i += 1
            continue

        if ch in ('"', "'"):
            quote = ch
            has_token = True
            i += 1
            continue
        if ch in (" ", "\t"):
            if has_token:
                tokens.append("".join(cur))
                cur = []
                has_token = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n and text[i + 1] in (" ", '"', "'"):
            i += 1
            cur.append(text[i])
            has_token = True
            i += 1
            continue
        cur.append(ch)
        has_token = True
        i += 1

    if quote is not None:
        return None
    if has_token:
        tokens.append("".join(cur))
    return tokens if tokens else None


def _token_matches(actual: str, pattern: str, is_first: bool) -> bool:
    if actual == pattern:
        return True
    if is_first and "/" not in pattern and "\\" not in pattern:
        if "/" in actual or "\\" in actual:
            return False
        if os.name == "nt":
            norm_a = re.sub(r"\.exe$", "", actual, flags=re.IGNORECASE).lower()
            norm_p = re.sub(r"\.exe$", "", pattern, flags=re.IGNORECASE).lower()
            return norm_a == norm_p
    return False


def is_command_allowed(command: str, allowed_commands: Sequence[str]) -> bool:
    """True iff `command` is a single safe command matching an allowed prefix."""
    if not allowed_commands:
        return False
    cmd_tokens = tokenize_command(command)
    if not cmd_tokens:
        return False

    for raw_pat in allowed_commands:
        pat_tokens = tokenize_command(raw_pat)
        if not pat_tokens or len(cmd_tokens) < len(pat_tokens):
            continue
        if all(_token_matches(cmd_tokens[i], pat_tokens[i], i == 0) for i in range(len(pat_tokens))):
            return True
    return False


def command_string_for_tool(tool_name: str, args: Dict[str, Any]) -> Optional[str]:
    if tool_name == "run_command":
        cmd = args.get("command")
        return cmd if isinstance(cmd, str) else None
    if tool_name == "cloud_cli":
        provider = str(args.get("provider", "")).strip()
        rest = args.get("args")
        parts = [str(x) for x in rest] if isinstance(rest, list) else []
        return " ".join([provider, *parts]) if provider else None
    if tool_name == "kubectl_cli":
        rest = args.get("args")
        parts = [str(x) for x in rest] if isinstance(rest, list) else []
        return " ".join(["kubectl", *parts])
    return None


_SECRET_FILE = re.compile(
    r"^(\.env(\..+)?|.+\.env|[._]netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|credentials(\.json)?|client_secret.*\.json|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$",
    re.I,
)
_TEMPLATE = re.compile(r"\.(example|sample|template|dist)$", re.I)
#: Tools that send text of the model's choosing to an address of its choosing, without asking.
SENDS_OUT = {"web_fetch", "web_search", "header_audit", "a2a_agent_card"}


def is_secret_file(file: Path) -> bool:
    """Whether a file is known by its name, or by the name it links to, to hold passwords or keys."""
    names = [str(file)]
    try:
        names.append(str(file.resolve()))
    except (OSError, RuntimeError):
        pass
    for full in names:
        name = re.sub(r"(?<=.):.*$", "", full.replace("\\", "/").rsplit("/", 1)[-1]).rstrip(". ")
        if _SECRET_FILE.match(name) and not _TEMPLATE.search(name):
            return True
    return False


def secret_file_in(args: Dict[str, Any], cwd: Path) -> Optional[str]:
    """The secret file that the arguments of a tool name, or None."""
    for key, value in args.items():
        if not re.search("file|path", key, re.I):
            continue
        for v in value if isinstance(value, list) else [value]:
            if isinstance(v, str) and v.strip() and is_secret_file(cwd / v.strip()):
                return v.strip()
    return None


def command_names_secret(command: Any, cwd: Path) -> bool:
    """Whether a shell command names a secret file, so that its output may show one."""
    return isinstance(command, str) and any(w and is_secret_file(cwd / w.rstrip("*?")) for w in re.split(r"""[\s"'`;|&<>()=,]+""", command))


def evaluate_approval_policy(
    policy: ApprovalPolicy,
    tool_name: str,
    tool_kind: str,
    confirm: bool,
    args: Dict[str, Any],
    session_allow: Optional[Set[str]] = None,
) -> str:
    """Return ``'allow'`` or ``'ask'`` for a tool call under ``policy``."""
    if not confirm:
        return "allow"
    if session_allow and tool_name in session_allow:
        return "allow"

    if tool_kind == "write" or tool_name in WRITE_TOOLS:
        if policy.approve_edits is True:
            return "allow"
        if policy.approve_edits is False:
            return "ask"

    if tool_name in SHELL_TOOLS:
        cmd_str = command_string_for_tool(tool_name, args)
        if cmd_str and policy.allowed_commands and is_command_allowed(cmd_str, policy.allowed_commands):
            return "allow"
        if policy.approve_shell is True:
            return "allow"
        if policy.approve_shell is False:
            return "ask"

    return "allow" if policy.auto_approve else "ask"


def _normalize_decision(raw: Any) -> Dict[str, Any]:
    if raw is True:
        return {"decision": "yes"}
    if raw is False or raw is None:
        return {"decision": "no"}
    if isinstance(raw, str):
        low = raw.strip().lower()
        if low in ("yes", "y", "allow", "true"):
            return {"decision": "yes"}
        if low in ("always", "a"):
            return {"decision": "always"}
        if low.startswith("feedback:"):
            fb = raw.split(":", 1)[1].strip()
            return {"decision": "feedback", "text": fb} if fb else {"decision": "no"}
        return {"decision": "no"}
    if isinstance(raw, tuple) and len(raw) >= 2:
        approved = bool(raw[0])
        if approved:
            return {"decision": "yes"}
        fb = str(raw[1]).strip()
        return {"decision": "feedback", "text": fb} if fb else {"decision": "no"}
    if isinstance(raw, dict):
        if "decision" in raw:
            dec = str(raw["decision"]).strip().lower()
            if dec in ("yes", "no", "always"):
                return {"decision": dec}
            if dec == "feedback":
                fb = str(raw.get("text") or raw.get("feedback") or "").strip()
                return {"decision": "feedback", "text": fb} if fb else {"decision": "no"}
        approved = raw.get("approved")
        if approved is True:
            return {"decision": "always" if raw.get("always") else "yes"}
        fb = str(raw.get("feedback") or raw.get("text") or "").strip()
        if fb:
            return {"decision": "feedback", "text": fb}
        return {"decision": "no"}
    return {"decision": "no"}


async def resolve_approval_callback(
    callback: Callable[..., Any],
    tool_name: str,
    args: Dict[str, Any],
    context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Invoke a sync or async HITL approval callback with 2 or 3 arguments."""
    try:
        sig = inspect.signature(callback)
        positional = [
            p
            for p in sig.parameters.values()
            if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        ]
        has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values())
        if len(positional) >= 3 or has_varargs:
            result = callback(tool_name, args, context or {})
        else:
            result = callback(tool_name, args)
    except (TypeError, ValueError):
        result = callback(tool_name, args)

    if inspect.isawaitable(result):
        result = await result
    return _normalize_decision(result)
