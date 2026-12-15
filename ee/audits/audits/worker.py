"""The audits worker: turns queued audits into reports.

    python main.py                 # serve: poll, claim, run, forever (EE: ee/audits, its own service)
    python main.py --once          # drain the queue, then exit (an ECS task per audit: AUDITS_RUNNER=ecs)
    python main.py --audit-id <id> # run one queued audit, then exit

Inside melonade the same commands are `python main.py audits ...`.

One loop per process. Every AUDITS_POLL_S seconds it fails audits whose
worker died (no heartbeat for AUDITS_STALE_MINUTES) and claims queued audits
until AUDITS_CONCURRENCY are running. Each audit runs the report generator
(audits/engine: collect -> analyze -> render) against production data through
the read-only `direct` backend, stores the HTML and PDF, then writes the
report and `ready` in one guarded UPDATE (audits/store.py). The API
(ee/backend/pkg/audits, AUDITS_RUNNER=queue) only creates the queued row.

While an audit runs, a heartbeat thread renews its lease and moves the
progress bar. When the heartbeat finds the audit no longer running (the user
cancelled or deleted it), the next AI call raises Stopped and the run ends
without writing anything. SIGTERM (a deploy) stops claiming and hands the
running audits back to the queue for the next worker.
"""
import argparse
import logging
import shutil
import signal
import tempfile
import threading
import time
import traceback
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from . import notify, runinfo
from .engine import analyze, collect, db, report_types, sections
from .engine.filters import UnsupportedFilter
from .engine.llm import LLM, LLMError, is_gemini
from .engine.sections import ai as sections_ai
from .engine.sections import registry
from .outputs import Outputs
from .store import Store

logger = logging.getLogger("audits")

# Share of the progress bar each part of the run fills. The AI stages split their
# span by weight; a parallel stage (review, step mapping) moves call by call.
COLLECT_DONE = 0.12
ANALYZE_END = 0.92
OUTPUTS_START = 0.94
PURGE_EVERY_S = 60  # how often the worker removes the stored files of deleted audits
STAGE_WEIGHTS = {"steps_define": 3, "steps_map": 5, "review": 45, "themes": 6, "funnels": 4, "issues": 6,
                 "lead": 3, "synthesis": 8}


@dataclass
class Settings:
    concurrency: int = 2
    poll_s: float = 10
    heartbeat_s: float = 30
    stale_minutes: int = 10
    review: int = None             # None: by sample size (engine.collect.review_depth)
    model: str = "sonnet"
    fast_model: str = "haiku"
    region: str = None
    llm_workers: int = 4
    bucket: str = None
    bucket_region: str = None
    pdf: bool = True
    chromium: str = None
    app_url: str = "https://app.openreplay.com"
    site: str = ""
    report_url: str = None
    work_dir: str = None
    ai: bool = True
    melonade: bool = True

    @classmethod
    def from_env(cls):
        s = db.setting

        def num(name, default, cast=int):
            v = s(name)
            return cast(v) if v not in (None, "") else default

        def flag(name, default):
            v = s(name)
            return str(v).lower() in ("1", "true", "yes", "on") if v not in (None, "") else default

        site = (s("SITE_URL") or "").rstrip("/")
        return cls(
            concurrency=max(1, num("AUDITS_CONCURRENCY", 2)),
            poll_s=num("AUDITS_POLL_S", 10, float),
            heartbeat_s=num("AUDITS_HEARTBEAT_S", 30, float),
            stale_minutes=max(2, num("AUDITS_STALE_MINUTES", 10)),
            review=num("AUDITS_REVIEW", None),
            model=s("AUDITS_LLM_MODEL") or "sonnet",
            fast_model=s("AUDITS_LLM_FAST_MODEL") or "haiku",
            region=s("AUDITS_LLM_REGION") or s("LLM_REGION") or None,
            llm_workers=max(1, num("AUDITS_LLM_WORKERS", 4)),
            bucket=s("AUDITS_BUCKET") or None,
            bucket_region=s("AUDITS_BUCKET_REGION") or None,
            pdf=str(s("AUDITS_PDF") or "true").lower() in ("1", "true", "yes", "on"),
            chromium=s("AUDITS_CHROMIUM") or None,
            app_url=(s("AUDITS_APP_URL") or site or "https://app.openreplay.com").rstrip("/"),
            site=site,
            report_url=s("AUDITS_REPORT_URL") or None,
            work_dir=s("AUDITS_WORK_DIR") or None,
            ai=flag("AUDITS_AI", True),
            melonade=flag("AUDITS_MELONADE", True),
        )


class Stopped(Exception):
    """Raised inside the run when it must end early: `cancelled` (the audit left
    running under us) or `shutdown` (this worker is stopping)."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Run:
    """One audit in flight: the AI client's hooks (progress, stop) and the heartbeat."""

    def __init__(self, store, audit, heartbeat_s, shutdown):
        self.store, self.audit, self.heartbeat_s, self.shutdown = store, audit, heartbeat_s, shutdown
        self.lock = threading.Lock()
        self.planned_calls, self.done = {}, Counter()
        self.fraction = 0.0
        self.span = (COLLECT_DONE, ANALYZE_END)  # the part of the bar the AI calls fill
        self.reason = None
        self._done = threading.Event()
        self._thread = None
        self.llm, self.ai_unavailable = None, False  # the run's AI client, for its usage in the metadata
        self.ai_first, self.ai_last = None, None     # first AI call, last answer (wall clock)

    # -- the AI client's hooks (engine/llm.py)
    def bind(self, llm):
        self.llm = llm

    def ai_seconds(self):
        """Wall time from the first AI call to the last answer; None when no call was made."""
        with self.lock:
            return round(self.ai_last - self.ai_first, 1) if self.ai_first and self.ai_last else None

    def planned(self, stage, n):
        with self.lock:
            self.planned_calls[stage] = max(1, n)

    def before(self, stage):
        self.check()
        with self.lock:
            self.ai_first = self.ai_first or time.time()

    def after(self, stage):
        with self.lock:
            self.ai_last = time.time()
            self.done[stage] += 1
            total = sum(STAGE_WEIGHTS.values())
            got = sum(w * min(1.0, self.done[s] / self.planned_calls.get(s, 1)) for s, w in STAGE_WEIGHTS.items())
            self.fraction = max(self.fraction, self.span[0] + (self.span[1] - self.span[0]) * got / total)

    def ai_span(self, start, end):
        """A section report's AI stages start later on the bar (after its collectors)."""
        with self.lock:
            self.span = (start, end)

    # -- progress and stop
    def set(self, fraction):
        with self.lock:
            self.fraction = max(self.fraction, fraction)

    def processed(self):
        return int((self.audit.get("sample_size") or 0) * min(self.fraction, 0.99))

    def check(self):
        if self.reason is None and self.shutdown.is_set():
            self.reason = "shutdown"
        if self.reason:
            raise Stopped(self.reason)

    def beat(self):
        try:
            if not self.store.heartbeat(self.audit["project_id"], self.audit["audit_id"], self.processed(),
                                        claimed_at=self.audit.get("claimed_at")):
                self.reason = self.reason or "cancelled"
        except Exception as e:  # a missed beat is not fatal; the lease is 10 minutes
            logger.warning("audit %s: heartbeat failed: %s", self.audit["audit_id"], str(e)[:200])

    def start(self):
        def loop():
            while not self._done.wait(self.heartbeat_s):
                self.beat()
        self._thread = threading.Thread(target=loop, name=f"audit-hb-{self.audit['audit_id'][:8]}", daemon=True)
        self._thread.start()

    def close(self):
        self._done.set()
        if self._thread:
            self._thread.join(timeout=5)


NEEDS_AI = "This report type needs AI, which is not set up on this deployment. Create an Analytics report instead."
NEEDS_MELONADE = "The sections of this report need data this deployment does not record. Pick other sections."


def without_melonade(audit):
    keys = [k for k in sections.sections_for(audit) if k not in registry.MELONADE_SECTIONS]
    if not keys:
        raise SystemExit(NEEDS_MELONADE)
    return {**audit, "inputs": {**(audit.get("inputs") or {}), "sections": keys}}


def failure_message(e):
    """The cause stored on a failed audit, which the UI shows to the person who made it."""
    if isinstance(e, SystemExit):     # the engine stops with a sentence meant for people
        return str(e.code if e.code is not None else "The report could not be generated.")[:500]
    if isinstance(e, UnsupportedFilter):
        return (f"This audit uses {e}, which the report job cannot read yet. Nothing was generated, because "
                "dropping the filter would audit the wrong sessions. Narrow the audit or ask support.")[:500]
    # Never the raw error text: it can carry internal hosts, query text or cloud account details.
    # The worker logs the full error; the person gets what happened and what to do.
    if isinstance(e, db.DBError):
        return "The session data could not be read. Rerun the audit later; if it fails again, contact support."
    if isinstance(e, LLMError):
        return "The AI step did not complete. Rerun the audit later; if it fails again, contact support."
    return "The report job hit an internal error. Rerun the audit; if it fails again, contact support."


class Worker:
    keep_work = False              # the local runner keeps its folder (answer cache, evidence)

    def __init__(self, store, settings, outputs=None, sender=None):
        self.store, self.s = store, settings
        self.outputs = outputs or Outputs(settings.bucket, chromium=settings.chromium, pdf=settings.pdf,
                                          region=settings.bucket_region)
        self.sender = sender
        self.shutdown = threading.Event()
        bad = notify.check_link_template(settings.report_url)
        if bad:  # a broken template would stop every email; the default link still works
            logger.error("AUDITS_REPORT_URL %r is not a usable link (%s); emails use the default link", settings.report_url, bad)
            self.s.report_url = None
        self._purged_at = 0.0

    def provider(self):
        """Bedrock unless both models are Gemini (Vertex AI), which then needs no AWS session."""
        return "gemini" if is_gemini(self.s.model) and is_gemini(self.s.fast_model) else "bedrock"

    def collect_args(self, a):
        return argparse.Namespace(
            audit_id=a["audit_id"], segment=None, file=None, all_traffic=False, project=a["project_id"],
            period=None, sample=None, name=None, review=self.s.review, source="auto", no_melonade=not self.s.melonade,
            type=None, inputs=None, end_ts=None, app_url=self.s.app_url)

    def make_work_dir(self, a):
        return tempfile.mkdtemp(prefix=f"audit-{a['audit_id'][:8]}-", dir=self.s.work_dir)

    def collect_evidence(self, a):
        return collect.collect(self.collect_args(a))

    def run_sections(self, a, run, work):
        """A section-based report. Data sections are counted in ClickHouse; only when an AI section
        is chosen does the run get a model client (with the run's hooks, so a cancel stops the next
        call) and a way to read the session sample, which happens once and only then."""
        args = self.collect_args(a)
        audit = collect.resolve_audit(args)
        if not self.s.melonade:
            audit = without_melonade(audit)
        ai, ai_down = None, None
        if registry.stages_for(sections.sections_for(audit)):
            def sample(scoped, end_ts):
                args.end_ts = end_ts
                return collect.collect(args, audit=scoped)
            try:
                if not self.s.ai:
                    raise LLMError("AI is not set up on this deployment")
                llm = LLM(work, self.s.llm_workers, self.provider(), region=self.s.region, hooks=run)
            except LLMError as e:  # the model cannot be reached: the data sections still make a report
                logger.error("audit %s: no AI model for this run (%s); the AI sections will be marked failed",
                             a["audit_id"], str(e)[:300])
                ai_down, run.ai_unavailable = e, True
            else:
                ai = sections_ai.AI(llm, sample, model=self.s.model, fast_model=self.s.fast_model)
        return sections.run(audit, hooks=run, ai=ai, ai_unavailable=ai_down,
                            log=lambda m: logger.info("audit %s: %s", a["audit_id"], m))

    def run_audit(self, a):
        """Run one claimed audit to an outcome: ready, failed, cancelled or released."""
        pid, aid, claim = a["project_id"], a["audit_id"], a.get("claimed_at")
        t0 = time.time()
        run = Run(self.store, a, self.s.heartbeat_s, self.shutdown)
        clock = runinfo.Clock(t0)
        work, outcome, cause, report, keys, meta = None, None, None, None, None, None
        logger.info("audit %s (project %s): started, attempt %s", aid, pid, a.get("attempts"))
        try:
            # Inside the try: if the scratch dir cannot be made the audit fails here, rather than
            # a heartbeat renewing the lease of an audit nobody runs.
            work = self.make_work_dir(a)
            run.start()
            clock.enter("report")
            if report_types.is_section_type(a.get("report_type")):  # sections: AI only for AI sections
                report = self.run_sections(a, run, work)
            elif not self.s.ai:
                raise SystemExit(NEEDS_AI)
            else:
                ev = self.collect_evidence(a)
                run.set(COLLECT_DONE)
                run.check()
                report = analyze.analyze(ev, work, model=self.s.model, fast_model=self.s.fast_model,
                                         workers=self.s.llm_workers, provider=self.provider(), region=self.s.region, hooks=run)
            clock.enter("outputs")
            run.set(OUTPUTS_START)
            run.beat()
            run.check()
            keys = self.outputs.store(pid, aid, report, work) if self.outputs.bucket else {"html": None, "pdf": None}
            report["artifacts"] = {"pdf": bool(keys["pdf"]), "slides": False, "html": bool(keys["html"])}
            try:
                run.check()
            except Stopped:  # cancelled or deleted after the upload: nothing will point at these files
                self.outputs.delete(keys.values())
                raise
            clock.enter("finish")
            meta = self.metadata(a, run, clock, "ready", report, keys, work)
            if self.store.finish(pid, aid, report, keys["html"], keys["pdf"], metadata=meta, claimed_at=claim):
                outcome = "ready"
            else:
                outcome = "cancelled"
                self.outputs.delete(keys.values())
        except Stopped as e:
            if e.reason == "shutdown" and self.store.release(pid, aid, claimed_at=claim):
                outcome = "released"
            else:
                outcome = "cancelled"
        except (SystemExit, Exception) as e:
            cause = failure_message(e)
            if isinstance(e, (SystemExit, UnsupportedFilter)):
                logger.info("audit %s stopped: %s", aid, cause)
            else:
                logger.error("audit %s failed:\n%s", aid, traceback.format_exc())
            meta = self.metadata(a, run, clock, "failed", report, keys, work, error=e)
            outcome = "failed" if self.store.fail(pid, aid, cause, metadata=meta, claimed_at=claim) else "cancelled"
        finally:
            run.close()
            if outcome == "cancelled":  # the run still took time and tokens
                self.save_metadata(a, dict(meta or self.metadata(a, run, clock, "cancelled", report, keys, work),
                                           outcome="cancelled"))
            if work and not self.keep_work:
                shutil.rmtree(work, ignore_errors=True)
        if outcome == "ready":  # a failed or cancelled audit emails nobody
            notify.send(self.store, a, outcome, report=report, link_template=self.s.report_url,
                        site=self.s.site, sender=self.sender)
        logger.info("audit %s (project %s): %s in %ss%s", aid, pid, outcome, round(time.time() - t0),
                    f" ({cause})" if cause else (f", health {report['health']}" if outcome == "ready" and report else ""))
        return outcome

    def metadata(self, a, run, clock, outcome, report=None, keys=None, work=None, error=None):
        """The run's metadata (audits/runinfo.py): timing, AI usage, the report's size, the worker."""
        llm = run.llm
        try:
            usage = llm.usage() if llm else ((report or {}).get("method") or {}).get("ai")
            model, fast = (llm.model_id(self.s.model), llm.model_id(self.s.fast_model)) if llm else (None, None)
        except Exception as e:  # never a reason to lose the run
            logger.warning("audit %s: AI usage not read: %s", a["audit_id"], str(e)[:200])
            usage, model, fast = None, None, None
        return runinfo.build(a, outcome, clock, ai_wall=run.ai_seconds(), usage=usage, model=model, fast_model=fast,
                             ai_unavailable=run.ai_unavailable, report=report, keys=keys, work=work, error=error,
                             settings=self.s)

    def save_metadata(self, a, meta):
        save = getattr(self.store, "save_metadata", None)
        if not save:
            return
        try:
            save(a["project_id"], a["audit_id"], meta, claimed_at=a.get("claimed_at"))
        except Exception as e:  # the outcome is already stored; the metadata is a record, not a step
            logger.warning("audit %s: run metadata not stored: %s", a["audit_id"], str(e)[:200])

    def purge_deleted(self, force=False):
        """Remove the stored files of deleted audits, a few at a time, at most every PURGE_EVERY_S."""
        if not self.outputs.bucket or (not force and time.time() - self._purged_at < PURGE_EVERY_S):
            return 0
        self._purged_at = time.time()
        done = 0
        for r in self.store.deleted_with_files():
            keys = [r["html_key"], r["pdf_key"], r["slides_key"]]
            if len(self.outputs.delete(keys)) == len([k for k in keys if k]):
                self.store.clear_files(r["project_id"], r["audit_id"])
                done += 1
        if done:
            logger.info("audits worker: removed the stored files of %s deleted audit(s)", done)
        return done

    def run_one(self, audit_id):
        """--audit-id: claim that audit if it is queued and run it here."""
        a = self.store.claim(audit_id)
        if not a:
            logger.error("audit %s is not queued (status: %s); nothing to run", audit_id, self.store.status(audit_id))
            return None
        return self.run_audit(a)

    def serve(self, once=False):
        """Poll, claim and run until stopped (or, with once, until the queue is empty)."""
        logger.info("audits worker: concurrency %s, poll %ss, stale after %s min, bucket %s, pdf %s, ai %s, melonade %s",
                    self.s.concurrency, self.s.poll_s, self.s.stale_minutes, self.s.bucket or "-",
                    "on" if self.outputs.chromium else "off", "on" if self.s.ai else "off",
                    "on" if self.s.melonade else "off")
        running = set()
        with ThreadPoolExecutor(max_workers=self.s.concurrency, thread_name_prefix="audit") as pool:
            while not self.shutdown.is_set():
                try:
                    self.store.reap_stale(self.s.stale_minutes)  # requeued, or failed after the last attempt
                    self.purge_deleted()
                    running = {f for f in running if not f.done()}
                    claimed = 0
                    while len(running) < self.s.concurrency and not self.shutdown.is_set():
                        a = self.store.claim()
                        if not a:
                            break
                        claimed += 1
                        running.add(pool.submit(self.run_audit, a))
                except Exception as e:  # the database blinked: try again next poll
                    logger.error("audits worker: poll failed: %s", str(e)[:300])
                    claimed = 0
                if once and not running and not claimed:
                    break
                self.shutdown.wait(self.s.poll_s if not once else min(self.s.poll_s, 2))
            if self.shutdown.is_set():
                logger.info("audits worker: stopping; handing %s running audit(s) back to the queue",
                            sum(1 for f in running if not f.done()))
        logger.info("audits worker: stopped")


def main(audit_id=None, once=False):
    """Entry point for `python main.py`."""
    db.configure("direct")
    settings = Settings.from_env()
    worker = Worker(Store(db.pg_connect), settings)

    def stop(signum, _frame):
        logger.info("audits worker: signal %s received", signum)
        worker.shutdown.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)
    if audit_id:
        outcome = worker.run_one(audit_id)
        return 0 if outcome in ("ready", "released", "cancelled") else 1
    worker.serve(once=once)
    return 0
