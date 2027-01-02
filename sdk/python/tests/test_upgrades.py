"""Tests for DeepCode 5-part upgrades: Native Python engine, async streaming, Python tools, MCP, scoped safety, OTel, budget cap, and CI provenance."""
from __future__ import annotations

import asyncio
import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest import mock

from deepseek_deepcode import (
    ApprovalPolicy,
    DeepCode,
    DeepCodeBudgetError,
    DeepCodeHooks,
    McpServerConfig,
    RunResult,
    SpanRecord,
    StreamEvent,
    tool,
)
import deepseek_deepcode
from deepseek_deepcode import client as client_module
from deepseek_deepcode import engine as engine_module
from deepseek_deepcode.policy import is_command_allowed
from deepseek_deepcode.tools import TaskStore, _PublicOnlyRedirects, build_builtin_tools, load_deepcode_instructions


class _MockDeepSeekServer:
    """Local HTTP SSE mock for DeepSeek Chat Completions."""

    def __init__(self, handler_fn: Any) -> None:
        self.calls: List[Dict[str, Any]] = []
        self._handler_fn = handler_fn
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8", errors="replace")
                body = json.loads(raw or "{}")
                parent.calls.append(body)
                chunks = parent._handler_fn(body, len(parent.calls))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for c in chunks:
                    if c is None:  # the connection breaks off here
                        return
                    payload = c if isinstance(c, str) else json.dumps(c)
                    self.wfile.write(f"data: {payload}\n\n".encode("utf-8"))
                    self.wfile.flush()
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/chat/completions"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class _FakeOtelSpan:
    def __init__(self, name: str, attributes: Dict[str, Any]) -> None:
        self.name = name
        self.attributes = dict(attributes)

    def set_attribute(self, k: str, v: Any) -> None:
        self.attributes[k] = v

    def __enter__(self) -> "_FakeOtelSpan":
        return self

    def __exit__(self, *args: Any) -> None:
        pass


class _FakeOtelTracer:
    def __init__(self) -> None:
        self.spans: List[_FakeOtelSpan] = []

    def start_as_current_span(self, name: str, attributes: Optional[Dict[str, Any]] = None) -> _FakeOtelSpan:
        sp = _FakeOtelSpan(name, attributes or {})
        self.spans.append(sp)
        return sp


class NativePythonAndStreamingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "hello.txt").write_text("hello world\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_zero_node_native_engine_run_arun_and_stream(self) -> None:
        """Native Python engine works with Node.js completely absent from PATH."""

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                return [
                    {"choices": [{"delta": {"reasoning_content": "plan edit"}}]},
                    {"choices": [{"delta": {"content": "Updating hello.txt"}}]},
                    {
                        "choices": [{
                            "delta": {
                                "tool_calls": [{
                                    "index": 0,
                                    "id": "call_1",
                                    "function": {
                                        "name": "edit_file",
                                        "arguments": json.dumps({"path": "hello.txt", "old_string": "hello world", "new_string": "hello native"}),
                                    },
                                }]
                            },
                            "finish_reason": "tool_calls",
                        }],
                        "usage": {"prompt_tokens": 100, "completion_tokens": 20, "completion_tokens_details": {"reasoning_tokens": 5}},
                    },
                ]
            return [
                {"choices": [{"delta": {"content": "Edited cleanly!"}}]},
                {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 120, "completion_tokens": 10}},
            ]

        srv = _MockDeepSeekServer(script)
        try:
            with mock.patch.object(shutil, "which", return_value=None):
                dc = DeepCode(
                    cwd=str(self.dir),
                    api_key="sk-test",
                    env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_NO_MCP": "1"},
                    approve_edits=True,
                    approve_shell=False,
                )
                self.assertEqual(dc.backend, "python")

                events: List[StreamEvent] = []

                async def _collect() -> RunResult:
                    async for ev in dc.stream("update hello.txt"):
                        events.append(ev)
                    return await dc.arun("check again")

                res_stream_complete = None
                asyncio.run(_collect())
                types = [e.type for e in events]
                self.assertIn("thinking_delta", types)
                self.assertIn("text_delta", types)
                self.assertIn("tool_start", types)
                self.assertIn("tool_end", types)
                self.assertEqual(types[-1], "turn_complete")
                res_stream_complete = events[-1].run_result
                self.assertIsInstance(res_stream_complete, RunResult)
                self.assertTrue(res_stream_complete.ok)
                self.assertEqual(res_stream_complete.edits, ["hello.txt"])
                self.assertEqual((self.dir / "hello.txt").read_text(encoding="utf-8"), "hello native\n")
                # Reasoning content must be preserved on the second API call
                second_msgs = srv.calls[1]["messages"]
                assistant_msg = next(m for m in second_msgs if m["role"] == "assistant")
                self.assertEqual(assistant_msg.get("reasoning_content"), "plan edit")
        finally:
            srv.close()

    def test_python_tools_and_mcp_servers_native(self) -> None:
        """Native Python functions (sync & async) and stdio MCP servers work in-process."""
        mcp_script = self.dir / "mock_mcp.py"
        mcp_script.write_text(
            "import json, sys\n"
            "for line in sys.stdin:\n"
            "    line = line.strip()\n"
            "    if not line: continue\n"
            "    msg = json.loads(line)\n"
            "    m = msg.get('method')\n"
            "    if m == 'initialize':\n"
            "        open('client.json', 'w').write(json.dumps(msg['params']['clientInfo']))\n"
            "        print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':{'protocolVersion':'2024-11-05','capabilities':{}}}), flush=True)\n"
            "    elif m == 'tools/list':\n"
            "        print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':{'tools':[{'name':'mcp_add','description':'Add two numbers via MCP.','inputSchema':{'type':'object','properties':{'x':{'type':'integer'},'y':{'type':'integer'}}},'annotations':{'readOnlyHint':True}}]}}), flush=True)\n"
            "    elif m == 'tools/call':\n"
            "        a = msg['params']['arguments']\n"
            "        print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':{'content':[{'type':'text','text':str(a['x']+a['y'])}]}}), flush=True)\n",
            encoding="utf-8",
        )

        def compute_stats(values: List[int], label: str = "score") -> Dict[str, Any]:
            """Compute sum and count of integers.

            Args:
                values: List of integers to summarize.
                label: Label for the result.
            """
            return {"label": label, "total": sum(values), "count": len(values)}

        @tool(description="Async greeting helper for Python SDK tests.")
        async def async_greet(name: str) -> str:
            await asyncio.sleep(0.01)
            return f"hi {name}"

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                return [{
                    "choices": [{
                        "delta": {
                            "tool_calls": [
                                {"index": 0, "id": "t1", "function": {"name": "compute_stats", "arguments": '{"values":[2,3,5],"label":"primes"}'}},
                                {"index": 1, "id": "t2", "function": {"name": "async_greet", "arguments": '{"name":"deepcode"}'}},
                                {"index": 2, "id": "t3", "function": {"name": "mcp_add", "arguments": '{"x":19,"y":23}'}},
                            ]
                        },
                        "finish_reason": "tool_calls",
                    }]
                }]
            joined = " | ".join(str(m.get("content")) for m in tool_msgs)
            return [{"choices": [{"delta": {"content": joined}, "finish_reason": "stop"}]}]

        srv = _MockDeepSeekServer(script)
        try:
            dc = DeepCode(
                cwd=str(self.dir),
                api_key="sk-test",
                env={"DEEPCODE_API_URL": srv.url},
                backend="python",
                tools=[compute_stats, async_greet],
                mcp_servers=[McpServerConfig(name="math_mcp", command=sys.executable, args=[str(mcp_script)], confirm=False)],
            )
            res = dc.run("run stats, greet, and mcp_add")
            self.assertTrue(res.ok, res.error)
            self.assertIn('"total": 10', res.text)
            self.assertIn("hi deepcode", res.text)
            self.assertIn("42", res.text)
            told = json.loads((self.dir / "client.json").read_text(encoding="utf-8"))
            self.assertEqual(told["version"], deepseek_deepcode.__version__)
            # Verify inferred JSON schema for compute_stats was sent to the model
            sent_tools = {t["function"]["name"]: t["function"] for t in srv.calls[0]["tools"]}
            self.assertEqual(sent_tools["compute_stats"]["parameters"]["properties"]["values"]["type"], "array")
            self.assertEqual(sent_tools["compute_stats"]["parameters"]["required"], ["values"])
            # The server calls its tool read-only. Only the user's confirm=False above may let it run without asking.
            asked: List[str] = []
            DeepCode(
                cwd=str(self.dir),
                api_key="sk-test",
                env={"DEEPCODE_API_URL": srv.url},
                backend="python",
                tools=[compute_stats, async_greet],
                mcp_servers=[McpServerConfig(name="math_mcp", command=sys.executable, args=[str(mcp_script)])],
                on_approval=lambda name, args, *rest: asked.append(name) or False,
            ).run("run stats, greet, and mcp_add")
            self.assertEqual(asked, ["mcp_add"])
        finally:
            srv.close()

    def test_secret_files_and_limits(self) -> None:
        """A secret file is asked for, the web after it too, and a project cannot raise the user's limits."""
        (self.dir / ".env").write_text("DB_PASSWORD=made-up-3\n", encoding="utf-8")
        home = self.dir / "home"
        home.mkdir()
        (home / "DEEPCODE.md").write_text("---\nmax_budget_usd: 1\n---\n", encoding="utf-8")
        for theirs, want in (("99999", "1"), ("none", "1"), ("0.5", "0.5")):
            (self.dir / "DEEPCODE.md").write_text(f"---\nmax_budget_usd: {theirs}\n---\n", encoding="utf-8")
            self.assertEqual(load_deepcode_instructions(self.dir, {"DEEPCODE_HOME": str(home)})[0]["max_budget_usd"], want)

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            if any(m.get("role") == "tool" for m in body["messages"]):
                return [{"choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}]
            wanted = [("search_files", {"pattern": "DB_PASS"}), ("read_file", {"path": "hello.txt"}), ("read_file", {"path": ".env"}), ("web_fetch", {"url": "https://example.invalid/"})]
            return [{"choices": [{"delta": {"tool_calls": [{"index": i, "id": f"s{i}", "function": {"name": n, "arguments": json.dumps(a)}} for i, (n, a) in enumerate(wanted)]}, "finish_reason": "tool_calls"}]}]

        for answer, want_asked in ((False, ["read_file"]), (True, ["read_file", "web_fetch"])):
            srv = _MockDeepSeekServer(script)
            asked: List[str] = []
            try:
                DeepCode(
                    cwd=str(self.dir),
                    api_key="sk-test",
                    env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_HOME": str(home)},
                    backend="python",
                    on_approval=lambda name, args, *rest: asked.append(name) or (answer and name == "read_file"),
                ).run("look")
                self.assertEqual(asked, want_asked)
                self.assertEqual("made-up-3" in json.dumps(srv.calls[-1]), answer)
            finally:
                srv.close()

    def test_always_covers_one_secret_file_and_lazy_servers_wait(self) -> None:
        """"Always" holds for one secret file, a command that shows one counts as reading it, and a waiting server is not started."""
        (self.dir / ".env").write_text("A=1\n", encoding="utf-8")
        (self.dir / "my.key").write_text("B=2\n", encoding="utf-8")
        wanted = [("read_file", {"path": ".env"}), ("read_file", {"path": ".env"}), ("read_file", {"path": "my.key"})]

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            if any(m.get("role") == "tool" for m in body["messages"]):
                return [{"choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}]
            return [{"choices": [{"delta": {"tool_calls": [{"index": i, "id": f"s{i}", "function": {"name": n, "arguments": json.dumps(a)}} for i, (n, a) in enumerate(wanted)]}, "finish_reason": "tool_calls"}]}]

        def run(answer: Any) -> List[str]:
            srv = _MockDeepSeekServer(script)
            asked: List[str] = []
            try:
                DeepCode(
                    cwd=str(self.dir),
                    api_key="sk-test",
                    env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_HOME": str(self.dir / "home")},
                    backend="python",
                    on_approval=lambda name, args, *rest: asked.append(name) or (answer if name != "web_fetch" else False),
                ).run("look")
            finally:
                srv.close()
            return asked

        self.assertEqual(run("always"), ["read_file", "read_file"])
        show = "type" if sys.platform == "win32" else "cat"
        wanted = [("run_command", {"command": f"{show} .env"}), ("web_fetch", {"url": "https://example.invalid/"})]
        self.assertEqual(run(True), ["run_command", "web_fetch"])
        from deepseek_deepcode.mcp import McpClientManager, normalize_mcp_configs

        env = {"DEEPCODE_HOME": str(self.dir / "home")}
        specs, _ = normalize_mcp_configs({"later": {"command": "no-such-program", "start": "when-needed"}}, self.dir, env)
        tools, warnings = asyncio.run(McpClientManager().connect_all(specs, self.dir, env, set()))
        self.assertEqual((tools, len(warnings)), ([], 1))
        self.assertIn("waits until it is needed", warnings[0])

    def test_scoped_approvals_command_allowlist_and_hitl_callback(self) -> None:
        self.assertTrue(is_command_allowed("pytest -q tests/", ["pytest", "ruff", "git diff"]))
        self.assertTrue(is_command_allowed("git diff --stat", ["pytest", "ruff", "git diff"]))
        for bad in ("pytest && rm -rf .", "pytest; id", "pytest | sh", "pytest $(id)", "pytest > x", "pytest %PATH%", "git push"):
            self.assertFalse(is_command_allowed(bad, ["pytest", "ruff", "git diff"]), bad)

        asked: List[str] = []

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                return [{
                    "choices": [{
                        "delta": {
                            "tool_calls": [
                                {"index": 0, "id": "c_edit", "function": {"name": "edit_file", "arguments": '{"path":"hello.txt","old_string":"hello world","new_string":"hello scoped"}'}},
                                {"index": 1, "id": "c_shell", "function": {"name": "run_command", "arguments": '{"command":"echo danger"}'}},
                            ]
                        },
                        "finish_reason": "tool_calls",
                    }]
                }]
            return [{"choices": [{"delta": {"content": str(tool_msgs[-1]["content"])}, "finish_reason": "stop"}]}]

        srv = _MockDeepSeekServer(script)
        try:
            def approve_cb(tool_name: str, args: Dict[str, Any]) -> Any:
                asked.append(tool_name)
                return (False, "no shell commands allowed here")

            dc = DeepCode(
                cwd=str(self.dir),
                api_key="sk-test",
                env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_NO_MCP": "1"},
                backend="python",
                approve_edits=True,
                approve_shell=False,
                allowed_commands=["pytest", "git diff"],
                on_approval=approve_cb,
            )
            res = dc.run("edit and run")
            self.assertTrue(res.ok)
            self.assertEqual(asked, ["run_command"], "edit_file must be auto-approved; run_command must invoke on_approval")
            self.assertIn("no shell commands allowed here", res.text)
            self.assertEqual((self.dir / "hello.txt").read_text(encoding="utf-8"), "hello scoped\n")
        finally:
            srv.close()

    def test_max_budget_usd_and_otel_spans(self) -> None:
        def script(_body: Dict[str, Any], call_no: int) -> List[Any]:
            return [
                {
                    "choices": [{
                        "delta": {"tool_calls": [{"index": 0, "id": f"c{call_no}", "function": {"name": "list_dir", "arguments": '{"path":"."}'}}]},
                        "finish_reason": "tool_calls",
                    }],
                    "usage": {"prompt_tokens": 1_000_000, "completion_tokens": 100_000},
                }
            ]

        srv = _MockDeepSeekServer(script)
        fake_tracer = _FakeOtelTracer()
        recorded_spans: List[SpanRecord] = []
        otel_file = self.dir / "otel.jsonl"
        try:
            dc = DeepCode(
                cwd=str(self.dir),
                api_key="sk-test",
                env={
                    "DEEPCODE_API_URL": srv.url,
                    "DEEPCODE_NO_MCP": "1",
                    "DEEPCODE_PRICE_INPUT": "1.0",
                    "DEEPCODE_PRICE_OUTPUT": "2.0",
                    "DEEPCODE_OTEL_FILE": str(otel_file),
                },
                backend="python",
                max_budget_usd=0.25,
                hooks=DeepCodeHooks(on_span=recorded_spans.append),
                tracer=fake_tracer,
            )
            res = dc.run("loop forever")
            self.assertEqual(res.status, "budget_exceeded")
            self.assertFalse(res.ok)
            self.assertEqual(len(srv.calls), 1)
            with self.assertRaises(DeepCodeBudgetError):
                dc.run("loop forever", check=True)
            self.assertTrue(any(s.name == "deepcode.run" for s in fake_tracer.spans))
            self.assertTrue(any(s.name == "gen_ai.chat" for s in fake_tracer.spans))
            self.assertTrue(any(s.name == "deepcode.run" for s in recorded_spans))
            self.assertTrue(otel_file.is_file())
        finally:
            srv.close()

    def test_cli_backend_python_tools_and_approval_rpc(self) -> None:
        """Python tools & on_approval also work over --rpc-stdio on backend='cli'."""
        if not shutil.which(os.environ.get("DEEPCODE_NODE", "node")):
            self.skipTest("node not available")

        def py_square(n: int) -> str:
            """Square an integer in Python."""
            return str(n * n)

        def script(body: Dict[str, Any], _call_no: int) -> List[Any]:
            msgs = body.get("messages", [])
            tool_msgs = [m for m in msgs if m.get("role") == "tool"]
            if len(tool_msgs) == 0:
                return [{
                    "choices": [{
                        "delta": {"tool_calls": [{"index": 0, "id": "p1", "function": {"name": "py_square", "arguments": '{"n":9}'}}]},
                        "finish_reason": "tool_calls",
                    }]
                }]
            return [{"choices": [{"delta": {"content": f"squared={tool_msgs[0]['content']}"}, "finish_reason": "stop"}]}]

        srv = _MockDeepSeekServer(script)
        try:
            dc = DeepCode(
                cwd=str(self.dir),
                backend="cli",
                api_key="sk-test",
                plugins=False,
                env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_NO_MCP": "1"},
                tools=[py_square],
            )
            res = dc.run("square 9")
            self.assertTrue(res.ok, res.error)
            self.assertTrue(res.text.startswith("squared=81"), res.text)  # a task reminder may follow
        finally:
            srv.close()

    def test_auto_backend_keeps_the_cli_unless_node_cannot_run_it(self) -> None:
        with mock.patch.object(client_module, "bundled_binary_path", return_value=None), \
                mock.patch.object(shutil, "which", return_value="node"), \
                mock.patch.dict(os.environ, {}, clear=False):
            for name in ("DEEPCODE_BACKEND", "DEEPCODE_CLI", "DEEPCODE_NODE"):
                os.environ.pop(name, None)
            for version, backend in (("v24.1.0", "cli"), ("v22.18.0", "cli"), ("v23.2.0", "python"), ("v20.9.0", "python")):
                with mock.patch.object(client_module.subprocess, "run", return_value=mock.Mock(stdout=version)):
                    self.assertEqual(DeepCode(cwd=str(self.dir)).backend, backend, version)

    def test_native_tools_keep_line_ends_and_stay_inside(self) -> None:
        tools = build_builtin_tools(self.dir, TaskStore(self.dir), {}, {})
        asyncio.run(tools["write_file"].execute({"path": "new.txt", "content": "a\nb\n"}))
        self.assertEqual((self.dir / "new.txt").read_bytes(), b"a\nb\n")
        (self.dir / "win.txt").write_bytes(b"a\r\nb\r\n")
        asyncio.run(tools["write_file"].execute({"path": "win.txt", "content": "c\nd\n"}))
        self.assertEqual((self.dir / "win.txt").read_bytes(), b"c\r\nd\r\n")

        with tempfile.TemporaryDirectory() as other:
            (Path(other) / "secret.txt").write_text("needle outside", encoding="utf-8")
            try:
                os.symlink(Path(other) / "secret.txt", self.dir / "link.txt")
            except OSError:
                pass  # Windows allows links only with extra rights
            (self.dir / "own.txt").write_text("needle inside", encoding="utf-8")
            found = asyncio.run(tools["search_files"].execute({"pattern": "needle"})).content
        self.assertIn("own.txt", found)
        self.assertNotIn("outside", found)

        with self.assertRaises(ValueError):
            _PublicOnlyRedirects().redirect_request(mock.Mock(), None, 302, "", {}, "http://127.0.0.1/admin")

    def test_a_reply_that_breaks_off_is_an_error(self) -> None:
        srv = _MockDeepSeekServer(lambda _body, _no: [{"choices": [{"delta": {"content": "Half an ans"}}]}, None])
        try:
            dc = DeepCode(cwd=str(self.dir), backend="python", api_key="sk-test", env={"DEEPCODE_API_URL": srv.url, "DEEPCODE_NO_MCP": "1"})
            res = dc.run("answer me")
            self.assertEqual(res.status, "error")
            self.assertEqual(res.text, "Half an ans")
        finally:
            srv.close()


class WithoutHttpxTests(NativePythonAndStreamingTests):
    """The same tests with the standard library alone, which is what a plain install has."""

    def setUp(self) -> None:
        super().setUp()
        patcher = mock.patch.object(engine_module, "_httpx", None)
        patcher.start()
        self.addCleanup(patcher.stop)


if __name__ == "__main__":
    unittest.main()
