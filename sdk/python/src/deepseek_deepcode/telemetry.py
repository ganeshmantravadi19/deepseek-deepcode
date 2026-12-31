"""OpenTelemetry (OTel) span recording, OTLP/JSON export, and structured lifecycle hooks."""
from __future__ import annotations

import json
import os
import secrets
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional

try:  # Optional OpenTelemetry API bridge
    from opentelemetry import trace as _otel_trace  # type: ignore[import-not-found]
except ImportError:
    _otel_trace = None


@dataclass
class SpanRecord:
    """Recorded OTel-compatible span (available even without opentelemetry-sdk)."""

    trace_id: str
    span_id: str
    name: str
    start_time_ns: int
    end_time_ns: int = 0
    parent_span_id: Optional[str] = None
    kind: str = "INTERNAL"
    attributes: Dict[str, Any] = field(default_factory=dict)
    status: str = "OK"
    error_message: Optional[str] = None

    @property
    def duration_ms(self) -> float:
        return round(max(0, self.end_time_ns - self.start_time_ns) / 1_000_000.0, 3)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "traceId": self.trace_id,
            "spanId": self.span_id,
            **({"parentSpanId": self.parent_span_id} if self.parent_span_id else {}),
            "name": self.name,
            "kind": self.kind,
            "startTimeUnixNano": str(self.start_time_ns),
            "endTimeUnixNano": str(self.end_time_ns),
            "durationMs": self.duration_ms,
            "attributes": dict(self.attributes),
            "status": {
                "code": self.status,
                **({"message": self.error_message} if self.error_message else {}),
            },
        }


@dataclass
class DeepCodeHooks:
    """Structured lifecycle callbacks for observability and orchestration."""

    on_turn_start: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_turn_end: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_thinking_delta: Optional[Callable[[str], Any]] = None
    on_text_delta: Optional[Callable[[str], Any]] = None
    on_tool_start: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_tool_output: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_tool_end: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_approval: Optional[Callable[[Dict[str, Any]], Any]] = None
    on_budget_limit: Optional[Callable[[float, float], Any]] = None
    on_event: Optional[Callable[[Any], Any]] = None
    on_span: Optional[Callable[[SpanRecord], Any]] = None


def _to_otlp_attr(key: str, val: Any) -> Dict[str, Any]:
    if isinstance(val, bool):
        return {"key": key, "value": {"boolValue": val}}
    if isinstance(val, int):
        return {"key": key, "value": {"intValue": str(val)}}
    if isinstance(val, float):
        return {"key": key, "value": {"doubleValue": val}}
    return {"key": key, "value": {"stringValue": str(val)}}


class _ActiveSpan:
    def __init__(self, record: SpanRecord, otel_span: Any = None, otel_cm: Any = None) -> None:
        self.record = record
        self.otel_span = otel_span
        self.otel_cm = otel_cm


class TelemetryRecorder:
    """Emits OpenTelemetry spans (if opentelemetry-api or a tracer is supplied) + JSONL/OTLP sinks."""

    def __init__(
        self,
        *,
        tracer: Optional[Any] = None,
        otel_endpoint: Optional[str] = None,
        otel_file: Optional[str] = None,
        on_span: Optional[Callable[[SpanRecord], Any]] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        e = env if env is not None else os.environ
        self.trace_id = secrets.token_hex(16)
        self.otel_endpoint = (otel_endpoint or e.get("DEEPCODE_OTEL_ENDPOINT") or e.get("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip() or None
        self.otel_file = (otel_file or e.get("DEEPCODE_OTEL_FILE") or "").strip() or None
        self.on_span = on_span
        self.spans: List[SpanRecord] = []
        if tracer is not None:
            self._tracer = tracer
        elif _otel_trace is not None:
            self._tracer = _otel_trace.get_tracer("deepseek_deepcode")
        else:
            self._tracer = None

    def traceparent(self, span_id: Optional[str] = None) -> str:
        sid = span_id or secrets.token_hex(8)
        return f"00-{self.trace_id}-{sid}-01"

    def start_span(
        self,
        name: str,
        attributes: Optional[Dict[str, Any]] = None,
        *,
        parent_span_id: Optional[str] = None,
        kind: str = "INTERNAL",
    ) -> _ActiveSpan:
        clean = {k: v for k, v in (attributes or {}).items() if v is not None}
        rec = SpanRecord(
            trace_id=self.trace_id,
            span_id=secrets.token_hex(8),
            parent_span_id=parent_span_id,
            name=name,
            kind=kind,
            start_time_ns=time.time_ns(),
            attributes=clean,
        )
        otel_span = None
        otel_cm = None
        if self._tracer is not None:
            try:
                if hasattr(self._tracer, "start_as_current_span"):
                    otel_cm = self._tracer.start_as_current_span(name, attributes=clean)
                    otel_span = otel_cm.__enter__()
                elif hasattr(self._tracer, "start_span"):
                    otel_span = self._tracer.start_span(name, attributes=clean)
            except Exception:
                otel_span = None
                otel_cm = None
        return _ActiveSpan(rec, otel_span=otel_span, otel_cm=otel_cm)

    def end_span(
        self,
        active: _ActiveSpan,
        extra_attributes: Optional[Dict[str, Any]] = None,
        *,
        error: Optional[str] = None,
    ) -> SpanRecord:
        rec = active.record
        if extra_attributes:
            for k, v in extra_attributes.items():
                if v is not None:
                    rec.attributes[k] = v
                    if active.otel_span is not None and hasattr(active.otel_span, "set_attribute"):
                        try:
                            active.otel_span.set_attribute(k, v)
                        except Exception:
                            pass
        rec.end_time_ns = time.time_ns()
        if error:
            rec.status = "ERROR"
            rec.error_message = error
        else:
            rec.status = "OK"

        if active.otel_cm is not None:
            try:
                active.otel_cm.__exit__(None, None, None)
            except Exception:
                pass
        elif active.otel_span is not None and hasattr(active.otel_span, "end"):
            try:
                active.otel_span.end()
            except Exception:
                pass

        self.spans.append(rec)
        if self.on_span is not None:
            try:
                self.on_span(rec)
            except Exception:
                pass
        if self.otel_file:
            try:
                p = Path(self.otel_file).expanduser().resolve()
                p.parent.mkdir(parents=True, exist_ok=True)
                with p.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(rec.to_dict()) + "\n")
            except Exception:
                pass
        return rec

    def flush(self) -> None:
        if not self.otel_endpoint or not self.spans:
            return
        url = self.otel_endpoint if self.otel_endpoint.endswith("/v1/traces") else self.otel_endpoint.rstrip("/") + "/v1/traces"
        payload = {
            "resourceSpans": [{
                "resource": {"attributes": [_to_otlp_attr("service.name", "deepseek-deepcode")]},
                "scopeSpans": [{
                    "scope": {"name": "deepseek-deepcode"},
                    "spans": [{
                        "traceId": s.trace_id,
                        "spanId": s.span_id,
                        "parentSpanId": s.parent_span_id or "",
                        "name": s.name,
                        "kind": 3 if s.kind == "CLIENT" else 1,
                        "startTimeUnixNano": str(s.start_time_ns),
                        "endTimeUnixNano": str(s.end_time_ns),
                        "attributes": [_to_otlp_attr(k, v) for k, v in s.attributes.items()],
                        "status": {"code": 2 if s.status == "ERROR" else 1, "message": s.error_message or ""},
                    } for s in self.spans],
                }],
            }]
        }
        try:
            req = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5):
                pass
        except Exception:
            pass
