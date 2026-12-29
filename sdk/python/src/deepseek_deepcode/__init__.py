"""deepseek-deepcode — Python SDK for deepcode, the DeepSeek terminal coding agent.

The package bundles the zero-dependency Node CLI and drives it in one-shot
JSON mode. All you need besides this package and Node 22.18+ is DEEPSEEK_API_KEY in
your environment (or passed to :class:`DeepCode`).

    from deepseek_deepcode import DeepCode

    dc = DeepCode(cwd="/path/to/repo")
    result = dc.run("Fix the failing test in tests/test_math.py", auto_approve=True)
    print(result.text)
"""

from .client import DeepCode, DeepCodeError, DeepCodeNotFoundError, RunResult, bundled_cli_path

__version__ = "1.0.1"
__all__ = [
    "DeepCode",
    "DeepCodeError",
    "DeepCodeNotFoundError",
    "RunResult",
    "bundled_cli_path",
    "__version__",
]
