"""Stage 1 and 2: resolve an audit and collect its evidence with SQL only.

Nothing here calls a model. Every count and rate in the final report comes
from this file (or from the deterministic maths in analyze.py), so a figure
can always be traced back to a query.
"""
import calendar
import json
import math
import random
import re
import statistics
import time
import zlib
from collections import Counter, defaultdict
from urllib.parse import urlparse

from . import db, report_types
from .filters import compile_filter_group

TYPE_INPUTS = ("steps", "features", "goal", "pages", "compare", "breakdown", "flowName", "sections")

FRICTION = ("hesitation", "back_and_forth", "frustration")
SIGNALS = [  # (key, label shown in the report)
    ("drop_off", "Dropped off"),
    ("workflow_completed", "Completed a workflow"),
    ("friction", "Friction (hesitation, back and forth or frustration)"),
    ("hesitation", "Hesitation"),
    ("back_and_forth", "Back and forth"),
    ("frustration", "Frustration"),
    ("error_encountered", "Hit an error"),
    ("has_issue", "Had a detected issue"),
    ("slow_web_performance", "Slow page"),
    ("page_bounce", "Bounced"),
    ("support_seeking", "Looked for help"),
]
# Without melonade journeys the audit reads tracker data. These signals exist on every
# session row, so they are exact rates over all matched sessions, not estimates.
TRACKER_ERRORS = {"js_exception", "bad_request", "crash", "app_crash"}
TRACKER_FRUSTRATION = {"click_rage", "dead_click", "mouse_thrashing", "ml_click_rage", "ml_dead_click", "ml_mouse_thrashing"}
TRACKER_SLOW = {"slow_page_load", "slow_resource", "ml_slow_resources"}
TRACKER_SIGNALS = [
    ("page_bounce", "Viewed one page only"),
    ("error_encountered", "Hit an error (JavaScript error or failed request)"),
    ("frustration", "Rage or dead clicks"),
    ("slow_web_performance", "Slow page or resource"),
    ("has_issue", "Had a tracker-detected issue"),
]
JOURNEY_WEEKLY = [("drop_off", "Dropped off"), ("workflow_completed", "Completed"), ("error_encountered", "Hit an error")]
TRACKER_WEEKLY = [("error_encountered", "Hit an error"), ("frustration", "Rage or dead clicks"), ("page_bounce", "One page only")]
MIN_JOURNEYS = 40          # below this many analysed sessions in scope, read tracker data instead
EVENTS_READ_CAP = 400      # sessions whose event timelines are read in tracker mode
# Sessions the AI reviews in depth, by the audit's sample size (the cost dial): bigger audits
# look deeper. The modal offers 500, 1000, 2000, 5000 and 10000.
REVIEW_DEPTH = ((500, 60), (1000, 90), (2000, 120))
REVIEW_DEPTH_MAX = 150


def review_depth(sample_size):
    for upto, n in REVIEW_DEPTH:
        if sample_size <= upto:
            return n
    return REVIEW_DEPTH_MAX
TIMELINE_KEEP = 160        # timeline entries kept per reviewed session
ISSUES_KEEP = 40           # tracker issues passed on, most frequent first
WEIGHT_CAP = 5.0
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


# ---------------------------------------------------------------- resolve

def resolve_audit(args):
    """Build the audit definition from one of: a stored audit, a saved segment,
    a local JSON file, or 'all traffic'."""
    if args.audit_id:
        if not UUID.match(args.audit_id):
            raise SystemExit("--audit-id must be a UUID")
        rows = db.pg("""SELECT a.audit_id, a.project_id, a.name, a.segment_id, a.segment_name, a.filter_group,
                               a.period_days, a.sample_size, a.requested_sample_size, a.created_at, u.name AS user_name,
                               u.settings->'weekend' AS weekend
                        FROM public.audits a LEFT JOIN public.users u ON u.user_id = a.user_id
                        WHERE a.audit_id = :'id'::uuid AND a.deleted_at IS NULL""", {"id": args.audit_id})
        if not rows:
            raise SystemExit(f"audit {args.audit_id} not found")
        r = rows[0]
        audit = {"id": r["audit_id"], "projectId": r["project_id"], "name": r["name"],
                 "segmentId": r["segment_id"] or "", "segmentName": r["segment_name"] or "",
                 "filter": r["filter_group"] or {"filters": []}, "periodDays": r["period_days"],
                 "sampleSize": r["requested_sample_size"] or r["sample_size"],
                 "createdBy": r["user_name"] or "", "createdAt": r["created_at"], "weekend": r["weekend"],
                 "source": "public.audits (created in the product)", "type": None, "inputs": {},
                 "segments": [], "periodStart": None, "periodEnd": None, "periodCustom": False}
        # The period and segments were added later: a database without those columns, or an audit
        # made before them, keeps periodDays whole days and the saved segments the project shares.
        newer = {c["column_name"] for c in db.pg("""SELECT column_name FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'audits'
                      AND column_name IN ('segments', 'period_start', 'period_end', 'period_custom')""")}
        if newer == {"segments", "period_start", "period_end", "period_custom"}:
            n = db.pg("""SELECT segments, extract(epoch FROM period_start)::bigint AS ps,
                                extract(epoch FROM period_end)::bigint AS pe, period_custom
                         FROM public.audits WHERE audit_id = :'id'::uuid""", {"id": args.audit_id})[0]
            audit["segments"] = n["segments"] if isinstance(n["segments"], list) else json.loads(n["segments"] or "[]")
            audit["periodStart"], audit["periodEnd"] = n["ps"], n["pe"]
            audit["periodCustom"] = bool(n["period_custom"])
        # The report type and its settings live on the record (added with report types). A
        # database without those columns, or an audit made before them, gets the type inferred.
        cols = {c["column_name"] for c in db.pg("""SELECT column_name FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'audits'
                      AND column_name IN ('report_type', 'type_inputs')""")}
        if cols == {"report_type", "type_inputs"}:
            t = db.pg("SELECT report_type, type_inputs FROM public.audits WHERE audit_id = :'id'::uuid",
                      {"id": args.audit_id})[0]
            audit["type"], audit["inputs"] = t["report_type"] or None, t["type_inputs"] or {}
            audit["recordHasType"] = True
    elif args.segment:
        if not UUID.match(args.segment) or not args.project:
            raise SystemExit("--segment needs a segment UUID and --project")
        rows = db.pg("""SELECT search_id, name, is_capture, search_data FROM public.saved_searches
                        WHERE search_id = :'id'::uuid AND project_id = :'pid'::int AND deleted_at IS NULL""",
                     {"id": args.segment, "pid": args.project})
        if not rows:
            raise SystemExit(f"segment {args.segment} not found in project {args.project}")
        r = rows[0]
        data = r["search_data"] or {}
        audit = {"id": "segment-" + r["search_id"][:8], "projectId": args.project, "name": "",
                 "segmentId": r["search_id"], "segmentName": r["name"] or "Unnamed segment",
                 "filter": {"filters": data.get("filters") or [], "eventsOrder": data.get("eventsOrder") or "then"},
                 "periodDays": 30, "sampleSize": 1000, "source": "public.saved_searches (saved segment)"}
    elif args.file:
        with open(args.file) as f:
            d = json.load(f)
        audit = {"id": d.get("id") or "local-" + format(zlib.crc32(json.dumps(d, sort_keys=True).encode()), "08x"),
                 "projectId": d["projectId"], "name": d.get("name", ""), "segmentId": d.get("segmentId", ""),
                 "segmentName": d.get("segmentName", ""), "filter": d.get("filter") or {"filters": []},
                 "periodDays": d.get("periodDays", 30), "sampleSize": d.get("sampleSize", 1000),
                 "source": "local definition file (not stored in the product)", "type": d.get("type"),
                 "inputs": {k: d[k] for k in TYPE_INPUTS if d.get(k)}}
    elif args.all_traffic and args.project:
        audit = {"id": f"all-{args.project}", "projectId": args.project, "name": "", "segmentId": "",
                 "segmentName": "", "filter": {"filters": []}, "periodDays": 30, "sampleSize": 1000,
                 "source": "all traffic (no segment)"}
    else:
        raise SystemExit("give one of --audit-id, --segment (+ --project), --file, or --all-traffic --project")
    if args.period:
        audit["periodDays"] = args.period
    if args.sample:
        audit["sampleSize"] = args.sample
    if args.name:
        audit["name"] = args.name
    # How many sessions the AI reviews in depth: --review, else by the audit's sample size.
    if getattr(args, "review", None) is None:
        args.review = review_depth(audit["sampleSize"])
    audit["reviewDepth"] = args.review
    # Which report: --type overrides; else the type stored on the record (or in the definition
    # file); else the type the scope implies, by the same rules the API applies at create time.
    # "--type none" keeps the untyped report of earlier versions.
    audit.setdefault("type", None)
    audit.setdefault("inputs", {})
    from_record = "chosen on the audit record" if args.audit_id else "set in the definition file"
    wanted = getattr(args, "type", None)
    if wanted == "none":
        audit["type"], audit["typeSource"] = None, "untyped (--type none)"
    else:
        if wanted:
            audit["type"], audit["typeSource"] = wanted, "set with --type"
        elif audit["type"]:
            audit["typeSource"] = from_record
        else:
            audit["typeSource"] = "inferred from the audit's scope"
        audit["type"], audit["inputs"] = report_types.resolve(audit["type"], audit["inputs"], audit["segmentId"],
                                                              audit["filter"])
    if getattr(args, "inputs", None):
        extra = json.loads(args.inputs)
        audit["inputs"].update({k: v for k, v in extra.items() if k in TYPE_INPUTS})
    if audit["type"]:
        report_types.get(audit["type"])
        report_types.check_inputs(audit["type"], audit["inputs"])
        print(f"[collect] report type: {audit['type']} ({audit['typeSource']})")
    audit["projectId"] = int(audit["projectId"])
    if not audit["name"]:
        audit["name"] = audit["segmentName"] or "Full traffic"
    return audit


# ---------------------------------------------------------------- queries

def optional(fn, *a, default=None, what="melonade data"):
    """Melonade tables are extra evidence: a deployment without them still gets an audit."""
    try:
        return fn(*a)
    except db.DBError as e:
        print(f"[collect] {what} unavailable ({str(e)[:120]}); continuing with tracker data only")
        return default


def load_centroids(pid):
    rows = db.pg("SELECT model_version, n_clusters, centroids FROM melonade.knn_models WHERE project_id = :'pid'::int",
                 {"pid": pid})
    if not rows or not rows[0]["centroids"]:
        return None
    return rows[0]


def population(pid, start, end, session_conds, having, names, fparams, model, excluded=None):
    """One row per session (the sessions table holds duplicate rows, so every
    read groups by session_id)."""
    if model:
        dim = len(model["centroids"][0])
        cent = json.dumps(model["centroids"])
        cluster = (f"if(length(jv) = {dim}, indexOf(arrayMap(c -> L2Distance(arrayResize(jv, {dim}), c), {cent}) AS d, "
                   f"arrayMin(d)) - 1, -1)")
    else:
        cluster = "-1"
    where = ["project_id = {pid:UInt16}", "datetime >= toDateTime({start:UInt32})", "datetime < toDateTime({end:UInt32})"]
    where += session_conds
    if excluded:
        where.append(f"""session_id NOT IN (
            SELECT session_id FROM product_analytics.events
            WHERE project_id = {{pid:UInt16}} AND created_at >= toDateTime({{start:UInt32}})
              AND created_at < toDateTime({{end:UInt32}}) + INTERVAL 1 DAY AND {excluded})""")
    params = {"pid": pid, "start": start, "end": end, **fparams}
    events = ""
    if having:
        placeholders = ", ".join("{n%d:String}" % i for i in range(len(names)))
        for i, n in enumerate(names):
            params[f"n{i}"] = n
        events = f"""HAVING session_id IN (
            SELECT session_id FROM product_analytics.events
            WHERE project_id = {{pid:UInt16}} AND created_at >= toDateTime({{start:UInt32}})
              AND created_at < toDateTime({{end:UInt32}}) + INTERVAL 1 DAY AND `$event_name` IN ({placeholders})
            GROUP BY session_id HAVING {having})"""
    sql = f"""
    SELECT toString(session_id) AS id, ts, duration, pages, events, errors, device, country, browser, uid,
           issue_types, {cluster} AS cluster
    FROM (
        SELECT session_id, toUnixTimestamp(min(datetime)) AS ts, max(duration) AS duration,
               max(pages_count) AS pages, max(events_count) AS events, max(errors_count) AS errors,
               any(toString(user_device_type)) AS device, any(toString(user_country)) AS country,
               any(toString(user_browser)) AS browser,
               if(empty(ifNull(any(user_id), '')), '', toString(cityHash64(ifNull(any(user_id), '')))) AS uid,
               argMax(issue_types, _timestamp) AS issue_types, argMax(journey_vector, _timestamp) AS jv
        FROM experimental.sessions
        WHERE {' AND '.join(where)}
        GROUP BY session_id
        {events}
    )"""
    return db.ch(sql, params, timeout=180)


def analysed(pid, start, end):
    return db.ch("""
    SELECT toString(session_id) AS id, toUnixTimestamp(st) AS ts, duration, labels, summary, journey, issues FROM (
        SELECT session_id, argMax(start_time, _timestamp) AS st, argMax(duration, _timestamp) AS duration,
               argMax(labels, _timestamp) AS labels, argMax(journey_summary, _timestamp) AS summary,
               argMax(journey, _timestamp) AS journey,
               argMax(arrayMap(x -> [x.1, x.2, x.3], issues), _timestamp) AS issues
        FROM finetuning.user_journey_data
        WHERE project_id = {pid:UInt16} AND start_time >= toDateTime({start:UInt32}) AND start_time < toDateTime({end:UInt32})
        GROUP BY session_id)""", {"pid": pid, "start": start, "end": end})


def steps(pid, start, end):
    rows = db.ch("""
    SELECT toString(session_id) AS id, toUnixTimestamp(start_time) AS t, name
    FROM finetuning.user_journey_steps
    WHERE project_id = {pid:UInt16} AND start_time >= toDateTime({start:UInt32}) AND start_time < toDateTime({end:UInt32})
    ORDER BY session_id, start_time""", {"pid": pid, "start": start, "end": end})
    out, seen = defaultdict(list), set()
    for r in rows:
        key = (r["id"], r["t"], r["name"])
        if key not in seen:
            seen.add(key)
            out[r["id"]].append([int(r["t"]), r["name"].strip()])
    return out


def issue_catalogue(pid):
    cat = {r["issue_name"]: r for r in db.ch("""
        SELECT toString(issue_id) AS id, issue_name, description, labels, toUnixTimestamp(created_at) AS created,
               toUnixTimestamp(last_seen) AS last_seen, length(critical_ids) > 0 AS critical
        FROM finetuning.issues FINAL WHERE project_id = {pid:UInt16} AND is_deleted = 0""", {"pid": pid})}
    impact = {r["id"]: r for r in db.ch("""
        SELECT toString(issue_id) AS id, impact_pct, reach_pct FROM finetuning.issue_impact FINAL
        WHERE project_id = {pid:UInt16}""", {"pid": pid})}
    for r in cat.values():
        r["impact"] = impact.get(r["id"])
    return cat


def data_floor(pid):
    r = db.ch("SELECT toUnixTimestamp(min(datetime)) AS t FROM experimental.sessions WHERE project_id = {pid:UInt16}",
              {"pid": pid})
    return int(r[0]["t"]) if r and r[0]["t"] else 0


# ---------------------------------------------------------------- maths

def pct(n, d):
    return round(100.0 * n / d, 1) if d else 0.0


def pop_stats(rows):
    n = len(rows)
    if not n:
        return {"sessions": 0}
    dur = sorted(int(r["duration"]) / 1000 for r in rows)
    pages = sorted(int(r["pages"]) for r in rows)
    issue_counts = Counter(t for r in rows for t in set(r["issue_types"]))
    users = {r["uid"] for r in rows if r["uid"]}
    daily = Counter(time.strftime("%Y-%m-%d", time.gmtime(int(r["ts"]))) for r in rows)
    return {
        "sessions": n,
        "identifiedUsers": len(users),
        "identifiedSessionsPct": pct(sum(1 for r in rows if r["uid"]), n),
        "medianDurationSec": round(statistics.median(dur)),
        "p75DurationSec": round(dur[int(0.75 * (n - 1))]),
        "medianPages": statistics.median(pages),
        "issueTypes": {k: {"sessions": v, "pct": pct(v, n)} for k, v in issue_counts.most_common(12)},
        "device": {k: {"sessions": v, "pct": pct(v, n)} for k, v in Counter(r["device"] for r in rows).most_common()},
        "country": [{"country": k, "sessions": v, "pct": pct(v, n)} for k, v in Counter(r["country"] for r in rows).most_common(8)],
        "browser": [{"browser": k, "sessions": v, "pct": pct(v, n)} for k, v in Counter(r["browser"] for r in rows).most_common(5)],
        "daily": [{"date": d, "sessions": daily[d]} for d in sorted(daily)],
    }


def cluster_weights(pop_rows, ana_ids):
    """Post-stratification on the batch sampler's clusters: the sampler picks
    rare clusters on purpose, so each analysed session is weighted by
    (cluster's share of all matched sessions) / (its share of analysed ones).
    This is the correction finetuning.issue_impact already applies."""
    pop, ana = Counter(), Counter()
    for r in pop_rows:
        k = int(r["cluster"])
        if k >= 0:
            pop[k] += 1
            if r["id"] in ana_ids:
                ana[k] += 1
    tot_pop, tot_ana = sum(pop.values()), sum(ana.values())
    w, uncovered = {}, 0
    for k in pop:
        if ana[k] and tot_ana:
            w[k] = min(WEIGHT_CAP, (pop[k] / tot_pop) / (ana[k] / tot_ana))
        else:
            uncovered += pop[k]
    clusters = [{"cluster": k, "matched": pop[k], "analysed": ana[k], "weight": round(w.get(k, 0), 2)} for k in sorted(pop)]
    return w, clusters, pct(uncovered, tot_pop)


def has(s, key):
    if key == "friction":
        return any(l in s["labels"] for l in FRICTION)
    if key == "has_issue":
        return bool(s["issues"])
    return key in s["labels"]


def wrate(sessions, pred):
    """n, naive %, weighted % and the 95% margin from the effective sample size."""
    if not sessions:
        return {"n": 0, "naivePct": 0.0, "pct": 0.0, "margin": 0.0}
    hit = [s for s in sessions if pred(s)]
    sw = sum(s["w"] for s in sessions)
    p = sum(s["w"] for s in hit) / sw if sw else 0.0
    neff = sw * sw / sum(s["w"] ** 2 for s in sessions)
    return {"n": len(hit), "naivePct": pct(len(hit), len(sessions)), "pct": round(100 * p, 1),
            "margin": round(100 * 1.96 * math.sqrt(max(p * (1 - p), 1e-9) / neff), 1)}


def n_eff(sessions):
    sw = sum(s["w"] for s in sessions)
    return round(sw * sw / sum(s["w"] ** 2 for s in sessions)) if sessions else 0


def bucket(s):
    if s["issues"] or "error_encountered" in s["labels"]:
        return "issue"
    if any(l in s["labels"] for l in FRICTION):
        return "friction"
    if "drop_off" in s["labels"]:
        return "drop"
    if "workflow_completed" in s["labels"]:
        return "completed"
    return "other"


def pick_review_sample(sessions, n, seed):
    """Stratified by outcome so the reviewers see problems and successes, with
    a weight per reviewed session so theme sizes can be scaled back up."""
    rng = random.Random(zlib.crc32(seed.encode()))
    groups = defaultdict(list)
    # sorted, so the sample does not depend on the order the database returned rows (reruns then reuse cached answers)
    for s in sorted(sessions, key=lambda s: s["id"]):  # a session needs a journey narrative or a usable event timeline
        if s.get("journey") or len(s.get("timeline") or []) >= 3:
            groups[s["bucket"] if s.get("bucket") else bucket(s)].append(s)
    total = sum(len(g) for g in groups.values())
    n = min(n, total)
    if not n:
        return []
    floor = max(1, n // 8)
    quota = {b: min(len(g), floor) for b, g in groups.items()}
    left = n - sum(quota.values())
    while left > 0:
        room = {b: len(g) - quota[b] for b, g in groups.items() if len(g) > quota[b]}
        if not room:
            break
        b = max(room, key=lambda k: (len(groups[k]) / total) - (quota[k] / n))
        quota[b] += 1
        left -= 1
    chosen = []
    for b, g in sorted(groups.items()):
        g = sorted(g, key=lambda s: s["id"])
        rng.shuffle(g)
        take = g[:quota[b]]
        wb, wt = sum(s["w"] for s in g), sum(s["w"] for s in take)
        for s in take:
            s["reviewWeight"] = round(s["w"] * wb / wt, 4) if wt else 0.0
            s["bucket"] = b
        chosen += take
    return chosen


# ---------------------------------------------------------------- tracker data

def tracker_has(row, key):
    types = set(row.get("issue_types") or [])
    if key == "page_bounce":
        return int(row.get("pages") or 0) <= 1
    if key == "error_encountered":
        return bool(types & TRACKER_ERRORS)
    if key == "frustration":
        return bool(types & TRACKER_FRUSTRATION)
    if key == "slow_web_performance":
        return bool(types & TRACKER_SLOW)
    if key == "has_issue":
        return bool(types - {"custom"})
    return False


def tracker_bucket(row):
    if tracker_has(row, "error_encountered"):
        return "issue"
    if tracker_has(row, "frustration"):
        return "friction"
    if tracker_has(row, "page_bounce"):
        return "bounce"
    return "other"


ID_SEGMENT = re.compile(r"^(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,})$")


def norm_path(path):
    """Replace ids in a URL path so /1234/session/9918 and /1234/session/7781 are one page."""
    path = (path or "/").split("?")[0].split("#")[0]
    parts = [":id" if ID_SEGMENT.match(p) else p for p in path.split("/")]
    out = "/".join(parts) or "/"
    return out if len(out) <= 90 else out[:87] + "..."


def clip(text, n=60):
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1] + "…"


def mmss(sec):
    sec = max(0, int(sec))
    return f"{sec // 60:02d}:{sec % 60:02d}"


AUTO_EVENTS = ("LOCATION", "CLICK", "INPUT", "REQUEST", "ISSUE", "ERROR")
NOT_CUSTOM = AUTO_EVENTS + ("PERFORMANCE", "TAG_TRIGGER", "INCIDENT")
SELECTOR = re.compile(r"^[.#\[]|css-[a-z0-9]|>|:nth|^[a-z]+(\.[\w-]+)+$")  # a CSS selector, not visible text
NOISE_ERRORS = ("ResizeObserver loop",)  # browser noise with no user impact


def timelines(pid, start, end, session_rows, per_session=300):
    """Each session's tracked events in order, as compact entries {t, k, v, x}:
    t seconds from session start, k kind (page, click, input, request, error, issue, event),
    v what (path, label, message), x detail (page title, status, element)."""
    if not session_rows:
        return {}
    t0 = {r["id"]: int(r["ts"]) for r in session_rows}
    params = {"pid": pid, "start": start, "end": end, "ids": json.dumps([int(r["id"]) for r in session_rows])}
    auto = ", ".join(f"'{e}'" for e in AUTO_EVENTS)
    rows = db.ch(f"""
    SELECT toString(session_id) AS id, `$event_name` AS e, toUnixTimestamp(created_at) AS ts,
           toString(`$properties`.url_path) AS path, toString(`$properties`.page_title) AS title,
           toString(`$properties`.label) AS label, toString(`$properties`.method) AS method,
           toString(`$properties`.status) AS status, toString(issue_type) AS it,
           toString(`$properties`.context_string) AS ctx, toString(`$properties`.message) AS msg,
           toString(`$properties`.name) AS ename
    FROM product_analytics.events
    WHERE project_id = {{pid:UInt16}} AND `$event_name` IN ({auto}) AND session_id IN {{ids:Array(UInt64)}}
      AND created_at >= toDateTime({{start:UInt32}}) AND created_at < toDateTime({{end:UInt32}}) + INTERVAL 1 DAY
      AND (`$event_name` != 'REQUEST' OR toUInt16OrZero(toString(`$properties`.status)) >= 400)
      AND NOT (`$event_name` = 'ISSUE' AND toString(issue_type) IN ('custom', ''))
      AND NOT (`$event_name` = 'ERROR' AND startsWith(toString(`$properties`.message), 'ResizeObserver loop'))
    ORDER BY session_id, created_at
    LIMIT {int(per_session)} BY session_id""", params, timeout=240)
    skip = ", ".join(f"'{e}'" for e in NOT_CUSTOM)
    rows += optional(db.ch, f"""
    SELECT toString(session_id) AS id, `$event_name` AS e, toUnixTimestamp(created_at) AS ts
    FROM product_analytics.events
    WHERE project_id = {{pid:UInt16}} AND `$event_name` NOT IN ({skip}) AND session_id IN {{ids:Array(UInt64)}}
      AND created_at >= toDateTime({{start:UInt32}}) AND created_at < toDateTime({{end:UInt32}}) + INTERVAL 1 DAY
    ORDER BY session_id, created_at LIMIT 100 BY session_id""", params, 240, default=[], what="Custom events")
    rows.sort(key=lambda r: (r["id"], int(r["ts"])))
    out = defaultdict(list)
    for r in rows:
        e, sid = r["e"], r["id"]
        t = max(0, int(r["ts"]) - t0.get(sid, int(r["ts"])))
        g = r.get
        if e == "LOCATION":
            ent = {"k": "page", "v": norm_path(g("path")), "x": clip(g("title"), 50)}
        elif e in ("CLICK", "INPUT"):
            label = "" if SELECTOR.search(g("label") or "") else clip(g("label"), 50)
            ent = {"k": "click" if e == "CLICK" else "input", "v": label, "x": ""}
        elif e == "REQUEST":
            ent = {"k": "request", "v": f"{g('method') or 'GET'} {norm_path(g('path'))}", "x": g("status") or ""}
        elif e == "ERROR":
            msg = (g("msg") or "").strip()
            if any(msg.startswith(n) for n in NOISE_ERRORS):
                continue
            ent = {"k": "error", "v": clip(msg if msg not in ("", "{}", "[object Object]") else
                                         f"{g('ename') or 'Error'} without a readable message", 160), "x": ""}
        elif e == "ISSUE":
            ctx = g("ctx") or ""
            if ctx.startswith("http"):
                ctx = norm_path(urlparse(ctx).path)
            elif SELECTOR.search(ctx):
                ctx = ""  # a CSS selector says nothing to a reader
            ent = {"k": "issue", "v": g("it") or "", "x": clip(ctx, 50)}
        else:
            ent = {"k": "event", "v": clip(e, 60), "x": ""}
        ent["t"] = t
        seq = out[sid]
        last = seq[-1] if seq else None
        if last and last["k"] == ent["k"] and last["v"] == ent["v"] and last["x"] == ent["x"]:
            last["n"] = last.get("n", 1) + 1  # collapse repeats
        else:
            seq.append(ent)
    for sid, seq in out.items():  # the tracker also files a failed request or JS error as an issue: keep one line
        detailed = {k: [e["t"] for e in seq if e["k"] == k] for k in ("request", "error")}
        out[sid] = [e for e in seq if not (e["k"] == "issue" and (
            (e["v"] == "bad_request" and any(abs(t - e["t"]) <= 2 for t in detailed["request"])) or
            (e["v"] == "js_exception" and any(abs(t - e["t"]) <= 2 for t in detailed["error"]))))]
    return out


ISSUE_NAMES = {"click_rage": "Rage clicks", "dead_click": "Dead clicks", "mouse_thrashing": "Mouse thrashing",
               "excessive_scrolling": "Excessive scrolling", "missing_resource": "Missing resource",
               "slow_page_load": "Slow page load", "slow_resource": "Slow resource", "crash": "Crash", "app_crash": "App crash",
               "memory": "High memory use", "cpu": "High CPU use", "bad_request": "Failed request",
               "js_exception": "JavaScript error"}


def tracker_issues(entries):
    """Issues in one session's timeline, named so the same problem gets the same name in
    every session: failed requests by method, path and status; JavaScript errors by message;
    other tracker issues by type and the element they happened on."""
    has_req = any(e["k"] == "request" for e in entries)
    has_err = any(e["k"] == "error" for e in entries)
    out, seen = [], set()
    for e in entries:
        if e["k"] == "request":
            name = f"Failed request: {e['v']} ({e['x']})"
            desc = f"{e['v']} returned {e['x']}"
        elif e["k"] == "error":
            name = "JavaScript error: " + clip(e["v"], 70)
            desc = clip(e["v"], 200)
        elif e["k"] == "issue":
            t = e["v"]
            if (t == "bad_request" and has_req) or (t == "js_exception" and has_err) or t in ("custom", ""):
                continue
            label = ISSUE_NAMES.get(t, t.replace("_", " ").capitalize())
            target = clip(e.get("x"), 40)
            if t in ("click_rage", "dead_click", "ml_click_rage", "ml_dead_click"):
                name = f"{label} on '{target}'" if target else label
            else:
                name = f"{label}: {target}" if target else label
            desc = name
        else:
            continue
        if name not in seen:
            seen.add(name)
            out.append({"name": name, "at": mmss(e["t"]), "description": desc})
    return out


def timeline_steps(ts, entries, cap=200):
    """Pages and clicks as step names, the same shape melonade's steps have."""
    out = []
    for e in entries:
        if e["k"] == "page":
            name = "Open " + e["v"]
        elif e["k"] == "click" and e["v"]:
            name = f"Click '{clip(e['v'], 40)}'"
        elif e["k"] == "input" and e["v"]:
            name = f"Type in '{clip(e['v'], 40)}'"
        else:
            continue
        if not out or out[-1][1] != name:
            out.append([ts + int(e["t"]), name])
        if len(out) >= cap:
            break
    return out


# ---------------------------------------------------------------- collect

def sample_scope(audit, pid, start, end):
    """The audit's scope as population() conditions: its filter's, or in segments mode the sessions
    in any of its segments (the same scope the data sections read)."""
    segs = audit.get("segments") or []
    if segs and not (audit.get("filter") or {}).get("filters"):
        from .sections.scope import UnionScope  # here: the sections package imports this module
        u = UnionScope(pid, segs)
        if not u.filtered:
            return [], None, [], {}, u.described, None
        return [f"session_id IN ({u.ids((start, end))})"], None, [], dict(u.params), u.described, None
    return compile_filter_group(audit["filter"])


def collect(args, audit=None):
    """The evidence bundle the AI stages read. `audit`: one already resolved by resolve_audit
    (section reports pass theirs, without its type, so no type modules run)."""
    audit = audit or resolve_audit(args)
    if getattr(args, "review", None) is None:
        args.review = audit.get("reviewDepth") or review_depth(audit["sampleSize"])
    pid = audit["projectId"]
    end = int(args.end_ts or audit.get("periodEnd") or time.time())
    # a stored period is the window the data sections read, so the session sample reads the same one
    requested_start = int(audit["periodStart"]) if audit.get("periodStart") else end - audit["periodDays"] * 86400
    floor = data_floor(pid)
    start = max(requested_start, floor)
    period = {"start": start, "end": end, "requestedDays": audit["periodDays"],
              "effectiveDays": round((end - start) / 86400, 1), "clamped": start > requested_start,
              "note": ("Journey and session data are kept for about one month, so the audit covers "
                       f"{round((end - start) / 86400)} days instead of {audit['periodDays']}.") if start > requested_start else ""}
    before = None
    if audit.get("type") == "release":  # this audit reads the period after the split; the same length before it is the baseline
        split_at = audit["inputs"]["compare"]["splitAt"]
        split = calendar.timegm(time.strptime(split_at, "%Y-%m-%d"))
        if not start < split < end:
            raise SystemExit(f"compare.splitAt {split_at} must fall inside the audit period")
        before = (max(floor, split - (end - split)), split)
        start = split
        period.update(start=start, effectiveDays=round((end - start) / 86400, 1), clamped=False,
                      note=f"Sessions from {split_at} on, compared with {round((before[1] - before[0]) / 86400)} days before it.",
                      compareStart=before[0], compareEnd=before[1], splitAt=split_at)

    session_conds, having, names, fparams, described, excluded = sample_scope(audit, pid, start, end)
    filtered = bool(session_conds or having or excluded)
    model = load_centroids(pid)

    print(f"[collect] {audit['name']} · project {pid} · {period['effectiveDays']} days · filter: {described or 'none'}")
    base_rows = population(pid, start, end, [], None, [], {}, model)
    pop_rows = population(pid, start, end, session_conds, having, names, fparams, model, excluded) if filtered else base_rows
    if not pop_rows:
        raise SystemExit("The audit matches no sessions in this period. Nothing to report.")
    matched_ids = {r["id"] for r in pop_rows}
    by_id = {r["id"]: r for r in pop_rows}

    no_melonade = bool(getattr(args, "no_melonade", False))
    ana_all = [] if no_melonade else optional(analysed, pid, start, end, default=[], what="Melonade journeys")
    for s in ana_all:
        s["issues"] = [{"name": i[0], "at": i[1], "description": i[2]} for i in s["issues"]]
        s["ts"], s["duration"] = int(s["ts"]), int(s["duration"])
    analysed_in_scope = [s for s in ana_all if s["id"] in matched_ids]
    want = getattr(args, "source", None) or "auto"
    if want == "journeys" and not analysed_in_scope:
        raise SystemExit(f"{len(pop_rows)} sessions match, but melonade has analysed none of them. "
                         "Run with --source auto or events to audit them from tracker data.")
    mode = want if want != "auto" else ("journeys" if len(analysed_in_scope) >= MIN_JOURNEYS else "events")
    source = {
        "mode": mode, "requested": want, "melonadeIgnored": no_melonade, "journeySessionsInScope": len(analysed_in_scope),
        "journeyCoveragePct": pct(len(analysed_in_scope), len(pop_rows)), "minJourneys": MIN_JOURNEYS,
        "reason": ("Melonade data was switched off for this run, so the audit reads tracker data only." if no_melonade else
                   "Melonade has analysed enough of these sessions, so the audit reads its journeys."
                   if mode == "journeys" and want == "auto" else
                   f"Melonade has analysed {len(analysed_in_scope)} of these sessions, fewer than {MIN_JOURNEYS}, so the "
                   "audit reads tracker data and uses journeys only where they exist." if want == "auto" else
                   f"Source {mode} was chosen for this run."),
    }
    mid = (start + end) // 2
    ctx = {"audit": audit, "args": args, "pid": pid, "start": start, "end": end, "mid": mid, "filtered": filtered,
           "pop_rows": pop_rows, "base_rows": base_rows, "by_id": by_id, "ana_all": ana_all,
           "analysed_in_scope": analysed_in_scope, "model": model}
    part = journeys_evidence(ctx) if mode == "journeys" else events_evidence(ctx)
    scope, review = part["scope"], part["review"]
    review_ids = {s["id"] for s in review}

    pop_h1 = [r for r in pop_rows if int(r["ts"]) < mid]
    pop_h2 = [r for r in pop_rows if int(r["ts"]) >= mid]
    analysed_ids = {s["id"] for s in ana_all}
    evidence = {
        "audit": audit, "period": period, "filterDescription": described, "filtered": filtered,
        "appUrl": args.app_url.rstrip("/"), "source": source,
        "population": pop_stats(pop_rows),
        "populationHalves": {"first": pop_stats(pop_h1), "second": pop_stats(pop_h2)},
        "project": pop_stats(base_rows) if filtered else None,
        "coverage": {
            "matched": len(pop_rows), "projectSessions": len(base_rows),
            "trafficPct": pct(len(pop_rows), len(base_rows)),
            "analysedInScope": len(analysed_in_scope),
            "analysedPct": pct(len(analysed_in_scope), len(pop_rows)),
            "read": len(scope), "reviewed": len(review),
            "readWithJourney": sum(1 for s in scope if s["id"] in analysed_ids),
            "reviewedWithJourney": sum(1 for s in review if s["id"] in analysed_ids),
            **part["coverage"],
        },
        "dropBaselinePct": part["dropBaselinePct"],
        "signals": part["signals"], "weekly": part["weekly"], "weeklySeries": part["weeklySeries"],
        "issues": part["issues"],
        "steps": part["steps"],
        "sessions": [{"id": s["id"], "ts": s["ts"], "durationSec": s["duration"], "labels": s["labels"],
                      "summary": s["summary"], "journey": s["journey"], "issues": s["issues"],
                      "device": s.get("device"), "country": s.get("country"), "w": s["w"],
                      "bucket": s.get("bucket") or bucket(s), "reviewWeight": s.get("reviewWeight"),
                      "review": s["id"] in review_ids, "hasJourney": s["id"] in analysed_ids,
                      **({"pages": s.get("pages"), "trackerIssues": s.get("trackerIssues", [])} if mode == "events" else {}),
                      **({"timeline": s["timeline"][:TIMELINE_KEEP]} if mode == "events" and s["id"] in review_ids else {})}
                     for s in scope],
    }
    if audit.get("type"):
        from . import modules  # imported here: modules reuses helpers from this file
        t = report_types.get(audit["type"])
        inputs = audit["inputs"]
        print(f"[collect] report type: {t['title']}; modules: {', '.join(t['modules'])}")
        ctx = modules.Ctx(pid, start, end, pop_rows, inputs)
        mods = modules.run(t["modules"], ctx)
        side = [m for m in t["modules"] if m in ("traffic", "speed", "reliability", "interaction", "adoption")]
        cmp = None
        if t.get("compare") == "rest":
            rest = [r for r in base_rows if r["id"] not in matched_ids]
            if rest:
                print(f"[collect] comparison: the other {len(rest)} sessions of the project")
                other = modules.run(side, modules.Ctx(pid, start, end, rest, {k: v for k, v in inputs.items() if k != "pages"},
                                                      shared={"autoFeatures": ctx.shared.get("autoFeatures")}))
                cmp = modules.compare("rest", "Rest of the project", "This segment", rest, pop_rows, other, mods)
        elif t.get("compare") == "period":
            b_rows = population(pid, before[0], before[1], session_conds, having, names, fparams, None, excluded)
            print(f"[collect] comparison: {len(b_rows)} sessions before {period['splitAt']}")
            other = modules.run(side, modules.Ctx(pid, before[0], before[1], b_rows, inputs,
                                                  shared={"autoFeatures": ctx.shared.get("autoFeatures")}))
            day = lambda ts: time.strftime("%-d %b", time.gmtime(ts))
            cmp = modules.compare("period", f"Before ({day(before[0])} to {day(before[1] - 1)})",
                                  f"After ({day(start)} to {day(end)})", b_rows, pop_rows, other, mods)
        evidence.update(reportType=audit["type"], typeInputs=inputs, modules=mods, compare=cmp)
    c = evidence["coverage"]
    print(f"[collect] source: {mode} ({source['journeySessionsInScope']} journeys in scope). matched {c['matched']} sessions "
          f"({c['trafficPct']}% of project traffic), {c['read']} read, {c['reviewed']} for AI review, "
          f"effective sample {c['effectiveSample']}")
    return evidence


def journeys_evidence(x):
    """Read the sessions melonade analysed, weighted for how its sampler picked them."""
    audit, args, pid, start, mid, filtered = x["audit"], x["args"], x["pid"], x["start"], x["mid"], x["filtered"]
    pop_rows, base_rows, by_id, ana_all, model = x["pop_rows"], x["base_rows"], x["by_id"], x["ana_all"], x["model"]
    scope = list(x["analysed_in_scope"])
    ana_ids_all = {s["id"] for s in ana_all}

    # weights: scope against matched population, project against whole population
    w, clusters, uncovered = cluster_weights(pop_rows, {s["id"] for s in scope})
    wb, _, _ = cluster_weights(base_rows, ana_ids_all)
    base_by_id = {r["id"]: r for r in base_rows}
    for s in scope:
        r = by_id[s["id"]]
        s["w"] = w.get(int(r["cluster"]), 1.0)
        s["device"], s["country"] = r["device"], r["country"]
    mean_w = sum(s["w"] for s in scope) / len(scope)
    for s in scope:
        s["w"] = round(s["w"] / mean_w, 4)
    base_scope = []
    for s in ana_all:
        r = base_by_id.get(s["id"])
        if r:
            base_scope.append({**s, "w": wb.get(int(r["cluster"]), 1.0)})

    sample_cap = min(audit["sampleSize"], len(scope))
    if sample_cap < len(scope):  # honour the audit's sample size
        rng = random.Random(zlib.crc32(audit["id"].encode()))
        scope = sorted(scope, key=lambda s: s["id"])
        rng.shuffle(scope)
        scope = scope[:sample_cap]

    h1, h2 = [s for s in scope if s["ts"] < mid], [s for s in scope if s["ts"] >= mid]
    signals = []
    for key, label in SIGNALS:
        r = wrate(scope, lambda s, k=key: has(s, k))
        if r["n"] == 0 and key not in ("drop_off", "workflow_completed", "friction", "error_encountered"):
            continue
        r.update({"key": key, "label": label, "of": len(scope), "exact": False,
                  "firstHalfPct": wrate(h1, lambda s, k=key: has(s, k))["pct"],
                  "secondHalfPct": wrate(h2, lambda s, k=key: has(s, k))["pct"],
                  "projectPct": wrate(base_scope, lambda s, k=key: has(s, k))["pct"] if filtered else None})
        signals.append(r)

    weekly = defaultdict(list)
    for s in scope:
        t = time.gmtime(s["ts"])
        monday = s["ts"] - (t.tm_wday * 86400)
        weekly[time.strftime("%Y-%m-%d", time.gmtime(monday))].append(s)
    weeks = [{"week": wk, "sessions": len(g),
              **{k: wrate(g, lambda s, kk=k: has(s, kk))["pct"] for k in ("drop_off", "workflow_completed", "friction", "error_encountered")}}
             for wk, g in sorted(weekly.items())]

    # issues seen inside the audited sessions
    cat = optional(issue_catalogue, pid, default={}, what="Melonade issue catalogue")
    drop_base = wrate(scope, lambda s: has(s, "drop_off"))["pct"]
    per_issue = defaultdict(list)
    for s in scope:
        for name in {i["name"] for i in s["issues"]}:
            per_issue[name].append(s)
    issues = []
    for name, ss in sorted(per_issue.items(), key=lambda kv: -len(kv[1])):
        c = cat.get(name, {})
        ex = sorted(ss, key=lambda s: -s["ts"])[:5]
        r = wrate(scope, lambda s, nm=name: any(i["name"] == nm for i in s["issues"]))
        issues.append({
            "name": name, "description": c.get("description") or ss[0]["issues"][0]["description"],
            "sessions": len(ss), "pct": r["pct"], "margin": r["margin"],
            "droppedSessions": sum(1 for s in ss if has(s, "drop_off")),
            "dropPct": pct(sum(1 for s in ss if has(s, "drop_off")), len(ss)),
            "completedSessions": sum(1 for s in ss if has(s, "workflow_completed")),
            "firstHalfSessions": sum(1 for s in ss if s["ts"] < mid), "secondHalfSessions": sum(1 for s in ss if s["ts"] >= mid),
            "firstSeen": c.get("created"), "lastSeen": c.get("last_seen"),
            "isNewInPeriod": bool(c.get("created") and int(c["created"]) >= start),
            "critical": bool(c.get("critical")),
            "projectImpactPct": round(float(c["impact"]["impact_pct"]), 2) if c.get("impact") else None,
            "examples": [{"sessionId": s["id"], "at": next(i["at"] for i in s["issues"] if i["name"] == name),
                          "description": next(i["description"] for i in s["issues"] if i["name"] == name)} for s in ex],
        })

    all_steps = optional(steps, pid, start, x["end"], default={}, what="Melonade steps")
    scope_ids = {s["id"] for s in scope}
    step_map = {sid: v for sid, v in all_steps.items() if sid in scope_ids}
    review = pick_review_sample(scope, args.review, audit["id"])
    return {"scope": scope, "review": review, "signals": signals, "weekly": weeks, "issues": issues, "steps": step_map,
            "dropBaselinePct": drop_base, "weeklySeries": [{"key": k, "label": l} for k, l in JOURNEY_WEEKLY],
            "coverage": {"effectiveSample": n_eff(scope), "weighted": bool(model), "weightCap": WEIGHT_CAP,
                         "clusters": clusters, "trafficInUnanalysedClustersPct": uncovered,
                         "clusterModelVersion": model["model_version"] if model else None}}


def events_evidence(x):
    """Read tracker data: a uniform random sample of matched sessions with their event
    timelines. Melonade journeys and issues are added to any sampled session that has them."""
    audit, args, pid, start, end, mid, filtered = x["audit"], x["args"], x["pid"], x["start"], x["end"], x["mid"], x["filtered"]
    pop_rows, base_rows = x["pop_rows"], x["base_rows"]
    ana_by_id = {s["id"]: s for s in x["ana_all"]}
    rng = random.Random(zlib.crc32(audit["id"].encode()))
    rows = sorted(pop_rows, key=lambda r: r["id"])
    rng.shuffle(rows)
    read_rows = rows[:min(audit["sampleSize"], EVENTS_READ_CAP, len(rows))]
    print(f"[collect] reading event timelines for {len(read_rows)} sessions")
    tl = timelines(pid, start, end, read_rows)
    with_journey = [r["id"] for r in read_rows if r["id"] in ana_by_id]
    cat = optional(issue_catalogue, pid, default={}, what="Melonade issue catalogue") if with_journey else {}

    scope = []
    for r in read_rows:
        j = ana_by_id.get(r["id"])
        entries = tl.get(r["id"], [])
        scope.append({
            "id": r["id"], "ts": int(r["ts"]), "duration": round(int(r["duration"] or 0) / 1000), "w": 1.0,
            "labels": list(j["labels"]) if j else [], "summary": j["summary"] if j else "", "journey": j["journey"] if j else "",
            "issues": tracker_issues(entries) + (j["issues"] if j else []),
            "device": r["device"], "country": r["country"], "pages": int(r["pages"] or 0),
            "trackerIssues": sorted(set(r["issue_types"])), "timeline": entries, "bucket": tracker_bucket(r)})

    def census(rows, key):  # exact share over every session row
        hit = sum(1 for r in rows if tracker_has(r, key))
        return hit, pct(hit, len(rows))

    h1, h2 = [r for r in pop_rows if int(r["ts"]) < mid], [r for r in pop_rows if int(r["ts"]) >= mid]
    signals = []
    for key, label in TRACKER_SIGNALS:
        n, p = census(pop_rows, key)
        if n == 0 and key != "error_encountered":
            continue  # this project does not record the signal
        signals.append({"key": key, "label": label, "n": n, "naivePct": p, "pct": p, "margin": 0.0, "of": len(pop_rows),
                        "exact": True, "firstHalfPct": census(h1, key)[1], "secondHalfPct": census(h2, key)[1],
                        "projectPct": census(base_rows, key)[1] if filtered else None})

    weekly = defaultdict(list)
    for r in pop_rows:
        ts = int(r["ts"])
        monday = ts - time.gmtime(ts).tm_wday * 86400
        weekly[time.strftime("%Y-%m-%d", time.gmtime(monday))].append(r)
    weeks = [{"week": wk, "sessions": len(g), **{k: census(g, k)[1] for k, _ in TRACKER_WEEKLY}}
             for wk, g in sorted(weekly.items())]

    per_issue = defaultdict(list)
    for s in scope:
        for name in {i["name"] for i in s["issues"]}:
            per_issue[name].append(s)
    issues = []
    for name, ss in sorted(per_issue.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:ISSUES_KEEP]:
        c = cat.get(name, {})
        first = [next(i for i in s["issues"] if i["name"] == name) for s in sorted(ss, key=lambda s: -s["ts"])[:5]]
        r = wrate(scope, lambda s, nm=name: any(i["name"] == nm for i in s["issues"]))
        issues.append({
            "name": name, "description": c.get("description") or first[0]["description"],
            "sessions": len(ss), "pct": r["pct"], "margin": r["margin"],
            "droppedSessions": None, "dropPct": None, "completedSessions": None,
            "firstHalfSessions": sum(1 for s in ss if s["ts"] < mid), "secondHalfSessions": sum(1 for s in ss if s["ts"] >= mid),
            "firstSeen": c.get("created"), "lastSeen": c.get("last_seen"),
            "isNewInPeriod": bool(c.get("created") and int(c["created"]) >= start),
            "critical": bool(c.get("critical")), "source": "melonade" if c else "tracker",
            "projectImpactPct": round(float(c["impact"]["impact_pct"]), 2) if c.get("impact") else None,
            "examples": [{"sessionId": s["id"], "at": i["at"], "description": i["description"]}
                         for s, i in zip(sorted(ss, key=lambda s: -s["ts"])[:5], first)],
        })

    step_map = {s["id"]: timeline_steps(s["ts"], s["timeline"]) for s in scope}
    step_map = {k: v for k, v in step_map.items() if v}
    review = pick_review_sample(scope, args.review, audit["id"])
    return {"scope": scope, "review": review, "signals": signals, "weekly": weeks, "issues": issues, "steps": step_map,
            "dropBaselinePct": None, "weeklySeries": [{"key": k, "label": l} for k, l in TRACKER_WEEKLY],
            "coverage": {"effectiveSample": len(scope), "weighted": False, "weightCap": None, "clusters": [],
                         "trafficInUnanalysedClustersPct": 0.0, "clusterModelVersion": None}}
