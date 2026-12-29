"""Unit tests for the deepseek-deepcode Python SDK (no network needed)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from deepseek_deepcode import DeepCode, DeepCodeError, DeepCodeNotFoundError, RunResult, __version__, bundled_cli_path


def write_script(directory: Path, name: str, body: str) -> Path:
    p = directory / name
    p.write_text(body, encoding="utf-8")
    return p


class FakeCliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.argv_log = self.dir / "argv.json"
        self.ok_cli = write_script(
            self.dir,
            "ok.mjs",
            "import fs from 'node:fs';\n"
            f"fs.writeFileSync({json.dumps(str(self.argv_log))}, JSON.stringify([...process.argv.slice(2), 'stdin:' + fs.readFileSync(0, 'utf8')]));\n"
            "console.log(JSON.stringify({status:'done', text:'pong', tools:[{name:'read_file', ok:true}], edits:['a.txt'], usage:{prompt_tokens:10}, cost_usd:0.001, model:'deepseek-flash', turns:1}));\n",
        )
        self.env_cli = write_script(
            self.dir,
            "env.mjs",
            "console.log(JSON.stringify({status:'done', text:(process.env.DEEPCODE_TEST_MARK||'')+'|'+(process.env.DEEPSEEK_API_KEY||'')}));\n",
        )
        self.err_cli = write_script(
            self.dir,
            "err.mjs",
            "console.log(JSON.stringify({status:'error', error:'boom', text:''})); process.exit(1);\n",
        )
        self.bad_cli = write_script(self.dir, "bad.mjs", "console.log('not json at all');\n")
        self.silent_cli = write_script(self.dir, "silent.mjs", "process.exit(4);\n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_run_parses_json_and_builds_command(self) -> None:
        dc = DeepCode(cwd=str(self.dir), model="deepseek-flash", api_key="sk-test", cli=str(self.ok_cli))
        res = dc.run("say -p hello", auto_approve=True)
        self.assertIsInstance(res, RunResult)
        self.assertEqual(res.status, "done")
        self.assertTrue(res.ok)
        self.assertEqual(res.text, "pong")
        self.assertEqual(res.tool_names, ["read_file"])
        self.assertEqual(res.edits, ["a.txt"])
        self.assertEqual(res.usage["prompt_tokens"], 10)
        self.assertAlmostEqual(res.cost_usd, 0.001)
        argv = json.loads(self.argv_log.read_text(encoding="utf-8"))
        self.assertEqual(argv[:3], ["-p", "--json", "--cwd"])
        self.assertIn("--model", argv)
        self.assertIn("--auto-approve", argv)
        self.assertEqual(argv[-1], "stdin:say -p hello")
        self.assertEqual(dc.ask("hi", auto_approve=False), "pong")
        argv2 = json.loads(self.argv_log.read_text(encoding="utf-8"))
        self.assertNotIn("--auto-approve", argv2)
        self.assertEqual(argv2[-1], "stdin:hi")

    def test_long_prompt_arrives_unchanged(self) -> None:
        prompt = "x\r\ny\u4e16" + "z" * 100_000
        DeepCode(cwd=str(self.dir), cli=str(self.ok_cli)).run(prompt)
        self.assertEqual(json.loads(self.argv_log.read_text(encoding="utf-8"))[-1], "stdin:" + prompt)

    def test_shell_setting_cannot_approve_writes(self) -> None:
        cli = write_script(self.dir, "aa.mjs", "console.log(JSON.stringify({status:'done', text: String(process.env.DEEPCODE_AUTO_APPROVE)}));\n")
        with mock.patch.dict(os.environ, {"DEEPCODE_AUTO_APPROVE": "1"}):
            self.assertEqual(DeepCode(cwd=str(self.dir), cli=str(cli)).ask("x"), "undefined")

    def test_unfinished_runs_are_not_ok(self) -> None:
        for status in ("incomplete", "limit", "cancelled"):
            cli = write_script(self.dir, f"{status}.mjs", f"console.log(JSON.stringify({{status:'{status}', text:'part'}})); process.exit(1);\n")
            dc = DeepCode(cwd=str(self.dir), cli=str(cli))
            res = dc.run("x")
            self.assertFalse(res.ok)
            self.assertEqual(res.text, "part")
            with self.assertRaises(DeepCodeError):
                dc.run("x", check=True)

    def test_timeout_stops_the_run(self) -> None:
        cli = write_script(self.dir, "slow.mjs", "setTimeout(() => {}, 60000);\n")
        started = time.monotonic()
        with self.assertRaisesRegex(DeepCodeError, "timed out"):
            DeepCode(cwd=str(self.dir), cli=str(cli), timeout=1).run("x")
        self.assertLess(time.monotonic() - started, 20)

    def test_no_plugins_flag(self) -> None:
        dc = DeepCode(cwd=str(self.dir), cli=str(self.ok_cli), plugins=False)
        dc.run("x")
        argv = json.loads(self.argv_log.read_text(encoding="utf-8"))
        self.assertIn("--no-plugins", argv)

    def test_api_key_and_env_are_passed(self) -> None:
        dc = DeepCode(cwd=str(self.dir), cli=str(self.env_cli), api_key="sk-abc", env={"DEEPCODE_TEST_MARK": "mark"})
        self.assertEqual(dc.ask("x"), "mark|sk-abc")
        dc2 = DeepCode(cwd=str(self.dir), cli=str(self.env_cli), env={"DEEPCODE_TEST_MARK": "m2", "DEEPSEEK_API_KEY": "from-env"})
        self.assertEqual(dc2.ask("x"), "m2|from-env")
        self.assertEqual(dc2.ask("x", api_key="override"), "m2|override")

    def test_error_result_and_check(self) -> None:
        dc = DeepCode(cwd=str(self.dir), cli=str(self.err_cli))
        res = dc.run("x")
        self.assertEqual(res.status, "error")
        self.assertFalse(res.ok)
        self.assertEqual(res.error, "boom")
        with self.assertRaises(DeepCodeError) as ctx:
            dc.run("x", check=True)
        self.assertIn("boom", str(ctx.exception))

    def test_unreadable_and_empty_output_raise(self) -> None:
        with self.assertRaises(DeepCodeError):
            DeepCode(cwd=str(self.dir), cli=str(self.bad_cli)).run("x")
        with self.assertRaises(DeepCodeError):
            DeepCode(cwd=str(self.dir), cli=str(self.silent_cli)).run("x")

    def test_old_node_is_explained(self) -> None:
        dc = DeepCode(cwd=str(self.dir), cli=str(self.silent_cli))
        for version, old in [
            ("v20.19.0", True), ("v22.17.1", True), ("v22.18.0", False), ("v22.24.0", False),
            ("v23.5.0", True), ("v23.6.0", False), ("v24.0.0", False),
        ]:
            with mock.patch("deepseek_deepcode.client.subprocess.run", return_value=mock.Mock(stdout=version + "\n")):
                message = dc._too_old()
            self.assertEqual(bool(message), old, version)
            if old:
                self.assertIn("22.18", message)

    def test_missing_cli_and_empty_prompt(self) -> None:
        with self.assertRaises(DeepCodeNotFoundError):
            DeepCode(cwd=str(self.dir), cli=str(self.dir / "nope.mjs"))
        dc = DeepCode(cwd=str(self.dir), cli=str(self.ok_cli))
        with self.assertRaises(ValueError):
            dc.run("   ")

    def test_extra_args(self) -> None:
        dc = DeepCode(cwd=str(self.dir), cli=str(self.ok_cli), extra_args=["--no-color"])
        dc.run("x")
        argv = json.loads(self.argv_log.read_text(encoding="utf-8"))
        self.assertIn("--no-color", argv)


class BundledCliTests(unittest.TestCase):
    def test_version_constant(self) -> None:
        self.assertRegex(__version__, r"^\d+\.\d+\.\d+$")

    def test_bundled_cli_files_exist(self) -> None:
        cli = bundled_cli_path()
        self.assertTrue(cli.is_file(), f"bundled CLI missing at {cli}; run scripts/sync_node.py before building")
        node_dir = cli.parent.parent  # .../node
        self.assertTrue((node_dir / "src" / "tools" / "registry.ts").is_file())
        self.assertTrue((node_dir / "plugins" / "graphics.plugin.mjs").is_file())
        self.assertTrue((node_dir / "plugins" / "gpu.plugin.mjs").is_file())

    def test_bundled_cli_version_and_plugins_help(self) -> None:
        cli = bundled_cli_path()
        if not cli.is_file():
            self.skipTest("bundled CLI not synced")
        try:
            out = subprocess.run([os.environ.get("DEEPCODE_NODE", "node"), str(cli), "--version"], capture_output=True, text=True, timeout=30)
        except FileNotFoundError:
            self.skipTest("node not available")
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertRegex(out.stdout.strip(), r"^deepcode \d+\.\d+\.\d+$")

    def test_module_cli_prints_utf8(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cli = write_script(Path(tmp), "u.mjs", "console.log(JSON.stringify({status:'done', text:'\u4e16\u754c \u2713'}));\n")
            env = {**os.environ, "DEEPCODE_CLI": str(cli), "PYTHONIOENCODING": "cp1252"}
            out = subprocess.run([sys.executable, "-m", "deepseek_deepcode", "hi"], capture_output=True, timeout=30, env=env)
        self.assertEqual(out.stdout.decode("utf-8").strip(), "\u4e16\u754c \u2713", out.stderr)

    def test_module_cli_version(self) -> None:
        out = subprocess.run([sys.executable, "-m", "deepseek_deepcode", "--version"], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn(__version__, out.stdout)


if __name__ == "__main__":
    unittest.main()
