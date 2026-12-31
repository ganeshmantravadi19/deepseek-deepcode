"""deepseek-deepcode — Python SDK for deepcode, the DeepSeek coding agent.

Drives the bundled CLI when Node.js 22.18+ is there, and otherwise a smaller
native Python engine (``backend="auto"``, ``"cli"`` or ``"python"``). Supports
real-time async streaming (``dc.stream()``, ``dc.arun()``), native Python
tools (``tools=[my_fn]``), MCP servers (``mcp_servers=[...]``), granular
approval policies (``approve_edits``, ``approve_shell``, ``allowed_commands``,
``on_approval``), OpenTelemetry spans, and ``max_budget_usd`` cost caps.
"""

from .client import (
    DeepCode,
    DeepCodeBudgetError,
    DeepCodeError,
    DeepCodeNotFoundError,
    RunResult,
    bundled_binary_path,
    bundled_cli_path,
)
from .engine import StreamEvent
from .mcp import McpServerConfig
from .policy import ApprovalPolicy
from .telemetry import DeepCodeHooks, SpanRecord
from .tools import ToolDefinition, ToolResult, tool

__version__ = "1.3.0"
__all__ = [
    "ApprovalPolicy",
    "DeepCode",
    "DeepCodeBudgetError",
    "DeepCodeError",
    "DeepCodeHooks",
    "DeepCodeNotFoundError",
    "McpServerConfig",
    "RunResult",
    "SpanRecord",
    "StreamEvent",
    "ToolDefinition",
    "ToolResult",
    "bundled_binary_path",
    "bundled_cli_path",
    "tool",
    "__version__",
]
