"""Run an audit on a laptop with the real worker, writing nothing to production.

    python main.py --audit-id <id> --local <dir>               # the databases in the environment / .env
    python main.py --audit-id <id> --local <dir> --db tunnel   # or through a read-only SSH tunnel
    ... --models sonnet,gemini-4-hydrogen                      # one report per model from the same evidence
    ... --review 20                                            # fewer sessions reviewed: faster, cheaper

The worker's own code runs (Worker.run_audit: collect, analyze, HTML, PDF, email),
with three pieces swapped for local ones:

  - LocalStore instead of store.Store: the audit row, its creator and its project are
    read once from production (read-only, like every engine query: ClickHouse
    readonly=1, Postgres READ ONLY). The run's status lives in memory and ends up in
    outcome.json. Nothing is ever written to public.audits.
  - FolderS3 instead of S3: report.html and report.pdf go to the folder.
  - The email is written to email.html instead of being sent (always, notify on or off).

With several models the evidence is collected once and every model gets an identical
copy; the runs go in parallel into <dir>/<model>/, and compare.md / compare.html put
the reports side by side (audits/compare.py). A model is `main[/fast]`: `main` reviews
and writes, `fast` maps steps; a Claude alias keeps haiku as its fast model, any other
model (a Gemini id) does both unless `/fast` says otherwise.

Each run folder is also a skill run directory (evidence.json + llm/ answer cache), so
`audit.py analyze|render <dir>` can rebuild it, and running the same command again into
the same folder reuses the cached AI answers when the evidence has not changed.
"""
import copy
import dataclasses
import json
import logging
import os
import re
import signal
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from .engine import collect, db
from .engine.llm import is_gemini
from .outputs import Outputs
from .worker import Settings, Worker

logger = logging.getLogger("audits.local")

UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


# ---- production reads (read-only) ------------------------------------------------------------

def read_audit(audit_id):
    """The audit as Store.claim returns it, read with a SELECT. Columns added by later
    migrations (attempts, report_type) may be missing on a database without them."""
    rows = db.pg("""SELECT (to_jsonb(a) - 'report' - 'filter_group') AS r FROM public.audits a
                    WHERE a.audit_id = :'id'::uuid AND a.deleted_at IS NULL""", {"id": audit_id})
    if not rows:
        return None
    r = rows[0]["r"]
    return {"audit_id": r["audit_id"], "project_id": r["project_id"], "user_id": r.get("user_id"),
            "name": r.get("name") or "", "segment_name": r.get("segment_name"),
            "sample_size": r.get("sample_size"), "requested_sample_size": r.get("requested_sample_size"),
            "notify": True,                   # always render the email; it is written to a file, never sent
            "attempts": r.get("attempts") or 0, "report_type": r.get("report_type"),
            "status": r.get("status")}


def read_recipient(user_id, project_id):
    if user_id in (None, ""):
        return None
    rows = db.pg("""SELECT u.email, coalesce(u.name, '') AS name, coalesce(p.name, '') AS project_name
                    FROM public.users u, public.projects p
                    WHERE u.user_id = :'uid'::int AND u.deleted_at IS NULL AND p.project_id = :'pid'::int
                      AND coalesce(u.email, '') <> ''""", {"uid": user_id, "pid": project_id})
    return rows[0] if rows else None


def check_servers(project_id):
    """Say which servers the run reads, and warn when ClickHouse looks out of date: a stale
    host in a local .env would otherwise produce a report on old data, or none."""
    base, user, _, _ = db.ch_target()
    pg_host = (f"{db.env().get('TUNNEL_PG_HOST', '127.0.0.1')}:{db.env().get('TUNNEL_PG_PORT', '5420')}"
               if db.mode() == "tunnel" else f"{db.setting('pg_host')}:{db.setting('pg_port', 5432)}")
    logger.info("reading production (%s mode, read-only): ClickHouse %s as %s, Postgres %s", db.mode(), base, user, pg_host)
    rows = db.ch("SELECT toUnixTimestamp(max(datetime)) AS t FROM experimental.sessions WHERE project_id = {pid:UInt16}",
                 {"pid": project_id})
    newest = int((rows[0] if rows else {}).get("t") or 0)
    if time.time() - newest > 2 * 86400:
        when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(newest)) if newest else "never"
        logger.warning("ClickHouse %s has no session of project %s after %s: if that is wrong, this is a stale "
                       "server (check ch_host, or use --db tunnel)", base, project_id, when)
    return newest


# ---- the local stand-ins ---------------------------------------------------------------------

def write_json(path, data):
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, ensure_ascii=False, indent=1, default=str)
    os.replace(path + ".tmp", path)


class LocalStore:
    """Store's interface over one audit held in memory. The worker's writes land in
    run_dir (report.json, outcome.json); production is never written."""

    def __init__(self, audit, recipient, run_dir, label=""):
        self.audit, self.who, self.run_dir, self.label = dict(audit), recipient, run_dir, label
        self.status_now = audit.get("status") or "queued"
        self.outcome = {"auditId": audit["audit_id"], "projectId": audit["project_id"], "label": label}
        self.processed = 0
        self.lock = threading.Lock()
        self._last_log = 0.0

    def _write_outcome(self, **fields):
        self.outcome.update(fields, status=self.status_now)
        write_json(os.path.join(self.run_dir, "outcome.json"), self.outcome)

    def claim(self, audit_id=None):
        """Any status counts here: a local run may repeat an audit that is already ready."""
        if audit_id and audit_id != self.audit["audit_id"]:
            return None
        with self.lock:
            self.status_now = "running"
            self.audit["attempts"] = (self.audit.get("attempts") or 0) + 1
            self.outcome["startedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        return dict(self.audit)

    def heartbeat(self, project_id, audit_id, processed=None, claimed_at=None):
        with self.lock:
            self.processed = processed or 0
            size = self.audit.get("sample_size") or 0
            if time.time() - self._last_log > 20 or processed == 0:
                self._last_log = time.time()
                pct = round(100 * self.processed / size) if size else 0
                logger.info("%s: %s%% (%s of %s sessions)", self.label or audit_id, pct, self.processed, size)
            return self.status_now == "running"

    def finish(self, project_id, audit_id, report, html_key=None, pdf_key=None, metadata=None, claimed_at=None):
        with self.lock:
            if self.status_now != "running":
                return False
            self.status_now = "ready"
            write_json(os.path.join(self.run_dir, "report.json"), report)
            self._write_outcome(health=report.get("health"), htmlKey=html_key, pdfKey=pdf_key,
                                finishedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                **({"metadata": metadata} if metadata is not None else {}))
            return True

    def fail(self, project_id, audit_id, cause, metadata=None, claimed_at=None):
        with self.lock:
            if self.status_now != "running":
                return False
            self.status_now = "failed"
            self._write_outcome(error=cause, **({"metadata": metadata} if metadata is not None else {}))
            return True

    def save_metadata(self, project_id, audit_id, metadata, claimed_at=None):
        """What the worker would write to public.audits.metadata, into outcome.json."""
        with self.lock:
            self._write_outcome(metadata=metadata)
            return True

    def release(self, project_id, audit_id, claimed_at=None):
        with self.lock:
            if self.status_now != "running":
                return False
            self.status_now = "queued"
            self._write_outcome(note="stopped by Ctrl-C; the worker would hand it back to the queue")
            return True

    def reap_stale(self, minutes):
        return []

    def status(self, audit_id):
        return self.status_now

    def notify_settings(self, audit_id):
        return None

    def recipients(self, project_id, user_ids, creator_id):
        """The creator, whatever the list says: a local run writes its one email to a file."""
        w = self.who
        if not w:
            return {"people": [], "project_name": "", "creator_name": ""}
        return {"people": [{"user_id": creator_id, "email": w["email"], "name": w["name"]}],
                "project_name": w["project_name"], "creator_name": w["name"]}

    def mark_notified(self, audit_id):
        return True


class FolderS3:
    """put_object into a folder: the file keeps the object's name (report.html, report.pdf)."""

    def __init__(self, folder):
        self.folder = folder

    def put_object(self, Bucket, Key, Body, ContentType):
        path = os.path.join(self.folder, os.path.basename(Key))
        with open(path, "wb") as f:
            f.write(Body)


class FileSender:
    """utils.email_handler.send_html's signature; writes the email instead of sending it."""

    def __init__(self, folder, store):
        self.folder, self.store = folder, store

    def __call__(self, body, subject, to, text=None):
        with open(os.path.join(self.folder, "email.html"), "w") as f:
            f.write(body)
        if text:
            with open(os.path.join(self.folder, "email.txt"), "w") as f:
                f.write(text)
        self.store.outcome["email"] = {"subject": subject, "to": to, "file": "email.html", "sent": False,
                                       **({"text": "email.txt"} if text else {})}


class SharedEvidence:
    """Collect once for every model; each run gets its own deep copy. A failure (no
    sessions, a filter the engine cannot read) is raised to every run alike."""

    def __init__(self, out_dir):
        self.out_dir = out_dir
        self.lock = threading.Lock()
        self.ev, self.error, self.seconds = None, None, None

    def get(self, worker, audit):
        with self.lock:
            if self.ev is None and self.error is None:
                t0 = time.time()
                try:
                    self.ev = collect.collect(worker.collect_args(audit))
                    write_json(os.path.join(self.out_dir, "evidence.json"), self.ev)
                except (SystemExit, Exception) as e:
                    self.error = e
                self.seconds = round(time.time() - t0, 1)
            if self.error is not None:
                raise self.error
            return copy.deepcopy(self.ev)


class LocalWorker(Worker):
    """The production worker, with its scratch folder kept and its evidence shared."""
    keep_work = True

    def __init__(self, store, settings, run_dir, evidence, label):
        super().__init__(store, settings,
                         outputs=Outputs("local-folder", s3=FolderS3(run_dir), chromium=settings.chromium,
                                         pdf=settings.pdf),
                         sender=FileSender(run_dir, store))
        self.run_dir, self.evidence, self.label = run_dir, evidence, label

    def make_work_dir(self, audit):
        os.makedirs(self.run_dir, exist_ok=True)
        return self.run_dir

    def collect_evidence(self, audit):
        ev = self.evidence.get(self, audit)
        write_json(os.path.join(self.run_dir, "evidence.json"), ev)
        return ev


# ---- models ----------------------------------------------------------------------------------

@dataclasses.dataclass
class Variant:
    label: str
    model: str
    fast_model: str

    @property
    def slug(self):
        return re.sub(r"[^A-Za-z0-9._-]+", "+", self.label)


def parse_models(spec, base):
    """`sonnet,gemini-4-hydrogen/gemini-3.8-flash` -> variants. Empty: the settings' models."""
    if not spec:
        return [Variant(base.model, base.model, base.fast_model)]
    out = []
    for part in [p.strip() for p in spec.split(",") if p.strip()]:
        main, _, fast = part.partition("/")
        main, fast = main.strip(), fast.strip()
        if not fast:
            fast = main if is_gemini(main) else base.fast_model
        out.append(Variant(part, main, fast))
    if len({v.slug for v in out}) != len(out):
        raise SystemExit("--models lists the same model twice")
    return out


# ---- entry point -----------------------------------------------------------------------------

def run(audit_id, out_dir, models=None, review=None, db_mode="direct", settings=None, audit=None, recipient=None):
    """Run the audit once per model into out_dir. Returns [(variant, outcome, store, seconds)]."""
    base = settings or Settings.from_env()
    if review:
        base = dataclasses.replace(base, review=int(review))
    variants = parse_models(models, base)
    os.makedirs(out_dir, exist_ok=True)
    if audit is None:
        audit = read_audit(audit_id)
        if audit is None:
            raise SystemExit(f"audit {audit_id} not found (or deleted)")
        check_servers(audit["project_id"])
        try:
            recipient = read_recipient(audit.get("user_id"), audit["project_id"])
        except db.DBError as e:
            logger.warning("creator not read (%s); the email file will be skipped", str(e)[:200])
    logger.info("audit %s (project %s, %r): status %s in production, sample %s; models: %s",
                audit_id, audit["project_id"], audit["name"], audit.get("status"), audit.get("sample_size"),
                ", ".join(f"{v.model} (+{v.fast_model})" for v in variants))

    evidence = SharedEvidence(out_dir)
    workers = []
    for v in variants:
        run_dir = out_dir if len(variants) == 1 else os.path.join(out_dir, v.slug)
        os.makedirs(run_dir, exist_ok=True)
        store = LocalStore(audit, recipient, run_dir, label=v.label)
        s = dataclasses.replace(base, model=v.model, fast_model=v.fast_model, heartbeat_s=min(base.heartbeat_s, 10))
        workers.append((v, LocalWorker(store, s, run_dir, evidence, v.label), store))

    def stop(signum, _frame):
        logger.info("stopping (signal %s): the runs end before their next AI call", signum)
        for _, w, _ in workers:
            w.shutdown.set()

    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, stop)

    def one(item):
        v, w, store = item
        t0 = time.time()
        outcome = w.run_one(audit_id)
        took = round(time.time() - t0, 1)
        store.outcome.update(seconds=took, model=v.model, fastModel=v.fast_model, provider=w.provider(),
                             collectSeconds=evidence.seconds)
        if outcome:
            store._write_outcome()
        return v, outcome, store, took

    with ThreadPoolExecutor(max_workers=len(workers), thread_name_prefix="model") as pool:
        results = list(pool.map(one, workers))
    if len(results) > 1:
        from . import compare
        compare.write(out_dir, [(v, store.run_dir, outcome) for v, outcome, store, _ in results])
    return results


def main(audit_id, out_dir, models=None, review=None, db_mode="direct"):
    """Entry point for `python main.py --audit-id <id> --local <dir>`."""
    if not audit_id or not UUID.match(audit_id):
        raise SystemExit("--local needs --audit-id <uuid>")
    db.configure(db_mode)
    out_dir = os.path.abspath(os.path.expanduser(out_dir))
    try:
        results = run(audit_id, out_dir, models=models, review=review, db_mode=db_mode)
    except db.DBError as e:
        hint = ("Check pg_* and ch_* in the environment or .env, or use --db tunnel with a read-only SSH "
                "tunnel open." if db_mode == "direct" else "Open the read-only SSH tunnel first.")
        logger.error("production is not reachable: %s\n%s", str(e)[:300], hint)
        return 2
    print()
    for v, outcome, store, took in results:
        o = store.outcome
        extra = f"health {o.get('health')}" if outcome == "ready" else (o.get("error") or "")
        print(f"  {v.label:<28} {outcome or '-':<9} {took:>6}s  {extra}")
        print(f"  {'':<28} {store.run_dir}")
    if len(results) > 1:
        print(f"\n  compare: {os.path.join(out_dir, 'compare.md')}\n           {os.path.join(out_dir, 'compare.html')}")
    return 0 if all(outcome == "ready" for _, outcome, _, _ in results) else 1
