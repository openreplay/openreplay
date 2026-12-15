"""The email an audit sends when its report is ready.

The users picked at create (public.audits.notify_user_ids) each get it. An audit
from before the list emails its creator when its notify flag is on. Failed and
cancelled audits send nothing: the Audits list shows them. Each audit sends once
(notified_at), so a run that is retried never emails twice.
Uses melonade's SMTP settings (EMAIL_*); with no EMAIL_HOST the sender logs an
error and nothing is sent. The email is the v3 design's audit email: Jinja2 templates
utils/html/email/audit_ready.html (on base.html: light and dark, the mobile rules) and
audit_ready.txt, its plain-text part; this module only builds their context.
"""
import logging
import re

from utils.email_templates import render

logger = logging.getLogger(__name__)

DEFAULT_LINK = "{site}/{projectId}/audits/{auditId}"
# a finding's severity as the Impact chip: critical (with the critical icon) High, major Medium, minor Low
IMPACT = {"critical": ("High", "danger"), "major": ("Medium", "warning"), "minor": ("Low", "neutral")}
TOP_FINDINGS = 3
NOTE_MAX = 90  # characters in a finding's description line; past it the line is cut with "…"
MISSING = "–"
_FIRST_SENTENCE = re.compile(r"(.+?[.!?])(?=\s|$)")
_CLAUSE = re.compile(r",\s|;\s|\s\(|\s[–—-]\s")  # where a long sentence can be cut and still read


def report_link(template, site, project_id, audit_id):
    return (template or DEFAULT_LINK).format(site=(site or "").rstrip("/"), projectId=project_id, auditId=audit_id)


def check_link_template(template):
    """None when the template makes a link, else why not ({site}, {projectId} and {auditId}
    are the only placeholders)."""
    if not template:
        return None
    try:
        report_link(template, "https://example.com", 1, "a")
    except (KeyError, IndexError, ValueError) as e:
        return f"unknown or broken placeholder {e}; use {{site}}, {{projectId}} and {{auditId}}"
    return None


def _tiles(report):
    """The report's number tiles by key (the web.numbers and errors.numbers sections), {} without them."""
    secs = report.get("sections") or []
    tiles = {}
    for s in secs.values() if isinstance(secs, dict) else secs:
        data = s.get("data") if isinstance(s, dict) else None
        for t in (data.get("metrics") or []) if isinstance(data, dict) else []:
            if isinstance(t, dict) and t.get("key"):
                tiles.setdefault(t["key"], t)
    return tiles


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _count(n):
    return f"{int(n):,}" if _num(n) and n >= 0 else MISSING


def _share(v):
    return f"{v:.1f}%" if _num(v) else MISSING


def _change(now, before):
    """The sessions note: the change on the period before, green up and red down."""
    if not _num(now) or not _num(before) or before <= 0:
        return "no comparison", "muted"
    ch = 100.0 * (now - before) / before
    if round(ch, 1) == 0:
        return "No change", "muted"
    return (f"Up {ch:.1f}%", "success") if ch > 0 else (f"Down {abs(ch):.1f}%", "danger")


def _cells(meta, tiles):
    """The metrics row: sessions (and the change on the period before), users, and the shares of
    sessions with a failed request and with a JS error; [] when the report has none of them."""
    t = lambda k: tiles.get(k) or {}  # noqa: E731
    sessions = meta.get("sessions") if _num(meta.get("sessions")) else t("sessions").get("value")
    users = meta.get("users") if _num(meta.get("users")) else t("users").get("value")
    failed, js = t("failedRequests").get("value"), t("jsErrors").get("value")
    if not any(_num(v) for v in (sessions, users, failed, js)):
        return []
    note, tone = _change(sessions, t("sessions").get("prev"))

    def cell(label, value, text, note, tone="muted", change=False):
        return {"label": label, "value": text, "note": note if _num(value) else "not counted", "tone": tone,
                "change": change, "counted": _num(value)}
    return [cell("Sessions", sessions, _count(sessions), note, tone, change=True),
            cell("Users", users, _count(users), "people"),
            cell("Failed requests", failed, _share(failed), "of sessions"),
            cell("JS errors", js, _share(js), "of sessions")]


def _one_line(text, limit=NOTE_MAX):
    """A finding's detail as its description line: the first sentence; longer than `limit`, it is
    cut with "…" at the last clause break that keeps at least half of it, else at the last word.
    None without one."""
    t = " ".join(str(text or "").split())
    m = _FIRST_SENTENCE.match(t)
    t = m.group(1) if m else t
    if len(t) > limit:
        breaks = [b.start() for b in _CLAUSE.finditer(t[:limit + 1]) if b.start() >= limit // 2]
        t = (t[:breaks[-1]] if breaks else t[:limit].rsplit(" ", 1)[0]).rstrip(" ,;:–—-") + "…"
    return t or None


def _findings(findings):
    """The top findings as the list rows, each with its impact chip and one line of its detail, and
    the line under them."""
    rows = []
    for f in findings[:TOP_FINDINGS]:
        level, kind = IMPACT.get(f.get("severity"), IMPACT["minor"])
        rows.append({"text": f["title"], "note": _one_line(f.get("detail")), "level": level, "kind": kind,
                     "critical": f.get("severity") == "critical"})
    more = len(findings) - TOP_FINDINGS
    return rows, (f"and {more} more in the report" if more > 0 else None)


def _scope(meta):
    """What the report covers, as the deck names it: the period and the segments (or full traffic)."""
    sc = meta.get("scope") or {}
    if sc.get("kind") == "segments":
        who = ", ".join(s.get("name") or "" for s in sc.get("segments") or [] if s.get("name")) or sc.get("name")
    elif sc.get("kind") == "segment":
        who = sc.get("name") or meta.get("segmentName")
    elif sc.get("kind") == "full":
        who = "Full traffic"
    else:
        who = meta.get("segmentName")
    return " · ".join(x for x in (meta.get("periodLabel"), who) if x) or None


def context(audit, report, link, project_name="", added_by=None):
    """What the audit_ready templates show: what the report covers, its numbers (sessions, users,
    failed requests, JS errors) and its top findings when AI sections wrote them. added_by: the
    creator's name when the email goes to someone the creator picked."""
    meta = report.get("meta") or {}
    name = audit.get("name") or meta.get("title") or "Your audit"
    summary = report.get("summary") or {}
    findings, more = _findings([f for f in summary.get("findings") or [] if isinstance(f, dict) and f.get("title")])
    scope = _scope(meta)
    return {"title": f"Audit ready: {name}", "chip_label": "Audit",
            "preheader": f"{name}: {scope}" if scope else (summary.get("headline") or f"{name} is ready."),
            "name": name, "scope": scope, "cells": _cells(meta, _tiles(report)), "findings": findings, "more": more,
            "link": link, "added_by": added_by or None, "project": project_name or None}


def ready_email(audit, report, link, project_name="", added_by=None):
    """Subject, HTML and plain text for a finished report (see context)."""
    ctx = context(audit, report, link, project_name, added_by)
    subject = f"Audit “{ctx['name']}” is ready" if added_by else f"Your audit “{ctx['name']}” is ready"
    return subject, render("audit_ready.html", **ctx), render("audit_ready.txt", **ctx)


def recipient_ids(audit, outcome):
    """Who this outcome's email is for: every user picked, and only for a ready report (a failed or
    cancelled audit emails nobody). An audit from before the list: the creator, when its notify
    flag is on."""
    if outcome != "ready":
        return []
    ids = [int(i) for i in (audit.get("notify_user_ids") or [])]
    if not ids and audit.get("notify"):
        ids = [int(audit["user_id"])]
    return ids


def send(store, audit, outcome, report=None, link_template=None, site=None, sender=None):
    """Email the audit's recipients when `outcome` is ready; any other outcome sends nothing. Never
    raises: a failed email must not change the audit's outcome. Returns how many emails were
    handed to SMTP."""
    if outcome != "ready":
        return 0
    aid = audit.get("audit_id")
    try:
        current = store.notify_settings(aid)
        if current is not None:
            audit = dict(audit, **current)
        ids = recipient_ids(audit, outcome)
        if not ids:
            return 0
        if not store.mark_notified(aid):
            logger.info("audit %s: its email has already been sent", aid)
            return 0
        who = store.recipients(audit["project_id"], ids, audit["user_id"])
        if not who["people"]:
            logger.info("audit %s: no recipient can still receive it, nothing sent", aid)
            return 0
        link = report_link(link_template, site, audit["project_id"], aid)
        if sender is None:
            from utils.email_handler import send_html as sender
    except Exception as e:
        logger.error("audit %s: %s email not sent: %s", aid, outcome, str(e)[:300])
        return 0
    sent = 0
    for p in who["people"]:
        added_by = None if int(p["user_id"]) == int(audit["user_id"]) else (who["creator_name"] or "A teammate")
        try:
            subject, body, text = ready_email(audit, report or {}, link, who["project_name"], added_by)
            sender(body, subject, p["email"], text)
            sent += 1
        except Exception as e:  # one bad address must not keep the others from their email
            logger.error("audit %s: %s email to user %s not sent: %s", aid, outcome, p["user_id"], str(e)[:300])
    return sent
