"""Data collectors for report sections: read-only SQL that counts in ClickHouse.

Each collector takes the run context and one window (start, end) and returns plain JSON-ready data.
The planner (registry.plan) runs each one once per window; sections (build.py) only read results.
Events queries filter by `$event_name` and read named `$properties` subcolumns only (see
references/data-model.md, "Traps").
"""
import concurrent.futures as cf
import json
import re
import threading
import time

from .. import db
from ..filters import UnsupportedFilter
from ..modules import norm_sql, page_regex
from .scope import DAY, HOUR, NO_PERSON, NO_PERSON_VALUES, Scope, UnionScope, unit_of

TOP = 5
FEATURE_SEGMENTS = 3          # saved segments that are columns of the features table (the largest ones)
MIN_SEGMENT_SESSIONS = 50     # a segment column in the features table needs this many sessions; a chosen segment below it is marked few
MAX_SEGMENTS_COUNTED = 40     # named saved segments counted per report, newest first
MIN_LOADS = 20                # slowest pages need this many full page loads
MIN_CALLS = 20                # slowest requests need this many calls
FEATURES_READ = 25            # feature-audit candidates read per kind (pages, clicks, events) before ranking
RETENTION_DAYS_MAX = 31       # longer periods show retention by week
JOURNEY_SEGMENTS = 3          # shared segments the journeys are split by (the largest ones)

# Web Vitals thresholds of the dashboard widget (backend/pkg/analytics/charts/metric_webvitals.go):
# (good up to, poor above). CLS is stored as a fraction; the widget's 10/25 are hundredths.
THRESH = {"dom": (300, 600), "ttfb": (200, 600), "si": (3400, 5800), "fcp": (1800, 3000), "lcp": (2500, 4000),
          "cls": (0.1, 0.25)}
VITAL_FIELDS = {"dom": "dom_building_time", "ttfb": "ttfb", "si": "speed_index", "fcp": "first_contentful_paint_time",
                "lcp": "lcp", "cls": "cls"}
VITAL_CAP = {"dom": 60000, "ttfb": 30000, "si": 60000, "fcp": 60000, "lcp": 60000, "cls": 5}

# Request and page paths sometimes keep their query string; it is dropped before ids are replaced.
PATH = "splitByChar('?', toString(`$properties`.url_path))[1]"
AUTO_EVENTS = ("LOCATION", "CLICK", "INPUT", "REQUEST", "ISSUE", "ERROR", "PERFORMANCE", "TAG_TRIGGER", "INCIDENT")
CRASH_TYPES = "['crash', 'app_crash']"
JS_NOISE = "startsWith(toString(`$properties`.message), 'ResizeObserver loop')"  # browser noise, no user impact
DEVICE = "if(toString(`$properties`.user_device_type) = 'desktop', 'desktop', 'mobile')"  # an event's device: desktop, else mobile


class Ctx:
    """What every collector needs: the project, the audit's scope and the project's metadata keys."""

    def __init__(self, pid, scope, meta_keys=None, segment_id="", log=print, chosen=None):
        self.pid, self.scope, self.meta_keys, self.segment_id, self.log = int(pid), scope, meta_keys or {}, segment_id, log
        self.chosen = chosen or []  # the audit's own segments [{id, name, filter}]: the comparison columns, any size
        self._memo, self._lock = {}, threading.Lock()

    def ch(self, sql, params=None, timeout=240):
        return db.ch(sql, {**self.scope.params, **(params or {})}, timeout=timeout)

    def once(self, key, fn):
        """fn() once per key for the run, for reads two collectors share (the saved segments); a
        collector running at the same time waits for the first one's answer."""
        with self._lock:
            slot = self._memo.setdefault(key, {"lock": threading.Lock()})
        with slot["lock"]:
            if "value" not in slot:
                slot["value"] = fn()
            return slot["value"]


def days_of(w):
    return [iso_day(t) for t in range(int(w[0]), int(w[1]), DAY)]


def buckets_of(w):
    """The keys of a series over the window, one per bucket, as the queries return them: days
    (2026-11-25) or, below two days, hours counted from the window's start (2026-11-25 09:30:00)."""
    if unit_of(w) == "day":
        return days_of(w)
    return [time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(t)) for t in range(int(w[0]), int(w[1]), HOUR)]


def iso_day(ts):
    return time.strftime("%Y-%m-%d", time.gmtime(ts))


def _rollup(rows):
    """GROUP BY day WITH ROLLUP: the total row has the default date."""
    total = next((r for r in rows if str(r["day"]).startswith("1970-01-01")), None)
    daily = {str(r["day"]): r for r in rows if not str(r["day"]).startswith("1970-01-01")}
    return total, daily


# ------------------------------------------------------------------ coverage and project

def data_floor(pid):
    r = db.ch("SELECT toUnixTimestamp(min(datetime)) AS t FROM experimental.sessions WHERE project_id = {pid:UInt16}",
              {"pid": pid})
    return int(r[0]["t"]) if r and r[0]["t"] else 0


def project_info(pid):
    """The project's name, its metadata keys and the organization (tenant) it belongs to; the
    organization is "" where there are no tenants (single-tenant installs)."""
    cols = ", ".join(f"metadata_{i}" for i in range(1, 11))
    rows = db.pg(f"SELECT name, {cols} FROM public.projects WHERE project_id = :'pid'::int", {"pid": pid})
    if not rows:
        return {"name": f"project {pid}", "metaKeys": {}, "org": ""}
    r = rows[0]
    return {"name": r["name"] or f"project {pid}", "org": org_name(pid),
            "metaKeys": {f"m{i}": r[f"metadata_{i}"] for i in range(1, 11) if r.get(f"metadata_{i}")}}


def org_name(pid):
    try:
        rows = db.pg("""SELECT t.name FROM public.projects AS p INNER JOIN public.tenants AS t USING (tenant_id)
                        WHERE p.project_id = :'pid'::int""", {"pid": pid})
    except Exception:  # no tenants table, or no tenant_id column
        return ""
    return (rows[0]["name"] or "").strip() if rows else ""


def coverage(c, w):
    """Sessions per day in the whole project (not the scope): a day with none is a recording gap.
    A window under two days has no day to miss, so reports none."""
    if unit_of(w) == "hour":
        return {"gaps": []}
    rows = c.ch(f"""SELECT toDate(datetime) AS d, uniqExact(session_id) AS n FROM experimental.sessions
                    WHERE project_id = {c.pid} AND datetime >= toDateTime({int(w[0])}) AND datetime < toDateTime({int(w[1])})
                    GROUP BY d""")
    have = {str(r["d"]) for r in rows if int(r["n"])}
    return {"gaps": [d for d in days_of(w) if d not in have]}


# ------------------------------------------------------------------ sessions table

def summary(c, w):
    """Totals and per-day values for the number tiles of web, errors (crashes) and UX."""
    b = unit_of(w)
    rows = c.ch(f"""
        SELECT {b} AS day, count() AS sessions, uniqExactIf(uid, uid != '') AS users, countIf(uid != '') AS identified,
               sum(dur) AS dur, sum(pages) AS pages, countIf(has(it, 'click_rage')) AS rage,
               countIf(has(it, 'dead_click')) AS dead, countIf(has(it, 'mouse_thrashing')) AS thrash,
               countIf(hasAny(it, {CRASH_TYPES})) AS crash
        FROM ({c.scope.sessions(w, [b, 'uid', 'dur', 'pages', 'it'])})
        GROUP BY day WITH ROLLUP""")
    total, daily = _rollup(rows)

    def one(r):
        if not r or not int(r["sessions"]):
            return None
        n, users = int(r["sessions"]), int(r["users"])
        return {"sessions": n, "users": users, "identified": int(r["identified"]),
                "sessionsPerUser": int(r["identified"]) / users if users else None,
                "avgDuration": int(r["dur"]) / n / 1000, "avgPages": int(r["pages"]) / n,
                "rage": int(r["rage"]), "dead": int(r["dead"]), "thrash": int(r["thrash"]), "crash": int(r["crash"])}

    return {"total": one(total) or {"sessions": 0}, "daily": [one(daily.get(d)) for d in buckets_of(w)], "unit": b}


def dims(c, w):
    """Top values of the session fields: referrer host, country, platform, browser, device, user;
    users by time spent; metadata values (only the keys the project configured)."""
    keys = [("referrer", "domain(ref)"), ("country", "country"), ("platform", "dtype"), ("browser", "browser"),
            ("device", "device"), ("user", "uid")]
    pairs = ", ".join(f"('{k}', toString({e}))" for k, e in keys)
    rows = c.ch(f"""
        SELECT k, v, count() AS sessions FROM (
            SELECT arrayJoin([{pairs}]) AS kv, kv.1 AS k, kv.2 AS v
            FROM ({c.scope.sessions(w, ['ref', 'country', 'dtype', 'browser', 'device', 'uid'])}))
        WHERE NOT (k IN ('referrer', 'user') AND v = '')
        GROUP BY k, v ORDER BY k, sessions DESC LIMIT {TOP} BY k""")
    tops = {k: [] for k, _ in keys}
    for r in rows:
        tops[r["k"]].append({"value": r["v"], "sessions": int(r["sessions"])})
    tot = c.ch(f"""SELECT count() AS n, countIf(ref = '') AS noRef, uniqExactIf(uid, uid != '') AS users
                   FROM ({c.scope.sessions(w, ['ref', 'uid'])})""")[0]
    by_time = c.ch(f"""SELECT uid, sum(dur) / 1000 AS seconds, count() AS sessions FROM ({c.scope.sessions(w, ['uid', 'dur'])})
                       WHERE uid != '' GROUP BY uid ORDER BY seconds DESC LIMIT {TOP}""")
    meta = []
    if c.meta_keys:
        mpairs = ", ".join(f"('{k}', {k})" for k in c.meta_keys)
        meta = c.ch(f"""
            SELECT k, v, count() AS sessions FROM (
                SELECT arrayJoin([{mpairs}]) AS kv, kv.1 AS k, kv.2 AS v FROM ({c.scope.sessions(w, list(c.meta_keys))}))
            GROUP BY k, v ORDER BY k, sessions DESC LIMIT {TOP} BY k""")
    return {"tops": tops, "sessions": int(tot["n"]), "noReferrer": int(tot["noRef"]), "users": int(tot["users"]),
            "usersByTime": [{"user": r["uid"], "seconds": float(r["seconds"]), "sessions": int(r["sessions"])} for r in by_time],
            "metadata": [{"key": r["k"], "value": r["v"], "sessions": int(r["sessions"])} for r in meta]}


# ------------------------------------------------------------------ failures

def _failure_flags(c, w):
    # `flagged` is 1 on every row, so after a LEFT JOIN it tells sessions with a failure from the rest
    return f"""
        SELECT session_id, 1 AS flagged,
               countIf(`$event_name` = 'REQUEST' AND toUInt16OrZero(toString(`$properties`.status)) >= 400) > 0 AS req,
               countIf(`$event_name` = 'ERROR' AND NOT {JS_NOISE}) > 0 AS js
        FROM product_analytics.events WHERE {c.scope.events(w, ['REQUEST', 'ERROR'])}
        GROUP BY session_id HAVING req OR js"""


def failures(c, w):
    """Sessions with a failed request (4xx/5xx) or a JavaScript error, in total and per day."""
    b = unit_of(w)
    rows = c.ch(f"""
        SELECT s.{b} AS day, count() AS sessions, countIf(f.req) AS req, countIf(f.js) AS js
        FROM ({c.scope.sessions(w, [b])}) AS s LEFT JOIN ({_failure_flags(c, w)}) AS f USING session_id
        GROUP BY day WITH ROLLUP""")
    total, daily = _rollup(rows)

    def one(r):
        if not r or not int(r["sessions"]):
            return None
        return {"sessions": int(r["sessions"]), "req": int(r["req"]), "js": int(r["js"])}

    return {"total": one(total) or {"sessions": 0, "req": 0, "js": 0}, "daily": [one(daily.get(d)) for d in buckets_of(w)], "unit": b}


def failure_tops(c, w):
    js = c.ch(f"""
        SELECT msg, any(nm) AS name, uniqExact(session_id) AS sessions, uniqExactIf(uid, uid != '') AS users
        FROM (SELECT session_id, ifNull(`$user_id`, '') AS uid, toString(`$properties`.name) AS nm,
                     replaceRegexpAll(substring(toString(`$properties`.message), 1, 140), '\\\\d{{3,}}', 'N') AS msg
              FROM product_analytics.events WHERE {c.scope.events(w, ['ERROR'])} AND NOT {JS_NOISE})
        GROUP BY msg ORDER BY sessions DESC LIMIT {TOP}""")
    req = c.ch(f"""
        SELECT concat(toString(`$properties`.method), ' ', {norm_sql(PATH)}) AS request,
               toUInt16OrZero(toString(`$properties`.status)) AS status,
               uniqExact(session_id) AS sessions, uniqExactIf(ifNull(`$user_id`, ''), ifNull(`$user_id`, '') != '') AS users
        FROM product_analytics.events WHERE {c.scope.events(w, ['REQUEST'])} AND status >= 400
        GROUP BY request, status ORDER BY sessions DESC LIMIT {TOP}""")
    return {"js": [{"message": r["msg"], "name": r["name"], "sessions": int(r["sessions"]), "users": int(r["users"])} for r in js],
            "requests": [{"request": r["request"], "status": int(r["status"]), "sessions": int(r["sessions"]),
                          "users": int(r["users"])} for r in req]}


def error_meta(c, w):
    """Metadata values in sessions with a failed request or a JavaScript error, with each value's
    error rate (error sessions / all sessions with that value)."""
    if not c.meta_keys:
        return {"metadata": []}
    mpairs = ", ".join(f"('{k}', s.{k})" for k in c.meta_keys)
    rows = c.ch(f"""
        SELECT k, v, count() AS sessions, countIf(err) AS err FROM (
            SELECT arrayJoin([{mpairs}]) AS kv, kv.1 AS k, kv.2 AS v, f.flagged = 1 AS err
            FROM ({c.scope.sessions(w, list(c.meta_keys))}) AS s
            LEFT JOIN ({_failure_flags(c, w)}) AS f USING session_id)
        GROUP BY k, v HAVING err > 0 ORDER BY k, err DESC LIMIT {TOP} BY k""")
    return {"metadata": [{"key": r["k"], "value": r["v"], "sessions": int(r["sessions"]), "err": int(r["err"])} for r in rows]}


def slow_requests(c, w):
    rows = c.ch(f"""
        SELECT concat(toString(`$properties`.method), ' ', {norm_sql(PATH)}) AS request,
               avg(`$duration_s`) AS avg, quantileExact(0.75)(`$duration_s`) AS p75, count() AS calls
        FROM product_analytics.events WHERE {c.scope.events(w, ['REQUEST'])}
        GROUP BY request HAVING calls >= {MIN_CALLS} AND avg > 0 ORDER BY avg DESC, calls DESC LIMIT {TOP}""")
    return [{"request": r["request"], "avg": float(r["avg"]), "p75": float(r["p75"]), "calls": int(r["calls"])} for r in rows]


# ------------------------------------------------------------------ events

def pages(c, w):
    """Page views per path (ids replaced), the most common title, full-page load times, and the
    project's own hosts (a referrer from one of them is the same site)."""
    base = f"""
        SELECT {norm_sql(PATH)} AS path, toString(`$properties`.page_title) AS title,
               toFloat64OrZero(toString(`$properties`.load_event_end)) AS le, toString(`$properties`.url_host) AS host
        FROM product_analytics.events WHERE {c.scope.events(w, ['LOCATION'])}"""
    top = c.ch(f"""SELECT path, count() AS views, topK(1)(title)[1] AS title FROM ({base})
                   GROUP BY path ORDER BY views DESC LIMIT {TOP}""")
    slow = c.ch(f"""
        SELECT path, topK(1)(title)[1] AS title, countIf(le > 0 AND le < 120000) AS loads,
               avgIf(le, le > 0 AND le < 120000) AS avg, quantileExactIf(0.75)(le, le > 0 AND le < 120000) AS p75
        FROM ({base}) GROUP BY path HAVING loads >= {MIN_LOADS} ORDER BY avg DESC LIMIT {TOP}""")
    tot = c.ch(f"SELECT count() AS views, topK(3)(host) AS hosts FROM ({base})")[0]
    hosts = tot["hosts"] if isinstance(tot["hosts"], list) else json.loads(tot["hosts"] or "[]")
    return {"views": int(tot["views"]), "hosts": [h for h in hosts if h],
            "top": [{"path": r["path"], "title": r["title"], "views": int(r["views"])} for r in top],
            "slowest": [{"path": r["path"], "title": r["title"], "loads": int(r["loads"]), "avg": float(r["avg"]) / 1000,
                         "p75": float(r["p75"]) / 1000} for r in slow]}


def clicks(c, w):
    rows = c.ch(f"""
        SELECT label, count() AS events, uniqExact(session_id) AS sessions, topK(1)(page)[1] AS page
        FROM (SELECT session_id, toString(`$properties`.label) AS label, {norm_sql("toString(`$current_path`)")} AS page
              FROM product_analytics.events WHERE {c.scope.events(w, ['CLICK'])})
        WHERE label != '' GROUP BY label ORDER BY events DESC LIMIT {TOP}""")
    return [{"label": r["label"], "events": int(r["events"]), "sessions": int(r["sessions"]), "page": r["page"]} for r in rows]


def events(c, w):
    """Product events the app sends (anything but the tracker's own event names)."""
    auto = ", ".join(f"'{n}'" for n in AUTO_EVENTS)
    rows = c.ch(f"""
        SELECT `$event_name` AS name, count() AS count, uniqExact(session_id) AS sessions FROM product_analytics.events
        WHERE {c.scope.events(w)} AND `$event_name` NOT IN ({auto})
        GROUP BY name ORDER BY count DESC LIMIT {TOP}""")
    return [{"name": r["name"], "count": int(r["count"]), "sessions": int(r["sessions"])} for r in rows]


def page_views(c, w):
    """Page views (the tracker's page loads and route changes) in total, per device and per day: the
    page views tile. Same events as the top pages, so its total is what their shares are of."""
    b = unit_of(w)
    bucket = ("toDate(created_at)" if b == "day"
              else f"toDateTime({int(w[0])} + 3600 * intDiv(toUnixTimestamp(created_at) - {int(w[0])}, 3600))")
    rows = c.ch(f"""SELECT {bucket} AS day, {DEVICE} AS dev, count() AS n
                    FROM product_analytics.events WHERE {c.scope.events(w, ['LOCATION'])} GROUP BY day, dev""")
    per_day, dev = {}, {"desktop": 0, "mobile": 0}
    for r in rows:
        per_day[str(r["day"])] = per_day.get(str(r["day"]), 0) + int(r["n"])
        dev[r["dev"]] += int(r["n"])
    total = sum(dev.values())
    return {"total": {"views": total, **dev} if total else {"views": 0},
            "daily": [{"views": per_day[d]} if per_day.get(d) else None for d in buckets_of(w)], "unit": b}


def vitals(c, w):
    """Per device (desktop, everything else = mobile) and metric: count, average, p75/p90/p99 and the
    good / needs improvement / poor split. Measured on full page loads only (first load of a session)."""
    pairs = ", ".join(f"('{k}', toFloat64OrNull(toString(`$properties`.{f})))" for k, f in VITAL_FIELDS.items())

    def per_metric(values):
        return "multiIf(" + ", ".join(f"m = '{k}', {v}" for k, v in values.items()) + ", 0)"

    dev = DEVICE
    rows = c.ch(f"""
        SELECT dev, m, count() AS n, avg(v) AS avg, quantileExact(0.75)(v) AS p75, quantileExact(0.9)(v) AS p90,
               quantileExact(0.99)(v) AS p99, countIf(v <= {per_metric({k: t[0] for k, t in THRESH.items()})}) AS good,
               countIf(v > {per_metric({k: t[1] for k, t in THRESH.items()})}) AS poor
        FROM (SELECT {dev} AS dev, arrayJoin([{pairs}]) AS kv, kv.1 AS m, kv.2 AS v
              FROM product_analytics.events WHERE {c.scope.events(w, ['LOCATION'])})
        WHERE v IS NOT NULL AND (v > 0 OR m = 'cls') AND v >= 0 AND v <= {per_metric(VITAL_CAP)}
        GROUP BY dev, m""")
    out = {}
    for r in rows:
        n, g, p = int(r["n"]), int(r["good"]), int(r["poor"])
        out.setdefault(r["m"], {})[r["dev"]] = {
            "n": n, "avg": float(r["avg"]), "p75": float(r["p75"]), "p90": float(r["p90"]), "p99": float(r["p99"]),
            "dist": [round(100 * g / n), 100 - round(100 * g / n) - round(100 * p / n), round(100 * p / n)]}
    views = c.ch(f"""SELECT {dev} AS dev, count() AS n FROM product_analytics.events
                     WHERE {c.scope.events(w, ['LOCATION'])} GROUP BY dev""")
    return {"metrics": out, "views": {r["dev"]: int(r["n"]) for r in views}}


# ------------------------------------------------------------------ features and segments

def _templates(page_templates):
    """Feature-map page templates use {id} (and older :siteId); the engine's paths use :id."""
    out = []
    for t in page_templates or {}:
        t = re.sub(r"\{[^}]*\}|:[A-Za-z]+", ":id", t).rstrip("/") or "/"
        if t not in out:
            out.append(t)
    return out


def feature_list(c, w):
    """The project's feature map when melonade has learned one; otherwise the main page areas and the
    app's own events. Returns (features, source)."""
    try:
        rows = db.pg("""SELECT name, page_templates FROM melonade.feature_map_features
                        WHERE project_id = :'pid'::int AND page_templates <> '{}'::jsonb ORDER BY name""", {"pid": c.pid})
    except db.DBError:
        rows = []
    feats = []
    for r in rows:
        pt = r["page_templates"] if isinstance(r["page_templates"], dict) else json.loads(r["page_templates"] or "{}")
        ts = _templates(pt)
        if ts:
            feats.append({"name": r["name"], "pages": ts})
    if feats:
        return feats, "feature map"
    areas = c.ch(f"""
        SELECT arrayFilter(x -> x != '' AND x != ':id', splitByChar('/', {norm_sql(PATH)}))[1] AS area,
               uniqExact(session_id) AS s
        FROM product_analytics.events WHERE {c.scope.events(w, ['LOCATION'])}
        GROUP BY area HAVING area != '' ORDER BY s DESC LIMIT 10""")
    for r in areas:
        feats.append({"name": r["area"].replace("-", " ").capitalize() + " pages", "pages": [f"*/{r['area']}*"]})
    for e in events(c, w):
        feats.append({"name": e["name"].replace("_", " "), "events": [e["name"]]})
    return feats, "page areas and events"


def _feature_counts(c, w, feats, within=None, within_params=None):
    """Sessions per feature (index -> sessions), optionally limited to a segment's sessions."""
    params = {f"fx{i}": page_regex(f["pages"]) for i, f in enumerate(feats) if f.get("pages")}
    conds = []
    for i, f in enumerate(feats):
        parts = []
        if f.get("pages"):
            parts.append(f"(e = 'LOCATION' AND match(p, {{fx{i}:String}}))")
        if f.get("events"):
            params[f"fe{i}"] = db.Literal("[" + ",".join("'" + n.replace("\\", "\\\\").replace("'", "\\'") + "'" for n in f["events"]) + "]")
            parts.append(f"has({{fe{i}:Array(String)}}, e)")
        conds.append("(" + " OR ".join(parts) + ")" if parts else "0")
    names = {"LOCATION"} if any(f.get("pages") for f in feats) else set()
    for f in feats:
        names.update(f.get("events") or [])
    params["fnames"] = db.Literal("[" + ",".join("'" + n.replace("\\", "\\\\").replace("'", "\\'") + "'" for n in sorted(names)) + "]")
    extra = f"AND session_id IN ({within})" if within else ""
    rows = c.ch(f"""
        SELECT f, uniqExact(session_id) AS s FROM (
            SELECT session_id, arrayJoin(arrayFilter((i, x) -> x, range({len(feats)}), [{', '.join(conds)}])) AS f
            FROM (SELECT session_id, `$event_name` AS e, {PATH} AS p FROM product_analytics.events
                  WHERE {c.scope.events(w)} AND `$event_name` IN {{fnames:Array(String)}} {extra}))
        GROUP BY f""", {**params, **(within_params or {})})
    return {int(r["f"]): int(r["s"]) for r in rows}


def segments(c, w):
    """The audit's own segments when it has them (see _chosen_segments); else the named saved segments
    the project shares (a private search stays private: everyone who can open the report would see
    its name and numbers), each compiled with filters.py and counted in the window, largest first. Segments with filters the engine does not support are skipped and
    listed. Read once per window and shared (the features table and the journeys both use them)."""
    return c.once(("segments", int(w[0]), int(w[1])), lambda: _segments(c, w))


def _chosen_segments(c, w):
    """The audit's own segments, compiled from the filters stored on the audit (so a later edit or
    deletion of the saved search changes nothing), in the audit's order. Private ones are fine: the
    creator chose them. Never dropped for being small, marked few instead; one the engine cannot
    compile is skipped and listed."""
    out, skipped = [], []
    for i, s in enumerate(c.chosen):
        f = s.get("filter") or {}
        try:
            sc = Scope(c.pid, {"filters": f.get("filters") or [], "eventsOrder": f.get("eventsOrder") or "then"}, prefix=f"s{i}_")
        except UnsupportedFilter as e:
            skipped.append({"name": s.get("name") or "", "why": str(e)})
            continue
        out.append({"id": s.get("id") or "", "name": s.get("name") or "", "scope": sc})
    _count(out, w)
    for s in out:
        s["few"] = s["sessions"] < MIN_SEGMENT_SESSIONS
    return out, skipped


def _count(out, w):
    def count(s):
        s["sessions"] = int(db.ch(f"SELECT count() AS n FROM ({s['scope'].sessions(w, [])})", s["scope"].params)[0]["n"])

    with cf.ThreadPoolExecutor(4) as pool:
        list(pool.map(count, out))


def comparison_segments(c, w):
    """The segments that are comparison columns: the audit's own, else the largest shared ones with
    enough sessions. Returns (segments, skipped, small): small are the shared ones left out."""
    segs, skipped = segments(c, w)
    if c.chosen:
        return segs, skipped, []
    return ([s for s in segs if s["sessions"] >= MIN_SEGMENT_SESSIONS][:FEATURE_SEGMENTS], skipped,
            [s for s in segs if s["sessions"] < MIN_SEGMENT_SESSIONS])


def _segments(c, w):
    if c.chosen:
        return _chosen_segments(c, w)
    rows = db.pg(f"""SELECT search_id, name, search_data FROM public.saved_searches
                     WHERE project_id = :'pid'::int AND deleted_at IS NULL AND is_public
                       AND name IS NOT NULL AND name <> ''
                     ORDER BY created_at DESC LIMIT {MAX_SEGMENTS_COUNTED}""", {"pid": c.pid})
    out, skipped = [], []
    for i, r in enumerate(rows):
        if r["search_id"] == c.segment_id:
            continue
        data = r["search_data"] if isinstance(r["search_data"], dict) else json.loads(r["search_data"] or "{}")
        try:
            sc = Scope(c.pid, {"filters": data.get("filters") or [], "eventsOrder": data.get("eventsOrder") or "then"},
                       prefix=f"s{i}_")
        except UnsupportedFilter as e:
            skipped.append({"name": r["name"], "why": str(e)})
            continue
        out.append({"id": r["search_id"], "name": r["name"], "scope": sc})

    _count(out, w)
    out.sort(key=lambda s: -s["sessions"])
    return out, skipped


def features(c, w):
    """Top 10 features by sessions in scope, as a share of each column's sessions. Full traffic: the
    columns are the 3 saved segments with the most sessions (at least MIN_SEGMENT_SESSIONS); a filtered
    audit: the scope against all traffic; a segments audit: the scope against all traffic and, with
    several segments, each of them (any size, marked few below MIN_SEGMENT_SESSIONS)."""
    feats, source = feature_list(c, w)
    if not feats:
        return {"source": source, "rows": [], "columns": [], "mode": "full"}
    counts = _feature_counts(c, w, feats)
    ranked = [i for i in sorted(range(len(feats)), key=lambda i: -counts.get(i, 0)) if counts.get(i, 0)][:10]
    top = [feats[i] for i in ranked]
    total = int(c.ch(f"SELECT count() AS n FROM ({c.scope.sessions(w, [])})")[0]["n"])
    rows = [{"name": f["name"], "match": f, "sessions": counts.get(i, 0)} for f, i in zip(top, ranked)]
    if c.scope.filtered:
        everyone = Scope(c.pid)
        all_n = int(db.ch(f"SELECT count() AS n FROM ({everyone.sessions(w, [])})")[0]["n"])
        sub = Ctx(c.pid, everyone, c.meta_keys)
        all_counts = _feature_counts(sub, w, top)
        out = {"source": source, "mode": "segment", "total": total, "allSessions": all_n, "rows": rows,
               "all": [all_counts.get(j, 0) for j in range(len(top))]}
        if isinstance(c.scope, UnionScope) and len(c.chosen) > 1:
            out["columns"] = _segment_columns(c, w, top, comparison_segments(c, w)[0])
        return out
    segs, skipped, small = comparison_segments(c, w)
    cols = _segment_columns(c, w, top, segs)
    return {"source": source, "mode": "full", "total": total, "rows": rows, "columns": cols, "chosen": bool(c.chosen),
            "skipped": skipped, "tooSmall": [{"name": s["name"], "sessions": s["sessions"]} for s in small]}


def _segment_columns(c, w, top, segs):
    """Each segment's sessions per feature in `top`, within the scope."""
    cols = []
    for s in segs:
        sc = s["scope"]
        cnt = _feature_counts(c, w, top, within=sc.ids(w), within_params=sc.params)
        cols.append({"id": s["id"], "name": s["name"], "sessions": s["sessions"], "few": s.get("few", False),
                     "counts": [cnt.get(j, 0) for j in range(len(top))]})
    return cols


# ------------------------------------------------------------------ melonade frictions

def frictions(c, w):
    """Melonade's issues (written by its vision pipeline for the sessions it analysed) seen in the
    window's sessions in scope, with each issue's analysed sessions here. `analysed`: sessions in
    scope melonade described; 0 means it has not analysed this project or period (sightings are
    kept for a month). Impact is their ratio, the Smart Issues measure (sections/build.py)."""
    ids = c.scope.ids(w)
    analysed = int(c.ch(f"""SELECT uniqExact(session_id) AS n FROM finetuning.user_journey_data
                            WHERE project_id = {c.pid} AND session_id IN ({ids})""")[0]["n"])
    if not analysed:
        return {"analysed": 0, "issues": []}
    rows = c.ch(f"""
        SELECT toString(s.issue_id) AS id, s.sessions AS sessions, s.sdesc AS sdesc, s.slabels AS slabels, s.critical AS critical,
               s.sids AS sids, i.issue_name AS name,
               i.description AS description, i.labels AS labels
        FROM (SELECT issue_id, uniqExact(session_id) AS sessions, any(issue_description) AS sdesc,
                     topKArray(10)(labels) AS slabels, countIf(notEmpty(critical_ids)) > 0 AS critical,
                     groupUniqArray(2000)(toString(session_id)) AS sids
              FROM finetuning.session_issues FINAL
              WHERE project_id = {c.pid} AND is_deleted = 0 AND session_id IN ({ids}) GROUP BY issue_id) AS s
        INNER JOIN (SELECT issue_id, issue_name, description, labels FROM finetuning.issues FINAL
                    WHERE project_id = {c.pid} AND is_deleted = 0 AND deleted_at IS NULL) AS i USING issue_id""")
    out = []
    for r in rows:
        # the registry's labels, then those the vision model gave the sightings, most frequent first
        # (the registry often has none)
        labels = []
        for col in ("labels", "slabels"):
            for x in r[col] if isinstance(r[col], list) else json.loads(r[col] or "[]"):
                if x and x not in labels:
                    labels.append(x)
        out.append({"id": r["id"], "name": r["name"], "description": r["description"] or r["sdesc"] or "",
                    "labels": labels, "sessions": int(r["sessions"]), "critical": bool(int(r["critical"])),
                    # for the journey tags (sections/ai.apply); never part of the report
                    "sessionIds": r["sids"] if isinstance(r["sids"], list) else json.loads(r["sids"] or "[]")})
    return {"analysed": analysed, "issues": out}


# ------------------------------------------------------------------ feature audit and retention

def feature_usage(c, w):
    """Pages (by path, with their most common title), click labels and the app's own events: uses,
    people and sessions for the most used of each kind, and the totals they are measured against
    (every person in scope; every page view, click and custom event). A person is the user ID the
    app set, else the browser (scope.COLUMNS["person"])."""
    auto = ", ".join(f"'{n}'" for n in AUTO_EVENTS)
    names = f"(`$event_name` IN ('LOCATION', 'CLICK') OR `$event_name` NOT IN ({auto}))"
    rows = c.ch(f"""
        SELECT kind, key, topK(1)(title)[1] AS title, count() AS uses, uniqExactIf(s.person, s.person NOT IN {NO_PERSON}) AS users,
               uniqExact(session_id) AS sessions
        FROM (SELECT session_id, multiIf(`$event_name` = 'LOCATION', 'page', `$event_name` = 'CLICK', 'click', 'event') AS kind,
                     multiIf(kind = 'page', {norm_sql(PATH)}, kind = 'click', toString(`$properties`.label), `$event_name`) AS key,
                     if(kind = 'page', toString(`$properties`.page_title), '') AS title
              FROM product_analytics.events WHERE {c.scope.events(w)} AND {names}) AS e
        INNER JOIN ({c.scope.sessions(w, ['person'])}) AS s USING session_id
        WHERE key != ''
        GROUP BY kind, key ORDER BY users DESC, uses DESC LIMIT {FEATURES_READ} BY kind""")
    uses = int(c.ch(f"SELECT count() AS n FROM product_analytics.events WHERE {c.scope.events(w)} AND {names}")[0]["n"])
    ppl = c.ch(f"""SELECT uniqExactIf(person, person NOT IN {NO_PERSON}) AS users, uniqExactIf(uid, uid != '') AS identified
                   FROM ({c.scope.sessions(w, ['person', 'uid'])})""")[0]
    return {"users": int(ppl["users"]), "identified": int(ppl["identified"]), "uses": uses,
            "rows": [{"kind": r["kind"], "key": r["key"], "title": r["title"], "uses": int(r["uses"]), "users": int(r["users"]),
                      "sessions": int(r["sessions"])} for r in rows]}


def retention(c, w):
    """People by the device of their first session in the window (desktop, else mobile; the earliest
    session decides, so a person with both on one day always lands on the same side), the day of
    that session (`off`, days from the window's start) and each day or week after it they came back
    in (`k`, 0 = the first visit; `users`), how many were back in k or any later day or week
    (`after`, the curve's rule), plus how many came back on any other day (`returned`, counted on
    the k = 0 row). Days for windows up to RETENTION_DAYS_MAX days, weeks beyond. `active`: people by
    the device of their first session and the number of distinct days they had a session on in the
    window (`n`), for the days-active figures and the curve of other days people came back on."""
    days = -(-int(w[1] - w[0]) // DAY)  # a custom range ending today ends in a part day
    step = 1 if days <= RETENTION_DAYS_MAX else 7
    rows = c.ch(f"""
        SELECT dev, off, k, countIf(has(ks, k)) AS users, count() AS after, countIf(k = 0 AND nd > 1) AS returned FROM (
            SELECT person, if(argMin(dtype, (start, session_id)) = 'desktop', 'desktop', 'mobile') AS dev, min(day) AS d0,
                   dateDiff('day', toDate(toDateTime({int(w[0])})), d0) AS off, uniqExact(day) AS nd,
                   arrayDistinct(arrayMap(x -> intDiv(dateDiff('day', d0, x), {step}), groupArray(day))) AS ks
            FROM ({c.scope.sessions(w, ['person', 'day', 'start', 'dtype'])})
            WHERE person NOT IN {NO_PERSON}
            GROUP BY person)
        ARRAY JOIN range(toUInt64(arrayMax(ks) + 1)) AS k
        GROUP BY dev, off, k""")
    active = c.ch(f"""
        SELECT dev, n, count() AS people FROM (
            SELECT person, if(argMin(dtype, (start, session_id)) = 'desktop', 'desktop', 'mobile') AS dev, uniqExact(day) AS n
            FROM ({c.scope.sessions(w, ['person', 'day', 'start', 'dtype'])})
            WHERE person NOT IN {NO_PERSON}
            GROUP BY person)
        GROUP BY dev, n""")
    return {"days": days, "step": step,
            "rows": [{"dev": r["dev"], "off": int(r["off"]), "k": int(r["k"]), "users": int(r["users"]),
                      "after": int(r["after"]), "returned": int(r["returned"])} for r in rows],
            "active": [{"dev": r["dev"], "n": int(r["n"]), "people": int(r["people"])} for r in active]}


# ------------------------------------------------------------------ journeys

def journey_people(c, w):
    """For each session in scope that Melonade analysed in the window: the person (the user ID the
    app set, else the browser), the project's metadata values and which of the largest shared
    segments it is in. The journeys stage counts people, outcomes and the split of each journey by
    segment and metadata from it; none of it is sent to a model."""
    keys = sorted(c.meta_keys, key=lambda k: int(k[1:]))
    segs = comparison_segments(c, w)[0][:JOURNEY_SEGMENTS]
    if isinstance(c.scope, UnionScope) and len(segs) < 2:
        segs = []  # the audit's one segment is its whole scope: a column for it would repeat "All"
    flags = "".join(f", session_id IN ({s['scope'].ids(w)}) AS g{i}" for i, s in enumerate(segs))
    params = {k: v for s in segs for k, v in s["scope"].params.items()}
    rows = c.ch(f"""
        SELECT toString(session_id) AS id, person{''.join(f', {k}' for k in keys)}{flags}
        FROM ({c.scope.sessions(w, ['person'] + keys)})
        WHERE session_id IN (SELECT session_id FROM finetuning.user_journey_data
                             WHERE project_id = {c.pid} AND start_time >= toDateTime({int(w[0])}) - INTERVAL 1 DAY
                               AND start_time < toDateTime({int(w[1])}) + INTERVAL 1 DAY)""", params)
    return {"segments": [dict({"key": f"g{i}", "name": s["name"], "sessions": s["sessions"]}, **({"chosen": True} if c.chosen else {}))
                         for i, s in enumerate(segs)],
            "metaKeys": {k: c.meta_keys[k] for k in keys},
            "sessions": {r["id"]: {"person": r["person"] if r["person"] not in NO_PERSON_VALUES else None,
                                   "meta": {k: r[k] for k in keys if r[k]},
                                   "segments": [f"g{i}" for i in range(len(segs)) if int(r[f"g{i}"])]} for r in rows}}


COLLECTORS = {"coverage": coverage, "summary": summary, "dims": dims, "failures": failures, "failureTops": failure_tops,
              "errorMeta": error_meta, "slowRequests": slow_requests, "pages": pages, "pageViews": page_views, "clicks": clicks, "events": events,
              "vitals": vitals, "features": features, "frictions": frictions, "featureUsage": feature_usage,
              "retention": retention, "journeyPeople": journey_people}
