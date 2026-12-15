"""The report job's writes to public.audits.

The Go API (ee/backend/pkg/audits) owns the audit row; this is the other half
of its runner contract. Every write is one guarded UPDATE, like the Go store:
it lands only while the audit is still `running` (or still `queued`, for the
claim) and not deleted, so a user who cancels or deletes an audit mid-run wins
and the job's late write is a harmless no-op.

Status machine (see transitions in ee/backend/pkg/audits/model.go):
  queued  -> running   claim()            (oldest first, FOR UPDATE SKIP LOCKED)
  running -> ready     finish()           (report, health, artifact keys, in one statement)
  running -> failed    fail()             (with a cause the UI shows)
  running -> queued    reap_stale()       (no heartbeat for N minutes: the worker died; run again)
  running -> failed    reap_stale()       (... and it has already been tried MAX_ATTEMPTS times)
  running -> queued    release()          (the worker is shutting down; another one takes it)

`release` and the reaper's requeue are moves the API never makes itself: a deploy, an
out-of-memory kill or a lost task should not fail the audits that happened to be running.
A release does not use up an attempt; a run the reaper had to stop does.

A deleted audit keeps its row, but its stored files go: deleted_with_files() lists them for
the worker to remove from the bucket and clear_files() forgets their keys.
"""
import json
import logging

logger = logging.getLogger(__name__)

NOW = "(now() at time zone 'utc')"
OWN_CLAIM = "(%(claimed)s::timestamp IS NULL OR started_at = %(claimed)s::timestamp)"
PLAN_WITHOUT_ROLES = ("CASE WHEN to_jsonb(t) ? 'plan' THEN coalesce(to_jsonb(t) -> 'plan' ->> 'type', '') <> 'enterprise' "
                      "ELSE FALSE END")

# What the worker needs to run an audit; the engine reads the rest itself.
# queued_seconds: from create to this claim (the run's metadata records it).
CLAIM_RETURNING = f"""RETURNING a.audit_id::text AS audit_id, a.project_id, a.user_id, a.name, a.segment_name,
                  a.sample_size, a.requested_sample_size, a.notify, a.notify_user_ids, a.attempts, a.report_type,
                  a.started_at AS claimed_at,
                  round(extract(epoch FROM {NOW} - a.created_at)::numeric, 1)::float AS queued_seconds"""

STALE_CAUSE = ("The report job stopped responding while it ran this audit, so it was stopped. "
               "Rerun the audit to try again.")
MAX_ATTEMPTS = 3  # runs the reaper allows an audit before failing it (a release does not count)
REAPED_RETURNING = """RETURNING audit_id::text AS audit_id, project_id, user_id, name, segment_name, sample_size,
                  requested_sample_size, notify, notify_user_ids, attempts, report_type"""


def _json(value):
    """A dict as a jsonb parameter; None stays None, so COALESCE keeps what is stored."""
    return None if value is None else json.dumps(value, ensure_ascii=False, default=str)


class Store:
    """`connect()` returns a new psycopg2 connection (db.pg_connect in production,
    a scratch database in tests). Each method runs in its own short transaction."""

    def __init__(self, connect):
        self.connect = connect

    def _run(self, sql, params=None, many=False):
        conn = self.connect()
        try:
            with conn.cursor() as cur:
                cur.execute(sql, params or {})
                cols = [c[0] for c in cur.description] if cur.description else []
                rows = [dict(zip(cols, r)) for r in cur.fetchall()] if cols else []
            conn.commit()
            return rows if many else (rows[0] if rows else None)
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    # ---- claim -----------------------------------------------------------------------------

    def claim(self, audit_id=None):
        """Move the oldest queued audit (or the given one, if still queued) to running and
        return it, or None when there is nothing to do. SKIP LOCKED lets several workers
        poll at once without ever taking the same audit."""
        where = "status = 'queued' AND deleted_at IS NULL"
        params = {}
        if audit_id:
            where += " AND audit_id = %(audit_id)s::uuid"
            params["audit_id"] = audit_id
        return self._run(f"""
            UPDATE public.audits a
            SET status = 'running', started_at = {NOW}, heartbeat_at = {NOW},
                attempts = a.attempts + 1, processed_sessions = 0, error = NULL
            WHERE a.audit_id = (SELECT audit_id FROM public.audits
                                WHERE {where}
                                ORDER BY created_at
                                LIMIT 1
                                FOR UPDATE SKIP LOCKED)
              AND a.status = 'queued'
            {CLAIM_RETURNING}""", params)

    # ---- while running ---------------------------------------------------------------------

    def heartbeat(self, project_id, audit_id, processed=None, claimed_at=None):
        """Renew the lease and move the progress bar. False means the audit is no longer
        running (cancelled or deleted under the job): the cue to stop."""
        row = self._run(f"""
            UPDATE public.audits
            SET heartbeat_at = {NOW},
                processed_sessions = CASE WHEN %(processed)s::int IS NULL THEN processed_sessions
                                          ELSE LEAST(GREATEST(%(processed)s::int, processed_sessions), sample_size) END
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND deleted_at IS NULL AND status = 'running'
              AND {OWN_CLAIM}
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id, "processed": processed, "claimed": claimed_at})
        return row is not None

    # ---- outcomes --------------------------------------------------------------------------

    def finish(self, project_id, audit_id, report, html_key=None, pdf_key=None, metadata=None, claimed_at=None):
        """Store the report (and the run's metadata) and move to ready in one statement, so a ready
        audit always has a report to serve. False when the audit left running first (cancelled/deleted)."""
        row = self._run(f"""
            UPDATE public.audits
            SET report = %(report)s::jsonb, health = %(health)s, status = 'ready',
                processed_sessions = sample_size, finished_at = {NOW}, heartbeat_at = NULL,
                html_key = COALESCE(%(html)s, html_key), pdf_key = COALESCE(%(pdf)s, pdf_key), error = NULL,
                metadata = COALESCE(%(meta)s::jsonb, metadata)
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND deleted_at IS NULL AND status = 'running'
              AND {OWN_CLAIM}
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id, "report": json.dumps(report, ensure_ascii=False),
                                    "health": report.get("health"), "html": html_key, "pdf": pdf_key,
                                    "meta": _json(metadata), "claimed": claimed_at})
        return row is not None

    def fail(self, project_id, audit_id, cause, metadata=None, claimed_at=None):
        row = self._run(f"""
            UPDATE public.audits
            SET status = 'failed', error = %(cause)s, finished_at = {NOW}, heartbeat_at = NULL,
                metadata = COALESCE(%(meta)s::jsonb, metadata)
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND deleted_at IS NULL AND status = 'running'
              AND {OWN_CLAIM}
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id, "cause": (cause or "")[:1000],
                                    "meta": _json(metadata), "claimed": claimed_at})
        return row is not None

    def save_metadata(self, project_id, audit_id, metadata, claimed_at=None):
        """Record a run's metadata whatever the audit's status: a run that was cancelled or deleted
        under the job still took time and tokens. False when there is no such audit."""
        return self._run(f"""
            UPDATE public.audits SET metadata = %(meta)s::jsonb
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND {OWN_CLAIM}
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id, "meta": _json(metadata) or "{}",
                                    "claimed": claimed_at}) is not None

    def release(self, project_id, audit_id, claimed_at=None):
        """Hand a running audit back to the queue (worker shutdown). The next claim starts it
        again from the beginning, and the claim this run made is given back: a deploy is not
        the audit's fault."""
        row = self._run(f"""
            UPDATE public.audits
            SET status = 'queued', started_at = NULL, heartbeat_at = NULL, processed_sessions = 0,
                attempts = GREATEST(attempts - 1, 0)
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND deleted_at IS NULL AND status = 'running'
              AND {OWN_CLAIM}
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id, "claimed": claimed_at})
        return row is not None

    def reap_stale(self, minutes, max_attempts=MAX_ATTEMPTS):
        """Running audits whose worker stopped renewing the heartbeat (it died: a deploy past its
        stop timeout, out of memory, a lost task). Below max_attempts they go back to the queue to
        run again; at the cap they fail. Returns the failed ones.
        Audits started by the API's in-process stub runner have no heartbeat; started_at stands in."""
        stale = (f"status = 'running' AND deleted_at IS NULL "
                 f"AND COALESCE(heartbeat_at, started_at) < {NOW} - make_interval(mins => %(minutes)s)")
        params = {"cause": STALE_CAUSE, "minutes": int(minutes), "max": int(max_attempts)}
        again = self._run(f"""
            UPDATE public.audits
            SET status = 'queued', started_at = NULL, heartbeat_at = NULL, processed_sessions = 0, error = NULL
            WHERE {stale} AND attempts < %(max)s
            {REAPED_RETURNING}""", params, many=True)
        for r in again:
            logger.warning("audit %s (project %s): no heartbeat for %s minutes, back in the queue (attempt %s of %s)",
                           r["audit_id"], r["project_id"], minutes, r["attempts"], max_attempts)
        failed = self._run(f"""
            UPDATE public.audits
            SET status = 'failed', error = %(cause)s, finished_at = {NOW}, heartbeat_at = NULL
            WHERE {stale} AND attempts >= %(max)s
            {REAPED_RETURNING}""", params, many=True)
        for r in failed:
            logger.warning("audit %s (project %s): no heartbeat for %s minutes after %s attempts, marked failed",
                           r["audit_id"], r["project_id"], minutes, r["attempts"])
        return failed

    # ---- files of deleted audits -------------------------------------------------------------

    def deleted_with_files(self, limit=20):
        """Deleted audits that still have stored files (never one still running)."""
        return self._run("""
            SELECT project_id, audit_id::text AS audit_id, html_key, pdf_key, slides_key FROM public.audits
            WHERE deleted_at IS NOT NULL AND status <> 'running'
              AND (html_key IS NOT NULL OR pdf_key IS NOT NULL OR slides_key IS NOT NULL)
            ORDER BY deleted_at
            LIMIT %(n)s""", {"n": int(limit)}, many=True)

    def clear_files(self, project_id, audit_id):
        """Forget a deleted audit's file keys once the files are gone."""
        self._run("""
            UPDATE public.audits SET html_key = NULL, pdf_key = NULL, slides_key = NULL
            WHERE project_id = %(pid)s AND audit_id = %(aid)s::uuid AND deleted_at IS NOT NULL
            RETURNING audit_id""", {"pid": project_id, "aid": audit_id})

    # ---- reads -----------------------------------------------------------------------------

    def status(self, audit_id):
        """The audit's status, "deleted", or None when there is no such audit."""
        row = self._run("""SELECT status, deleted_at IS NOT NULL AS deleted FROM public.audits
                           WHERE audit_id = %(aid)s::uuid""", {"aid": audit_id})
        if not row:
            return None
        return "deleted" if row["deleted"] else row["status"]

    def notify_settings(self, audit_id):
        return self._run("""
            SELECT notify, notify_user_ids FROM public.audits WHERE audit_id = %(aid)s::uuid""", {"aid": audit_id})

    def recipients(self, project_id, user_ids, creator_id):
        """Who an audit's email goes to: those of user_ids who may still open the project's audits
        (active, with an address, in the project's tenant, a role that covers the project and,
        where roles apply, the AUDITS permission), in the order given, plus the project's name and
        the creator's, for the note under the email."""
        ids = [int(i) for i in user_ids or []]
        people = self._run(f"""
            SELECT u.user_id, u.email, coalesce(u.name, '') AS name
            FROM public.users u
            JOIN public.projects p ON p.project_id = %(pid)s AND p.tenant_id = u.tenant_id AND p.deleted_at IS NULL
            JOIN public.tenants t ON t.tenant_id = u.tenant_id AND t.deleted_at IS NULL
            JOIN public.roles r ON r.role_id = u.role_id
            WHERE u.user_id = ANY(%(ids)s) AND u.deleted_at IS NULL AND NOT u.service_account
              AND coalesce(u.email, '') <> ''
              AND (r.all_projects OR EXISTS (SELECT 1 FROM public.roles_projects rp
                                             WHERE rp.role_id = r.role_id AND rp.project_id = p.project_id))
              AND ({PLAN_WITHOUT_ROLES} OR 'AUDITS' = ANY(r.permissions))""",
                           {"pid": project_id, "ids": ids}, many=True) if ids else []
        order = {uid: n for n, uid in enumerate(ids)}
        people.sort(key=lambda p: order.get(p["user_id"], len(ids)))
        meta = self._run("""
            SELECT coalesce(p.name, '') AS project_name,
                   (SELECT coalesce(nullif(u.name, ''), u.email, '') FROM public.users u WHERE u.user_id = %(cid)s) AS creator_name
            FROM public.projects p WHERE p.project_id = %(pid)s""", {"pid": project_id, "cid": creator_id}) or {}
        return {"people": people, "project_name": meta.get("project_name") or "", "creator_name": meta.get("creator_name") or ""}

    def mark_notified(self, audit_id):
        """Take the audit's one email: True the first time, False once it has gone out (a run that
        was retried, or a second worker)."""
        return self._run(f"""
            UPDATE public.audits SET notified_at = {NOW}
            WHERE audit_id = %(aid)s::uuid AND notified_at IS NULL
            RETURNING audit_id""", {"aid": audit_id}) is not None
