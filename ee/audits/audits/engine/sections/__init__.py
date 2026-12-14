"""Section-based reports (schema version 4).

A report is the list of sections the audit asks for (type_inputs.sections, else its type's preset).
Data sections are counted exactly in ClickHouse and need no AI; the planner decides which
collectors run and for which window, each collector runs once, and sections share its result.
AI sections (engine/sections/ai.py) name the model stages they need; each stage runs once after
the collectors, and the session sample the stages read is collected (in the same pool as the
collectors) only when a chosen stage reads it.

    report = sections.run(audit)                 # data sections only: no sample, no model
    report = sections.run(audit, ai=ai.AI(...))  # with AI sections

A window is the period the audit stored (periodStart..periodEnd, UTC seconds). An audit from before
periods were stored has none: its window is periodDays whole UTC days ending at the start of today
(yesterday is its last day). The comparison is the same length just before the window, read only for
collectors that comparing sections use and only when the data floor (oldest stored session) covers it.
A window under two days (the last 24 hours) is read by the hour, and the sections that need whole
days (retention) are left out with a note.
"""
import concurrent.futures as cf
import time

from . import ai as ai_sections
from . import collectors, registry
from .build import BUILDERS, Results, pct, weekend_days
from .collectors import Ctx, data_floor, project_info
from .scope import DAY, HOUR, Scope, UnionScope, unit_of

SCHEMA_VERSION = 4
COLLECT_END = 0.85     # share of the progress bar the collectors fill
AI_COLLECT_END = 0.3   # ... when AI stages follow them
AI_END = 0.92          # the AI stages fill the bar up to here; storing the outputs does the rest


def sections_for(audit):
    """The audit's section keys, in display order: inputs.sections, else the type's preset."""
    from .. import report_types
    keys = (audit.get("inputs") or {}).get("sections") or report_types.TYPES.get(audit.get("type") or "", {}).get("sections") or []
    return registry.check(list(keys))


def is_data_only(audit):
    keys = sections_for(audit)
    return bool(keys) and registry.is_data_only(keys)


def windows(period_days, floor, end_ts=None, period=None):
    """(window, comparison window, clamped, comparison available). `period`: the audit's stored
    (start, end), else period_days whole days up to `end_ts` (default now)."""
    if period:
        start, end = int(period[0]), int(period[1])
    else:
        end = (int(end_ts or time.time()) // DAY) * DAY
        start = end - int(period_days) * DAY
    clamped = floor > start
    if clamped and unit_of((start, end)) == "hour":  # the last hours: start where the data starts
        start = floor
        if start >= end:
            raise SystemExit("No session is stored for this period yet. Try again later.")
    elif clamped:  # older sessions are gone: start at the first whole day that is stored
        start = -(-floor // DAY) * DAY
        if start >= end:
            raise SystemExit("No whole day of sessions is stored for this period yet. Try again tomorrow.")
    prev = (start - (end - start), start)
    return (start, end), prev, clamped, (not clamped and 0 < floor <= prev[0])


def audit_period(audit):
    """The audit's stored (start, end) in epoch seconds, or None for an audit made before they were stored."""
    s, e = audit.get("periodStart"), audit.get("periodEnd")
    return (int(s), int(e)) if s and e and e > s else None


def _failure_text(e):
    msg = str(e)
    if "TIMEOUT" in msg.upper() or "timed out" in msg:
        return "The query took too long and was stopped. The rest of the report is complete; run the report again to retry."
    return "The data for this section could not be read. The rest of the report is complete; run the report again to retry."


SHORT_WINDOW = ("Retention needs at least two days of sessions, so it is left out of a report on the last 24 hours. "
                "Choose a longer period to see it.")

AI_UNAVAILABLE = ("This section could not be written for this run. The rest of the report is complete; rerun the "
                  "audit later to add it.")


def run(audit, end_ts=None, hooks=None, log=print, workers=6, ai=None, ai_unavailable=None):
    """`ai`: an ai.AI (model client and sample collector), needed only when an AI section is chosen.
    `ai_unavailable`: why there is no model for this run (the worker could not open one); the data
    sections are still built and the AI sections say they could not be written, unless every chosen
    section needs the model."""
    t0 = time.time()
    keys = sections_for(audit)
    stages = registry.run_stages_for(keys)
    if stages and ai is None:
        if ai_unavailable is None:
            raise SystemExit("This report has AI sections, but no AI model is set up for this run.")
        if all(registry.SECTIONS[k]["kind"] == "ai" for k in keys):
            raise SystemExit("This report could not be written right now. Rerun the audit later.")
        stages = []  # no sample, no stage: the AI sections are marked below
    pid = int(audit["projectId"])
    floor = data_floor(pid)
    cur, prev, clamped, compare_ok = windows(audit["periodDays"], floor, end_ts, audit_period(audit))
    unit = unit_of(cur)
    # sections that need more days than the window has are not collected; they say so
    short = {k for k in keys if (cur[1] - cur[0]) < registry.MIN_DAYS.get(k, 0) * DAY}
    project = project_info(pid)
    scope = audit_scope(pid, audit)
    ctx = Ctx(pid, scope, project["metaKeys"], audit.get("segmentId") or "", log, chosen=audit.get("segments"))
    jobs = registry.plan([k for k in keys if k not in short], compare_ok)
    if ai is None:
        jobs = [j for j in jobs if j[0] != "sample"]
    collect_end = AI_COLLECT_END if stages else COLLECT_END
    log(f"[sections] {audit.get('name') or 'audit'} · project {pid} · {len(keys)} sections · {len(jobs)} collector runs"
        f"{f' · AI stages: {chr(44).join(stages)}' if stages else ' · no AI'}"
        f" · {time.strftime('%Y-%m-%d', time.gmtime(cur[0]))}..{time.strftime('%Y-%m-%d', time.gmtime(cur[1] - 1))}"
        f"{' · compared with the days before' if compare_ok else ' · no comparison'}")

    results, errors, timing = {}, {}, {}
    pool = cf.ThreadPoolExecutor(workers)
    try:
        def one(job):
            s = time.time()
            if job[0] == "sample":
                out = ai_sections.collect_sample(ai, audit, cur[1])
            else:
                out = collectors.COLLECTORS[job[0]](ctx, cur if job[1] == "cur" else prev)
            timing[f"{job[0]}:{job[1]}"] = round(time.time() - s, 1)
            return out

        futures = {pool.submit(one, j): j for j in jobs}
        for done, f in enumerate(cf.as_completed(futures), 1):
            job = futures[f]
            try:
                results[job] = f.result()
            except Exception as e:  # one collector's failure costs only the sections that read it
                errors[job] = e
                log(f"[sections] {job[0]} ({job[1]}) failed: {str(e)[:300]}")
            if hooks:
                hooks.set(collect_end * done / len(jobs))
                hooks.check()
    except BaseException:
        pool.shutdown(wait=False, cancel_futures=True)
        raise
    pool.shutdown()

    summary = results.get(("summary", "cur"))
    if summary is not None and not summary["total"].get("sessions"):
        raise SystemExit("The audit matches no sessions in this period. Nothing to report.")
    # an earlier window whose read failed is simply absent: those tiles show no change
    R = Results(results, compare_ok, project["metaKeys"], unit)
    scope_name = audit.get("segmentName") or ("Filtered sessions" if scope.filtered else "Full traffic")
    period, compare = period_meta(audit, R, cur, prev, clamped, compare_ok, floor)
    X = {"scopeName": scope_name, "period": period, "compare": compare, "weekend": weekend_days(audit.get("weekend"))}
    built = {}
    for k in keys:
        s = registry.SECTIONS[k]
        if s["kind"] != "data":
            continue
        entry = {"key": k, "group": s["group"], "kind": s["kind"], "block": s["block"], "title": s["title"],
                 "compare": s["compare"], "collectors": s["collectors"], "data": None}
        failed = [errors[(c, "cur")] for c in s["collectors"] if (c, "cur") in errors]
        if k in short:
            entry["unavailable"] = True
            entry["error"] = SHORT_WINDOW
        elif failed:
            entry["error"] = _failure_text(failed[0])
        else:
            try:
                entry["data"] = BUILDERS[k](R, X)
            except Exception as e:
                log(f"[sections] building {k} failed: {type(e).__name__}: {str(e)[:300]}")
                entry["error"] = "This section could not be built. The rest of the report is complete."
        built[k] = entry

    ai_info = None
    if ai is None:
        for k in keys:
            s = registry.SECTIONS[k]
            if s["kind"] == "ai":
                built[k] = {"key": k, "group": s["group"], "kind": "ai", "block": s["block"], "title": s["title"],
                            "compare": s["compare"], "collectors": s["collectors"], "stages": registry.stages_for([k]),
                            "aiCalls": 0, "data": None, "error": AI_UNAVAILABLE}
    if stages:
        ev = results.get(("sample", "cur"))
        sample_error = errors.get(("sample", "cur"))

        def summary_input():  # facts from the data sections as built, so the summary quotes what the reader sees
            data = [dict(built[k], groupTitle=GROUP_TITLES[built[k]["group"]]) for k in keys if k in built]
            if "ux.frustrations" not in keys and ("frictions", "cur") in results:
                # read for the summary and quick wins only: the model sees them, the reader does not
                try:
                    data.append({"key": "ux.frustrations", "group": "ux", "groupTitle": GROUP_TITLES["ux"], "block": "frictions",
                                 "title": registry.SECTIONS["ux.frustrations"]["title"],
                                 "data": BUILDERS["ux.frustrations"](R, {})})
                except Exception as e:
                    log(f"[sections] frictions for the summary failed: {type(e).__name__}: {str(e)[:200]}")
            meta = {"period": period, "compare": compare, "scopeText": scope_text(scope, scope_name)}
            facts = ai_sections.report_facts(data, R, meta, ev)
            shown = lambda k: (built.get(k) or {}).get("data") if k in keys else None  # noqa: E731
            return {"facts": facts, "about": about_text(audit, project, keys, period, compare, scope, scope_name), "keys": keys,
                    "frictions": shown("ux.frustrations"), "issues": shown("journeys.issues")}

        before = ai.answered()
        res, stage_errors, calls = ai_sections.run_stages(stages, ev, sample_error, ai, summary_input, hooks, log,
                                                         span=(collect_end, AI_END),
                                                         data={"journeyPeople": results.get(("journeyPeople", "cur"))})
        for k in keys:
            if registry.SECTIONS[k]["kind"] == "ai":
                built[k] = ai_sections.section(k, res, stage_errors, calls, ev, log)
        try:  # insights, highlights and journey tags: an extra, never a reason to lose a section
            ai_sections.apply(built, res, results.get(("frictions", "cur")))
        except Exception as e:
            log(f"[sections] adding insights failed: {type(e).__name__}: {str(e)[:300]}")
        usage = ai.llm.usage()
        ai_info = {"calls": ai.answered() - before, "stages": calls, "summary": res.get("summary"),
                   "sample": ai_sections._sample_info(ev) if ev else None, "appUrl": (ev or {}).get("appUrl") or "",
                   "usage": {**usage, "model": ai.llm.model_id(ai.model), "fastModel": ai.llm.model_id(ai.fast_model)}}
    out = [built[k] for k in keys]
    report = assemble(audit, project, keys, out, R, cur, prev, clamped, compare_ok, scope, scope_name,
                      len(jobs), round(time.time() - t0, 1), timing, floor, ai_info)
    log(f"[sections] done in {report['meta']['seconds']} s, {sum(1 for e in out if e.get('error'))} sections failed")
    return report


def _day(ts):
    return time.strftime("%Y-%m-%d", time.gmtime(ts))


def _stamp(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


GROUP_TITLES = {k: title for k, title, _ in registry.GROUPS}


def audit_scope(pid, audit):
    """The sessions the audit reads: in segments mode those in any of its segments, else its filter's."""
    segs = audit.get("segments") or []
    if segs and not (audit.get("filter") or {}).get("filters"):
        return UnionScope(pid, segs)
    return Scope(pid, audit.get("filter"))


def scope_text(scope, scope_name):
    if isinstance(scope, UnionScope):
        names = ", ".join(f'"{n}"' for n in scope.segment_names)
        return (f"the sessions in the saved segment {names}" if len(scope.segment_names) == 1
                else f"the sessions in any of the saved segments {names} (a session in several counts once)")
    return (f"the saved segment \"{scope_name}\" ({'; '.join(scope.described)})" if scope.filtered
            else "full traffic (every session in the project)")


def about_text(audit, project, keys, period, compare, scope, scope_name):
    """One paragraph telling the summary what the report is and which sections the reader sees."""
    from .. import report_types
    t = report_types.TYPES.get(audit.get("type") or "", {})
    by_group = {}
    for k in keys:
        s = registry.SECTIONS[k]
        if k != "ai.summary":
            by_group.setdefault(GROUP_TITLES[s["group"]], []).append(s["title"])
    shown = "; ".join(f"{g}: {', '.join(ts)}" for g, ts in by_group.items()) or "only this summary"
    cmp = f"compared with the {compare['label']} ({compare['start']} to {compare['end']})" if compare["available"] \
        else "with no comparison (the earlier sessions are no longer stored)"
    return (f"{t.get('title', 'Report')} for project \"{project['name']}\", {scope_text(scope, scope_name)}, "
            f"{period['start']} to {period['end']} ({period['label']}), {cmp}. Sections the reader sees: {shown}.")


def span_text(w):
    """How long a window is, as the report says it: 24 hours, 7 days."""
    if unit_of(w) == "hour":
        h = round((w[1] - w[0]) / HOUR)
        return f"{h} hour{'' if h == 1 else 's'}"
    d = _days(w)
    return f"{d} day{'' if d == 1 else 's'}"


def _days(w):
    return -(-int(w[1] - w[0]) // DAY)  # a custom range ending today ends in a part day


MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def range_text(a, b):
    """Two ISO days as the deck writes a range: 14 Nov 2026, 1–14 Nov 2026, 28 Oct – 3 Nov 2026."""
    ta, tb = time.strptime(a, "%Y-%m-%d"), time.strptime(b, "%Y-%m-%d")
    dm = lambda t: f"{t.tm_mday} {MONTHS[t.tm_mon - 1]}"  # noqa: E731
    if a == b:
        return f"{dm(tb)} {tb.tm_year}"
    if ta.tm_year != tb.tm_year:
        return f"{dm(ta)} {ta.tm_year} – {dm(tb)} {tb.tm_year}"
    if ta.tm_mon != tb.tm_mon:
        return f"{dm(ta)} – {dm(tb)} {tb.tm_year}"
    return f"{ta.tm_mday}–{dm(tb)} {tb.tm_year}"


def period_label(audit, cur):
    """The period as the list and the cover name it: the dates of a custom range, else Last 24 hours / Last N days."""
    if audit.get("periodCustom"):
        return range_text(_day(cur[0]), _day(cur[1] - 1))
    return f"Last {span_text(cur)}"


def period_meta(audit, R, cur, prev, clamped, compare_ok, floor):
    days = _days(cur)
    unit = unit_of(cur)
    cov = R.r.get(("coverage", "cur")) or {"gaps": []}
    covp = R.r.get(("coverage", "prev")) or {"gaps": []}
    asked = f"{audit['periodDays']} day{'' if audit['periodDays'] == 1 else 's'}" if unit == "day" else "24 hours"
    note = (f"Sessions are kept for about a month, so this report covers {span_text(cur)} instead of {asked}."
            if clamped else "")
    kind = "custom" if audit.get("periodCustom") else "rolling" if unit == "hour" else "days"
    period = {"start": _day(cur[0]), "end": _day(cur[1] - 1), "days": days, "label": span_text(cur), "requestedDays": audit["periodDays"],
              "kind": kind, "seriesUnit": unit, "startAt": _stamp(cur[0]), "endAt": _stamp(cur[1]),
              "clamped": clamped, "note": note, "gaps": cov["gaps"]}
    compare = {"kind": "previous", "label": f"previous {span_text(prev)}", "start": _day(prev[0]), "end": _day(prev[1] - 1),
               "available": compare_ok, "missingBefore": _day(floor) if not compare_ok and floor else None,
               "gaps": covp["gaps"] if compare_ok else []}
    return period, compare


def scope_meta(audit, scope, scope_name):
    """What the report covers. A segments audit covers the sessions in any of its segments, named
    here so the deck can say so."""
    if isinstance(scope, UnionScope):
        return {"kind": "segments", "name": scope_name, "filter": "; ".join(scope.described),
                "segments": [{"id": s.get("id") or "", "name": s.get("name") or ""} for s in audit.get("segments") or []]}
    return {"kind": "segment" if scope.filtered else "full", "name": scope_name, "filter": "; ".join(scope.described)}


def headline(R, days, compare_ok):
    """One plain sentence for the product's list and the email; numbers only, no judgement."""
    s = (R.r.get(("summary", "cur")) or {}).get("total") or {}
    if not s.get("sessions"):
        return ""
    span = f"{days} days" if isinstance(days, int) else days  # a window's span_text, or a day count
    text = f"{s['sessions']:,} sessions from {s['users']:,} users in {span}"
    p = ((R.r.get(("summary", "prev")) or {}).get("total") or {}) if compare_ok else {}
    if p.get("sessions"):
        ch = 100.0 * (s["sessions"] - p["sessions"]) / p["sessions"]
        text += f", {'up' if ch >= 0 else 'down'} {abs(ch):.1f}% on the {span} before"
    text += "."
    f = (R.r.get(("failures", "cur")) or {}).get("total")
    if f and f.get("sessions"):
        text += (f" {pct(f['req'], f['sessions'])}% of sessions hit a failed request and "
                 f"{pct(f['js'], f['sessions'])}% a JavaScript error.")
    return text


def assemble(audit, project, keys, sections, R, cur, prev, clamped, compare_ok, scope, scope_name, runs, seconds, timing,
             floor, ai_info=None):
    from .. import report_types
    s = (R.r.get(("summary", "cur")) or {}).get("total") or {}
    t = report_types.TYPES.get(audit.get("type") or "", {})
    title = audit.get("segmentName") or audit.get("name") or scope_name
    period, compare = period_meta(audit, R, cur, prev, clamped, compare_ok, floor)
    summary = {"headline": headline(R, span_text(cur), compare_ok), "body": "", "findings": []}
    written = (ai_info or {}).get("summary")
    if written:  # the list and the email show the model's headline only when every number in it checked out
        summary = {"headline": written["headline"] if not written["unverified"] else summary["headline"],
                   "body": written["body"], "findings": [{"severity": f["severity"], "title": f["title"], "detail": f["detail"]}
                                                          for f in written["findings"]],
                   # the executive summary slide and the insight before it
                   "points": written.get("points") or [], "insight": (written.get("insights") or {}).get("summary"),
                   "unverified": written["unverified"]}
    return {
        "schemaVersion": SCHEMA_VERSION,
        "health": None,
        "reportType": {"key": audit.get("type"), "title": t.get("title", "Report"), "question": t.get("question", ""),
                       "lead": None, "inputs": audit.get("inputs") or {}, "source": audit.get("typeSource") or "",
                       "sections": keys, "sectionsFrom": "chosen on the audit" if (audit.get("inputs") or {}).get("sections")
                       else "the report type"},
        "meta": {
            "title": title, "auditName": audit.get("name") or "", "projectId": audit["projectId"], "projectName": project["name"],
            "orgName": project.get("org") or "",
            "subtitle": f"{t.get('title', 'Report')} · {time.strftime('%B %Y', time.gmtime(cur[1] - DAY))}",
            "segmentName": audit.get("segmentName") or "", "periodLabel": period_label(audit, cur),
            "sampleSize": s.get("sessions", 0), "matchedSessions": s.get("sessions", 0), "sessions": s.get("sessions", 0),
            "users": s.get("users", 0), "projectSessions": None,
            "scope": scope_meta(audit, scope, scope_name),
            "filterDescription": "; ".join(scope.described),
            "period": period, "compare": compare,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "auditId": audit.get("id"),
            "source": audit.get("source") or "", "createdBy": audit.get("createdBy") or "",
            "aiCalls": (ai_info or {}).get("calls", 0), "collectorRuns": runs, "seconds": seconds,
            "sample": (ai_info or {}).get("sample"), "appUrl": (ai_info or {}).get("appUrl") or "",
        },
        "summary": summary,
        "scorecard": [], "journey": {"steps": [], "note": "", "callout": ""},
        "artifacts": {"pdf": False, "slides": False, "html": False},  # the worker sets them once the files are stored
        "sections": sections,
        "method": {"ai": dict(ai_info["usage"], calls=ai_info["calls"], stages=ai_info["stages"]) if ai_info else {"calls": 0},
                   "collectors": timing,
                   "thresholds": {k: list(v) for k, v in collectors.THRESH.items()}},
    }
