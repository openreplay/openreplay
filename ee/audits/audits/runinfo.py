"""What the audits worker records about one run in public.audits.metadata.

One JSON object per audit, rewritten by each run that ends ready, failed or cancelled (a run handed
back to the queue at shutdown records nothing; the next one does). It answers "how long did it take,
what did it cost, what made it" without reading the report:

    {"v": 1, "outcome": "ready", "attempt": 1, "recordedAt": "2026-11-26T14:20:00Z",
     "timing": {"queuedSeconds": 4.2, "totalSeconds": 212.4, "reportSeconds": 205.1, "aiSeconds": 160.3,
                "outputsSeconds": 7.0},
     "ai": {"used": true, "provider": "bedrock", "region": "us-east-1",
            "model": "global.anthropic.claude-sonnet-5-5", "fastModel": "global.anthropic.claude-haiku-5-5",
            "calls": 14, "fromCache": 0, "rejected": 1, "tokensIn": 412000, "tokensOut": 38000,
            "tokensThinking": 0, "tokensTotal": 450000, "callSeconds": 410.2,
            "byModel": {"<model id>": {"calls", "tokensIn", "tokensOut", "tokensThinking", "seconds"}},
            "byStage": {"<stage>": {"calls", "model", "rejected", "seconds", "tokensIn", "tokensOut", "tokensThinking"}},
            "promptVersions": {"<prompt>": "<sha256[:10]>"}},
     "report": {"type": "analytics", "schemaVersion": 4, "health": null, "sessions": 1256, "users": 370,
                "sections": 18, "failedSections": [], "findings": 4, "collectorRuns": 31,
                "aiSample": {"mode": "events", "matched": 1256, "read": 200, "reviewed": 60}},
     "outputs": {"html": true, "pdf": true, "htmlBytes": 812345, "pdfBytes": 1903456},
     "worker": {"host": "ip-10-0-1-23", "version": "515f55e", "ecsTask": "<task id>",
                "taskDefinition": "audits:3", "concurrency": 2, "llmWorkers": 4},
     "error": {"phase": "report", "type": "LLMError"}}          # failed runs only, never the message

Times are wall-clock seconds. aiSeconds runs from the first AI call to the last answer (calls run in
parallel, so callSeconds, their sum, is larger). tokensOut includes thinking tokens; tokensThinking
is the part a provider reports separately (Gemini). costUsd appears only when the provider prices the
call itself (the claude CLI); Bedrock and Vertex costs follow from byModel and the price list.
Nothing here may fail a run: build() returns what it could gather and notes what it could not.
"""
import json
import logging
import os
import socket
import time
import urllib.request

logger = logging.getLogger("audits")

VERSION = 1
_worker = None


class Clock:
    """Wall time per phase of one run: start, report (collect + AI), outputs (HTML, PDF, upload), finish."""

    def __init__(self, t0=None):
        self.t0 = self._at = t0 or time.time()
        self.phase = "start"
        self.spent = {}

    def enter(self, phase):
        now = time.time()
        self.spent[self.phase] = self.spent.get(self.phase, 0.0) + now - self._at
        self.phase, self._at = phase, now

    def seconds(self, phase):
        """Seconds spent in a phase so far; None when the run never reached it."""
        if phase != self.phase and phase not in self.spent:
            return None
        return round(self.spent.get(phase, 0.0) + (time.time() - self._at if phase == self.phase else 0.0), 1)

    def total(self):
        return round(time.time() - self.t0, 1)


def worker_info():
    """Where this process runs: host, the image's commit (GIT_SHA), and on ECS the task and its
    definition (from the task metadata endpoint; read once per process)."""
    global _worker
    if _worker is None:
        info = {"host": socket.gethostname(), "version": os.environ.get("GIT_SHA") or None}
        uri = os.environ.get("ECS_CONTAINER_METADATA_URI_V4")
        if uri:
            try:
                with urllib.request.urlopen(uri.rstrip("/") + "/task", timeout=2) as r:
                    t = json.load(r)
                info["ecsTask"] = (t.get("TaskARN") or "").rsplit("/", 1)[-1] or None
                if t.get("Family"):
                    info["taskDefinition"] = f"{t['Family']}:{t.get('Revision')}"
            except Exception as e:  # metadata is a nicety; the run goes on without it
                logger.warning("audits worker: ECS task metadata not read: %s", str(e)[:200])
        _worker = info
    return dict(_worker)


def ai_part(usage, model=None, fast_model=None, unavailable=False):
    """The AI client's usage() (engine/llm.py) as recorded. None usage: no client was made."""
    if not usage:
        return {"used": False, **({"unavailable": True} if unavailable else {})}
    by_stage = usage.get("byStage") or {}
    t_in, t_out = usage.get("tokensIn") or 0, usage.get("tokensOut") or 0
    out = {"used": bool(usage.get("calls") or usage.get("fromCache")), "provider": usage.get("provider"),
           "region": usage.get("region"),
           "model": model or usage.get("model") or usage.get("reviewModel"),
           "fastModel": fast_model or usage.get("fastModel") or usage.get("mappingModel"),
           "calls": usage.get("calls") or 0, "fromCache": usage.get("fromCache") or 0,
           "rejected": sum((s or {}).get("rejected", 0) for s in by_stage.values()),
           "tokensIn": t_in, "tokensOut": t_out, "tokensThinking": usage.get("tokensThinking") or 0,
           "tokensTotal": t_in + t_out, "callSeconds": usage.get("callSeconds"),
           "byModel": usage.get("byModel") or {}, "byStage": by_stage,
           "promptVersions": usage.get("promptVersions") or {}}
    if usage.get("costUsd"):
        out["costUsd"] = usage["costUsd"]
    if usage.get("inference"):
        out["inference"] = usage["inference"]
    return out


def report_part(report):
    if not report:
        return None
    meta, rt = report.get("meta") or {}, report.get("reportType") or {}
    secs = report.get("sections") or []
    out = {"type": rt.get("key"), "schemaVersion": report.get("schemaVersion"), "health": report.get("health"),
           "sessions": meta.get("sessions", meta.get("matchedSessions")), "users": meta.get("users"),
           "sections": len(secs), "failedSections": [s.get("key") for s in secs if s.get("error")],
           "findings": len((report.get("summary") or {}).get("findings") or [])}
    if meta.get("collectorRuns") is not None:
        out["collectorRuns"] = meta["collectorRuns"]
    if meta.get("sample"):
        out["aiSample"] = meta["sample"]
    return out


def outputs_part(keys, work):
    if keys is None:
        return None

    def size(kind, name):
        path = os.path.join(work, name) if work else None
        return os.path.getsize(path) if keys.get(kind) and path and os.path.exists(path) else None

    return {"html": bool(keys.get("html")), "pdf": bool(keys.get("pdf")),
            "htmlBytes": size("html", "report.html"), "pdfBytes": size("pdf", "report.pdf")}


def build(audit, outcome, clock, ai_wall=None, usage=None, model=None, fast_model=None, ai_unavailable=False,
          report=None, keys=None, work=None, error=None, settings=None):
    """The metadata object for one run. Never raises: a part that cannot be read is left out and
    named under "incomplete"."""
    meta = {"v": VERSION, "outcome": outcome, "attempt": audit.get("attempts"),
            "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    parts = {
        "timing": lambda: {"queuedSeconds": audit.get("queued_seconds"), "totalSeconds": clock.total(),
                           "reportSeconds": clock.seconds("report"), "aiSeconds": ai_wall,
                           "outputsSeconds": clock.seconds("outputs")},
        "ai": lambda: ai_part(usage, model, fast_model, ai_unavailable),
        "report": lambda: report_part(report),
        "outputs": lambda: outputs_part(keys, work),
        "worker": lambda: dict(worker_info(), **({"concurrency": settings.concurrency, "llmWorkers": settings.llm_workers}
                                                 if settings else {})),
        "error": lambda: {"phase": clock.phase, "type": type(error).__name__} if error is not None else None,
    }
    missing = []
    for name, fn in parts.items():
        try:
            value = fn()
        except Exception as e:
            logger.warning("audit %s: run metadata %s not recorded: %s", audit.get("audit_id"), name, str(e)[:200])
            missing.append(name)
            continue
        if value is not None:
            meta[name] = value
    if missing:
        meta["incomplete"] = missing
    return meta
