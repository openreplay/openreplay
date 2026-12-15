"""Evidence modules: exact measurements over every matched session, read-only SQL.

Each module answers one kind of question (traffic, speed, interaction, reliability,
adoption, paths, flow) and returns compact JSON: top rows with counts, shares and
medians, never estimates. Report types (scripts/report_types.py) pick the modules.
A module that fails returns {"error": "..."} so the rest of the audit still runs.

Session ids come from our own population query and are inlined as integers, so a
scope of tens of thousands of sessions does not hit URL length limits.
"""
import re
import statistics
from collections import Counter, defaultdict
from urllib.parse import urlparse

from . import db
from .collect import NOISE_ERRORS, SELECTOR, clip, norm_path, pct, tracker_has

# Google's Web Vitals thresholds: (good up to, poor above)
THRESH = {"lcp": (2500, 4000), "fcp": (1800, 3000), "ttfb": (800, 1800), "inp": (200, 500), "cls": (0.1, 0.25)}
VITAL_CAP = {"lcp": 60000, "fcp": 60000, "ttfb": 30000, "inp": 20000, "cls": 5}
LEAVE_AFTER_LOAD = 30      # seconds: a load followed by the end of the session within this counts as leaving
LEAVE_AFTER_FAILURE = 60
TOP = 12

ID_RE = "[0-9]+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,}"


def norm_sql(expr):
    """ClickHouse twin of collect.norm_path: ids in a path become :id (two passes for adjacent ids)."""
    once = f"replaceRegexpAll({expr}, '/({ID_RE})(/|$)', '/:id\\\\2')"
    return f"replaceRegexpAll({once}, '/({ID_RE})(/|$)', '/:id\\\\2')"


def page_regex(patterns):
    """'/:id/session/:id' -> one path segment per :id; a trailing * means 'starts with', a leading *
    'ends with', both 'contains' (the shapes the API derives from is/startsWith/endsWith/contains)."""
    parts = []
    for p in patterns:
        head, tail = p.startswith("*"), p.endswith("*")
        rx = re.escape(p.strip("*")).replace(":id", "[^/]+")
        parts.append(("" if head else "^") + rx + ("" if tail else "/?$"))
    return "|".join(f"(?:{x})" for x in parts)


def sql_list(values):
    return db.Literal("[" + ",".join("'" + str(v).replace("\\", "\\\\").replace("'", "\\'") + "'" for v in values) + "]")


def matcher(m, params, key):
    """{"events": [...], "pages": [...], "clicks": [...]} -> a condition on product_analytics.events."""
    conds = []
    if m.get("events"):
        params[key + "e"] = sql_list(m["events"])
        conds.append(f"`$event_name` IN {{{key}e:Array(String)}}")
    if m.get("pages"):
        params[key + "p"] = page_regex(m["pages"])
        conds.append(f"(`$event_name` = 'LOCATION' AND match(toString(`$properties`.url_path), {{{key}p:String}}))")
    if m.get("clicks"):
        params[key + "c"] = sql_list(m["clicks"])
        conds.append(f"(`$event_name` = 'CLICK' AND toString(`$properties`.label) IN {{{key}c:Array(String)}})")
    return "(" + " OR ".join(conds) + ")" if conds else "0"


def matcher_events(ms):
    names = {"LOCATION"} if any(m.get("pages") for m in ms) else set()
    if any(m.get("clicks") for m in ms):
        names.add("CLICK")
    for m in ms:
        names.update(m.get("events") or [])
    return "(" + (sql_list(sorted(names))[1:-1] or "''") + ")"


def med(v):
    return round(statistics.median(v)) if v else None


def p75(v):
    s = sorted(v)
    return s[int(0.75 * (len(s) - 1))] if s else None


class Ctx:
    def __init__(self, pid, start, end, rows, inputs, shared=None):
        self.pid, self.start, self.end, self.rows, self.inputs = int(pid), int(start), int(end), rows, inputs or {}
        self.by_id = {r["id"]: r for r in rows}
        self.ids_sql = "(" + (",".join(str(int(r["id"])) for r in rows) or "0") + ")"
        self.shared = shared if shared is not None else {}
        self.focus = page_regex(self.inputs["pages"]) if self.inputs.get("pages") else None

    def where(self):
        return (f"project_id = {self.pid} AND created_at >= toDateTime({self.start}) "
                f"AND created_at < toDateTime({self.end}) + INTERVAL 1 DAY AND session_id IN {self.ids_sql}")

    def ch(self, sql, params=None, timeout=240):
        return db.ch(sql, params or {}, timeout=timeout)

    def end_of(self, sid):
        r = self.by_id.get(sid)
        return int(r["ts"]) + int(r["duration"] or 0) / 1000 if r else None


# ------------------------------------------------------------------ traffic

SEARCH = ("google.", "bing.com", "duckduckgo.", "yahoo.", "yandex.", "baidu.", "ecosia.", "search.brave")
TOOLS = ("atlassian.net", "jira", "github.com", "gitlab", "bitbucket.org", "dev.azure.com", "visualstudio.com",
         "linear.app", "trello.com", "asana.com", "monday.com", "clickup.com", "notion.so", "zendesk", "intercom",
         "freshdesk", "sentry.io", "app.slack", "youtrack")
CHAT = ("slack.com", "teams.", ".microsoft", "mail.google", "outlook.", "discord", "whatsapp", "telegram")
SOCIAL = ("linkedin.", "twitter.com", "x.com", "t.co", "facebook.", "reddit.", "youtube.", "news.ycombinator", "producthunt")


def source_group(host, utm, app_hosts):
    if utm:
        return "Campaign (UTM tagged)"
    if not host:
        return "Direct or unknown"
    if host in app_hosts:
        return "Same site (new tab or reload)"
    for group, keys in (("Search", SEARCH), ("Tickets and dev tools", TOOLS), ("Chat and email", CHAT), ("Social", SOCIAL)):
        if any(k in host for k in keys):
            return group
    return "Other websites"


def traffic(c):
    rows = c.rows
    n = len(rows)
    meta = {r["id"]: r for r in c.ch(f"""
        SELECT toString(session_id) AS id, any(ifNull(referrer, '')) AS ref, any(ifNull(utm_source, '')) AS us,
               any(ifNull(utm_medium, '')) AS um, any(ifNull(utm_campaign, '')) AS uc
        FROM experimental.sessions
        WHERE project_id = {c.pid} AND datetime >= toDateTime({c.start}) AND datetime < toDateTime({c.end})
          AND session_id IN {c.ids_sql}
        GROUP BY session_id""")}
    pages = {r["id"]: r for r in c.ch(f"""
        SELECT toString(session_id) AS id, argMin(toString(`$properties`.url_path), created_at) AS entry,
               argMax(toString(`$properties`.url_path), created_at) AS exit, any(toString(`$properties`.url_host)) AS host
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'LOCATION'
        GROUP BY session_id""")}
    hosts = Counter(p["host"] for p in pages.values() if p["host"])
    app_hosts = {h for h, k in hosts.items() if k >= max(3, 0.05 * n)}
    per = []
    for r in rows:
        m, p = meta.get(r["id"], {}), pages.get(r["id"], {})
        ref_host = (urlparse(m.get("ref") or "").hostname or "").lower()
        per.append({"id": r["id"], "src": source_group(ref_host, m.get("us"), app_hosts), "host": ref_host,
                    "utm": (m.get("us"), m.get("um"), m.get("uc")) if m.get("us") else None,
                    "entry": norm_path(p["entry"]) if p.get("entry") else None,
                    "exit": norm_path(p["exit"]) if p.get("exit") else None,
                    "one": int(r["pages"] or 0) <= 1, "dur": int(r["duration"] or 0) / 1000,
                    "err": tracker_has(r, "error_encountered")})
    c.shared["entry"] = {x["id"]: x["entry"] for x in per}
    c.shared["exit"] = {x["id"]: x["exit"] for x in per}

    def group_stats(xs):
        return {"sessions": len(xs), "pct": pct(len(xs), n), "onePagePct": pct(sum(x["one"] for x in xs), len(xs)),
                "medianDurationSec": med([x["dur"] for x in xs]), "errorPct": pct(sum(x["err"] for x in xs), len(xs))}

    by_src = defaultdict(list)
    for x in per:
        by_src[x["src"]].append(x)
    sources = []
    for s, xs in sorted(by_src.items(), key=lambda kv: -len(kv[1])):
        ex = [h for h, _ in Counter(x["host"] for x in xs if x["host"]).most_common(3)] if s not in (
            "Direct or unknown", "Same site (new tab or reload)") else []
        sources.append({"source": s, **group_stats(xs), "examples": ex})
    camp = defaultdict(list)
    for x in per:
        if x["utm"]:
            camp[x["utm"]].append(x)
    campaigns = [{"source": k[0], "medium": k[1], "campaign": k[2], **group_stats(xs)}
                 for k, xs in sorted(camp.items(), key=lambda kv: -len(kv[1]))[:8]]
    by_entry = defaultdict(list)
    for x in per:
        if x["entry"]:
            by_entry[x["entry"]].append(x)
    entry = [{"page": k, **group_stats(xs)} for k, xs in sorted(by_entry.items(), key=lambda kv: -len(kv[1]))[:8]]
    exits = Counter(x["exit"] for x in per if x["exit"])
    uids = Counter(r["uid"] for r in rows if r["uid"])
    returning = sum(1 for v in uids.values() if v >= 2)
    return {
        "sessions": n, "identifiedUsers": len(uids), "returningUsers": returning, "returningPct": pct(returning, len(uids)),
        "sessionsPerUserMedian": med(list(uids.values())), "onePagePct": pct(sum(x["one"] for x in per), n),
        "medianDurationSec": med([x["dur"] for x in per]), "appHosts": sorted(app_hosts),
        "sources": sources, "campaigns": campaigns, "utmSessions": sum(1 for x in per if x["utm"]),
        "entryPages": entry,
        "exitPages": [{"page": k, "sessions": v, "pct": pct(v, n)} for k, v in exits.most_common(8)],
    }


# ------------------------------------------------------------------ speed

def rate(vals, metric):
    good, poor = THRESH[metric]
    if not vals:
        return None
    return {"n": len(vals), "median": round(statistics.median(vals), 3 if metric == "cls" else None),
            "p75": round(p75(vals), 3 if metric == "cls" else None),
            "goodPct": pct(sum(1 for v in vals if v <= good), len(vals)), "poorPct": pct(sum(1 for v in vals if v > poor), len(vals))}


def speed(c):
    params = {}
    focus = ""
    if c.focus:
        params["fx"] = c.focus
        focus = "AND match(toString(`$properties`.url_path), {fx:String})"
    rows = c.ch(f"""
        SELECT toString(session_id) AS id, toUnixTimestamp(created_at) AS t, toString(`$properties`.url_path) AS path,
               toFloat64OrZero(toString(`$properties`.lcp)) AS lcp,
               toFloat64OrZero(toString(`$properties`.first_contentful_paint_time)) AS fcp,
               toFloat64OrZero(toString(`$properties`.ttfb)) AS ttfb, toFloat64OrZero(toString(`$properties`.inp)) AS inp,
               toString(`$properties`.cls) AS cls
        FROM product_analytics.events
        WHERE {c.where()} AND `$event_name` = 'LOCATION' {focus} AND (lcp > 0 OR fcp > 0 OR ttfb > 0 OR inp > 0)
        LIMIT 300000""", params)
    loads = []
    for r in rows:
        v = {"lcp": float(r["lcp"]), "fcp": float(r["fcp"]), "ttfb": float(r["ttfb"]), "inp": float(r["inp"])}
        try:
            v["cls"] = float(r["cls"]) if r["cls"] not in ("", None) else None
        except ValueError:
            v["cls"] = None
        for k in list(v):
            if v[k] is not None and (v[k] <= 0 and k != "cls" or v[k] > VITAL_CAP[k] or v[k] < 0):
                v[k] = None
        loads.append({"id": r["id"], "t": int(r["t"]), "page": norm_path(r["path"]), **v})

    def block(ls):
        return {k: rate([l[k] for l in ls if l[k] is not None], k) for k in THRESH}

    by_page = defaultdict(list)
    for l in loads:
        by_page[l["page"]].append(l)
    pages = []
    for page, ls in by_page.items():
        if len(ls) < 10:
            continue
        b = block(ls)
        slow = sum(1 for l in ls if (l["lcp"] or 0) > THRESH["lcp"][1] or (l["fcp"] or 0) > THRESH["fcp"][1])
        pages.append({"page": page, "loads": len(ls), "sessions": len({l["id"] for l in ls}), "slowLoads": slow,
                      "slowPct": pct(slow, len(ls)), **b})
    pages.sort(key=lambda p: (-p["slowLoads"], -p["loads"]))

    left = {}
    for cls_name, test in (("good", lambda v: v <= THRESH["lcp"][0]),
                           ("needsWork", lambda v: THRESH["lcp"][0] < v <= THRESH["lcp"][1]),
                           ("poor", lambda v: v > THRESH["lcp"][1])):
        ls = [l for l in loads if l["lcp"] is not None and test(l["lcp"])]
        gone = 0
        for l in ls:
            end = c.end_of(l["id"])
            if end is not None and 0 <= end - l["t"] <= LEAVE_AFTER_LOAD:
                gone += 1
        left[cls_name] = {"loads": len(ls), "leftSessions": gone, "leftPct": pct(gone, len(ls))}

    dev = defaultdict(list)
    for l in loads:
        r = c.by_id.get(l["id"])
        if r and l["lcp"] is not None:
            dev[r["device"] or "unknown"].append(l["lcp"])
    by_device = [{"device": d, "loads": len(v), "lcpMedian": round(statistics.median(v)),
                  "lcpPoorPct": pct(sum(1 for x in v if x > THRESH["lcp"][1]), len(v))}
                 for d, v in sorted(dev.items(), key=lambda kv: -len(kv[1])) if len(v) >= 10]

    perf = c.ch(f"""
        SELECT {norm_sql("toString(`$properties`.url_path)")} AS page, count() AS n, uniqExact(session_id) AS s,
               round(avg(toFloat64OrZero(toString(`$properties`.avg_cpu))), 1) AS cpu,
               round(avg(toFloat64OrZero(toString(`$properties`.avg_fps))), 1) AS fps,
               round(avg(toFloat64OrZero(toString(`$properties`.min_fps))), 1) AS fps_min,
               round(max(toFloat64OrZero(toString(`$properties`.max_used_js_heap_size))) / 1048576) AS heap_mb
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'PERFORMANCE' {focus}
        GROUP BY page HAVING s >= 10 ORDER BY cpu DESC LIMIT 10""", params)
    issue = Counter(t for r in c.rows for t in set(r["issue_types"]) if t in ("cpu", "memory"))
    return {
        "loads": len(loads), "sessionsWithTimings": len({l["id"] for l in loads}), "overall": block(loads),
        "pages": pages[:TOP], "leftAfterLoad": left, "leaveWindowSec": LEAVE_AFTER_LOAD, "byDevice": by_device,
        "heavyPages": [{"page": p["page"], "sessions": int(p["s"]), "avgCpuPct": float(p["cpu"]), "avgFps": float(p["fps"]),
                        "minFps": float(p["fps_min"]), "maxHeapMb": int(float(p["heap_mb"]))} for p in perf],
        "cpuIssueSessions": issue.get("cpu", 0), "memoryIssueSessions": issue.get("memory", 0),
        "cpuIssuePct": pct(issue.get("cpu", 0), len(c.rows)), "memoryIssuePct": pct(issue.get("memory", 0), len(c.rows)),
        "thresholds": THRESH, "focusPages": c.inputs.get("pages") or [],
    }


# ------------------------------------------------------------------ interaction

def interaction(c):
    params, focus, ifocus = {}, "", ""
    if c.focus:
        params["fx"] = c.focus
        focus = "AND match(toString(`$properties`.url_path), {fx:String})"
        ifocus = "AND match(path(toString(`$current_url`)), {fx:String})"
    clicks = c.ch(f"""
        SELECT label, count() AS n, uniqExact(session_id) AS s, countIf(h > 0) AS hn,
               quantileExactIf(0.5)(h, h > 0) AS hmed, quantileExactIf(0.75)(h, h > 0) AS hp75, topK(1)(page)[1] AS page
        FROM (SELECT session_id, toString(`$properties`.label) AS label,
                     toUInt32OrZero(toString(`$properties`.hesitation_time)) AS h,
                     {norm_sql("toString(`$properties`.url_path)")} AS page
              FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'CLICK' {focus})
        GROUP BY label ORDER BY s DESC LIMIT 600""", params)
    base = c.ch(f"""
        SELECT count() AS n, uniqExact(session_id) AS s,
               quantileExactIf(0.5)(toUInt32OrZero(toString(`$properties`.hesitation_time)),
                                    toUInt32OrZero(toString(`$properties`.hesitation_time)) > 0) AS hmed
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'CLICK' {focus}""", params)[0]
    issues = c.ch(f"""
        SELECT toString(`$properties`.context_string) AS ctx, toString(issue_type) AS it, uniqExact(session_id) AS s,
               count() AS n, topK(1)({norm_sql("path(toString(`$current_url`))")})[1] AS page
        FROM product_analytics.events
        WHERE {c.where()} AND `$event_name` = 'ISSUE' AND issue_type IN ('dead_click', 'click_rage', 'mouse_thrashing') {ifocus}
        GROUP BY ctx, it""", params)
    hit = c.ch(f"""
        SELECT uniqExactIf(session_id, issue_type = 'dead_click') AS dead, uniqExactIf(session_id, issue_type = 'click_rage') AS rage
        FROM product_analytics.events
        WHERE {c.where()} AND `$event_name` = 'ISSUE' AND issue_type IN ('dead_click', 'click_rage') {ifocus}""", params)[0]
    total = int(base["n"]) or 1
    readable = lambda l: l and not SELECTOR.search(l)
    ctl = {}
    for r in clicks:
        if readable(r["label"]):
            ctl[r["label"]] = {"label": clip(r["label"], 60), "page": r["page"], "sessions": int(r["s"]), "clicks": int(r["n"]),
                               "hesitationMs": int(r["hmed"]) if int(r["hn"]) >= 5 else None,
                               "hesitationP75Ms": int(r["hp75"]) if int(r["hn"]) >= 5 else None,
                               "deadSessions": 0, "rageSessions": 0}
    unlabelled = sum(int(r["n"]) for r in clicks if not readable(r["label"]))
    thrash = []
    for r in issues:
        if r["it"] == "mouse_thrashing":
            thrash.append({"page": r["page"] or norm_path(urlparse(r["ctx"]).path), "sessions": int(r["s"])})
            continue
        if not readable(r["ctx"]):
            continue
        x = ctl.setdefault(r["ctx"], {"label": clip(r["ctx"], 60), "page": r["page"], "sessions": 0, "clicks": 0,
                                      "hesitationMs": None, "hesitationP75Ms": None, "deadSessions": 0, "rageSessions": 0})
        x["deadSessions" if r["it"] == "dead_click" else "rageSessions"] += int(r["s"])
    for x in ctl.values():
        x["problemSessions"] = x["deadSessions"] + x["rageSessions"]
        x["problemPct"] = pct(x["problemSessions"], x["sessions"]) if x["sessions"] else None
    problems = sorted((x for x in ctl.values() if x["problemSessions"] >= 3), key=lambda x: -x["problemSessions"])[:TOP]
    slow = sorted((x for x in ctl.values() if x["hesitationMs"] and x["sessions"] >= 15),
                  key=lambda x: -x["hesitationMs"])[:TOP]
    agg = Counter()
    for t in thrash:
        agg[t["page"]] += t["sessions"]

    fields = c.ch(f"""
        SELECT toString(`$properties`.label) AS label, uniqExact(session_id) AS s, count() AS n
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'INPUT' {focus}
        GROUP BY label ORDER BY s DESC LIMIT 60""", params)
    last = c.ch(f"""
        SELECT toString(session_id) AS id, argMaxIf(toString(`$properties`.label), created_at, `$event_name` = 'INPUT') AS label,
               toUnixTimestamp(maxIf(created_at, `$event_name` = 'INPUT')) AS t_in,
               toUnixTimestamp(maxIf(created_at, `$event_name` = 'LOCATION')) AS t_page
        FROM product_analytics.events
        WHERE {c.where()} AND (`$event_name` = 'LOCATION' OR (`$event_name` = 'INPUT' {focus}))
        GROUP BY session_id HAVING countIf(`$event_name` = 'INPUT') > 0""", params)
    left = Counter()
    for r in last:
        end = c.end_of(r["id"])
        if end is not None and end - int(r["t_in"]) <= LEAVE_AFTER_FAILURE and int(r["t_page"]) <= int(r["t_in"]):
            left[r["label"]] += 1
    flist = [{"label": clip(r["label"], 60), "sessions": int(r["s"]), "leftAfterSessions": left.get(r["label"], 0),
              "leftAfterPct": pct(left.get(r["label"], 0), int(r["s"]))}
             for r in fields if readable(r["label"]) and int(r["s"]) >= 3][:TOP]
    return {
        "clicks": int(base["n"]), "clickSessions": int(base["s"]), "hesitationMedianMs": int(base["hmed"] or 0),
        "unlabelledClickPct": pct(unlabelled, total),
        "problemControls": problems, "slowControls": slow, "fields": flist,
        "inputSessions": len(last), "leaveWindowSec": LEAVE_AFTER_FAILURE,
        "thrashing": [{"page": p, "sessions": s} for p, s in agg.most_common(6)],
        "deadClickSessions": int(hit["dead"]), "rageClickSessions": int(hit["rage"]),  # on the focus pages when set
        "focusPages": c.inputs.get("pages") or [],
    }


# ------------------------------------------------------------------ reliability

def reliability(c):
    reqs = c.ch(f"""
        SELECT toString(session_id) AS id, toString(`$properties`.method) AS m, toString(`$properties`.url_path) AS p,
               toUInt16OrZero(toString(`$properties`.status)) AS st, count() AS n, toUnixTimestamp(min(created_at)) AS t
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'REQUEST' AND st >= 400
        GROUP BY id, m, p, st LIMIT 400000""")
    errs = c.ch(f"""
        SELECT toString(session_id) AS id, toString(`$properties`.name) AS nm, substring(toString(`$properties`.message), 1, 200) AS msg,
               count() AS n, toUnixTimestamp(min(created_at)) AS t
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'ERROR'
          AND NOT startsWith(toString(`$properties`.message), 'ResizeObserver loop')
        GROUP BY id, nm, msg LIMIT 400000""")
    crashes = c.ch(f"""
        SELECT toString(session_id) AS id, count() AS n, toUnixTimestamp(min(created_at)) AS t
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'ISSUE' AND issue_type IN ('app_crash', 'crash')
        GROUP BY id""")
    groups = defaultdict(lambda: {"sessions": {}, "events": 0})
    for r in reqs:
        st = int(r["st"])
        key = ("request", f"Failed request: {r['m'] or 'GET'} {norm_path(r['p'])} ({st})", "5xx" if st >= 500 else "4xx")
        g = groups[key]
        g["events"] += int(r["n"])
        prev = g["sessions"].get(r["id"])
        g["sessions"][r["id"]] = (min(prev[0], int(r["t"])) if prev else int(r["t"]), (prev[1] if prev else 0) + int(r["n"]))
    for r in errs:
        msg = (r["msg"] or "").strip()
        if any(msg.startswith(x) for x in NOISE_ERRORS):
            continue
        text = msg if msg not in ("", "{}", "[object Object]") else f"{r['nm'] or 'Error'} without a readable message"
        key = ("error", "JavaScript error: " + clip(re.sub(r"\d{3,}", "N", text), 90), "js")
        g = groups[key]
        g["events"] += int(r["n"])
        prev = g["sessions"].get(r["id"])
        g["sessions"][r["id"]] = (min(prev[0], int(r["t"])) if prev else int(r["t"]), (prev[1] if prev else 0) + int(r["n"]))
    for r in crashes:
        g = groups[("crash", "Crash", "crash")]
        g["events"] += int(r["n"])
        g["sessions"][r["id"]] = (int(r["t"]), int(r["n"]))
    n = len(c.rows)
    hit_any = set()
    failures = []
    for (kind, name, cls), g in groups.items():
        sess = g["sessions"]
        hit_any.update(sess)
        users = {c.by_id[s]["uid"] for s in sess if s in c.by_id and c.by_id[s]["uid"]}
        left = 0
        for sid, (t, _) in sess.items():
            end = c.end_of(sid)
            if end is not None and 0 <= end - t <= LEAVE_AFTER_FAILURE:
                left += 1
        failures.append({"kind": kind, "class": cls, "name": name, "sessions": len(sess), "pct": pct(len(sess), n),
                         "users": len(users), "events": g["events"],
                         "repeatPct": pct(sum(1 for _, k in sess.values() if k >= 2), len(sess)),
                         "leftWithinPct": pct(left, len(sess))})
    failures.sort(key=lambda f: (-f["sessions"], f["name"]))
    clean = [r for r in c.rows if r["id"] not in hit_any and int(r["duration"] or 0) > 0]
    baseline = round(100 * sum(min(1.0, LEAVE_AFTER_FAILURE * 1000 / int(r["duration"])) for r in clean) / len(clean), 1) if clean else None
    kinds = defaultdict(set)
    for (kind, _, cls), g in groups.items():
        kinds[cls].update(g["sessions"])
    return {
        "sessions": n, "affectedSessions": len(hit_any), "affectedPct": pct(len(hit_any), n),
        "sessions4xxPct": pct(len(kinds["4xx"]), n), "sessions5xxPct": pct(len(kinds["5xx"]), n),
        "jsErrorPct": pct(len(kinds["js"]), n), "crashPct": pct(len(kinds["crash"]), n),
        "distinctFailures": len(failures), "failures": failures[:15],
        "mostLeft": sorted([f for f in failures if f["sessions"] >= 10], key=lambda f: -f["leftWithinPct"])[:5],
        "leaveWindowSec": LEAVE_AFTER_FAILURE, "leaveBaselinePct": baseline,
    }


# ------------------------------------------------------------------ adoption

def auto_features(c):
    """Without a feature list: product events plus the product's main page areas."""
    ev = c.ch(f"""
        SELECT `$event_name` AS e, uniqExact(session_id) AS s FROM product_analytics.events
        WHERE {c.where()} AND `$event_name` NOT IN ('LOCATION', 'CLICK', 'INPUT', 'REQUEST', 'ISSUE', 'ERROR', 'PERFORMANCE',
                                                  'TAG_TRIGGER', 'INCIDENT')
        GROUP BY e ORDER BY s DESC LIMIT 8""")
    pg = c.ch(f"""
        SELECT {norm_sql("toString(`$properties`.url_path)")} AS page, uniqExact(session_id) AS s
        FROM product_analytics.events WHERE {c.where()} AND `$event_name` = 'LOCATION'
        GROUP BY page ORDER BY s DESC LIMIT 60""")
    areas = Counter()
    for r in pg:
        segs = [x for x in r["page"].split("/") if x and x != ":id"]
        if segs:
            areas["/".join(r["page"].split("/")[:r["page"].split("/").index(segs[0]) + 1])] += int(r["s"])
    feats = [{"name": r["e"].replace("_", " "), "events": [r["e"]]} for r in ev]
    feats += [{"name": a.rsplit("/", 1)[-1].replace("-", " ").capitalize() + " pages", "pages": [a + "*"]}
              for a, _ in areas.most_common(10)]
    return feats[:14]


def breakdown_values(c):
    b = c.inputs.get("breakdown") or {}
    field = b.get("field", "")
    if not re.fullmatch(r"metadata_(?:[1-9]|10)|user_country|user_device_type|user_browser", field):
        return None, {}
    rows = c.ch(f"""
        SELECT toString(session_id) AS id, toString(any(ifNull({field}, ''))) AS v FROM experimental.sessions
        WHERE project_id = {c.pid} AND datetime >= toDateTime({c.start}) AND datetime < toDateTime({c.end})
          AND session_id IN {c.ids_sql} GROUP BY session_id""")
    return b.get("label") or field, {r["id"]: r["v"] or "(not set)" for r in rows}


def adoption(c):
    feats = c.inputs.get("features") or c.shared.get("autoFeatures") or auto_features(c)
    c.shared["autoFeatures"] = feats
    params = {}
    conds = [matcher(f, params, f"f{i}") for i, f in enumerate(feats)]
    rows = c.ch(f"""
        SELECT id, f, count() AS n, toUnixTimestamp(min(created_at)) AS t FROM (
            SELECT toString(session_id) AS id, created_at,
                   arrayJoin(arrayFilter((i, x) -> x, range({len(feats)}), [{', '.join(conds)}])) AS f
            FROM product_analytics.events
            WHERE {c.where()} AND `$event_name` IN {matcher_events(feats)})
        GROUP BY id, f""", params)
    label, groups = breakdown_values(c)
    uid = {r["id"]: r["uid"] for r in c.rows}
    users_all = {u for u in uid.values() if u}
    group_users = defaultdict(set)
    for sid, g in groups.items():
        if uid.get(sid):
            group_users[g].add(uid[sid])
    per = defaultdict(lambda: {"sessions": {}, "users": Counter()})
    for r in rows:
        x = per[int(r["f"])]
        x["sessions"][r["id"]] = (int(r["n"]), int(r["t"]))
        if uid.get(r["id"]):
            x["users"][uid[r["id"]]] += 1
    n = len(c.rows)
    out, any_users = [], set()
    for i, f in enumerate(feats):
        x = per.get(i, {"sessions": {}, "users": Counter()})
        us = x["users"]
        any_users.update(us)
        first = []
        for sid, (_, t) in x["sessions"].items():
            r = c.by_id.get(sid)
            if r:
                first.append(max(0, t - int(r["ts"])))
        row = {"name": f["name"], "sessions": len(x["sessions"]), "sessionsPct": pct(len(x["sessions"]), n),
               "users": len(us), "usersPct": pct(len(us), len(users_all)),
               "repeatUsers": sum(1 for v in us.values() if v >= 2), "repeatPct": pct(sum(1 for v in us.values() if v >= 2), len(us)),
               "medianUsesPerSession": med([k for k, _ in x["sessions"].values()]), "medianFirstUseSec": med(first)}
        if groups:
            row["byGroup"] = {g: pct(len(set(us) & group_users[g]), len(group_users[g])) for g in sorted(group_users)}
        out.append(row)
    out.sort(key=lambda r: -r["users"])
    return {"features": out, "identifiedUsers": len(users_all), "sessions": n,
            "usersWithNoneOfThese": len(users_all - any_users), "usersWithNonePct": pct(len(users_all - any_users), len(users_all)),
            "breakdown": label, "groups": [{"value": g, "users": len(u)} for g, u in sorted(group_users.items(), key=lambda kv: -len(kv[1]))],
            "featuresFrom": "audit definition" if c.inputs.get("features") else "product events and main page areas"}


# ------------------------------------------------------------------ paths

STEP_SQL = ("multiIf(`$event_name` = 'LOCATION', concat('Open ', " + norm_sql("toString(`$properties`.url_path)") + "), "
            "`$event_name` = 'CLICK', concat('Click \\'', toString(`$properties`.label), '\\''), `$event_name`)")
NOT_STEPS = "('REQUEST', 'ERROR', 'ISSUE', 'PERFORMANCE', 'TAG_TRIGGER', 'INCIDENT', 'INPUT')"


def step_name(s):
    if s.startswith("Click '") and SELECTOR.search(s[7:-1]):
        return "Click an unlabelled element"
    return clip(s, 70)


def paths(c):
    goal = c.inputs.get("goal") or {}
    params = {}
    gcond = matcher(goal, params, "g")
    reached = {r["id"]: int(r["t"]) for r in c.ch(f"""
        SELECT toString(session_id) AS id, toUnixTimestamp(min(created_at)) AS t FROM product_analytics.events
        WHERE {c.where()} AND {gcond} GROUP BY session_id""", params)}
    n, g = len(c.rows), len(reached)
    lift = c.ch(f"""
        SELECT step, uniqExact(id) AS s, uniqExactIf(id, toUnixTimestamp(gt) > 0 AND ts < gt) AS before,
               uniqExactIf(id, toUnixTimestamp(gt) = 0) AS non
        FROM (SELECT session_id AS id, created_at AS ts, {STEP_SQL} AS step FROM product_analytics.events
              WHERE {c.where()} AND `$event_name` NOT IN {NOT_STEPS}) AS e
        LEFT JOIN (SELECT session_id AS id, min(created_at) AS gt FROM product_analytics.events
                   WHERE {c.where()} AND {gcond} GROUP BY session_id) AS gg USING id
        GROUP BY step ORDER BY s DESC LIMIT 500""", params)
    steps = defaultdict(lambda: [0, 0])
    for r in lift:
        name = step_name(r["step"])
        if name == "Click an unlabelled element":
            continue
        steps[name][0] = max(steps[name][0], int(r["before"]))
        steps[name][1] = max(steps[name][1], int(r["non"]))
    rows = []
    for name, (b, nn) in steps.items():
        bp, np_ = pct(b, g), pct(nn, n - g)
        if b + nn >= max(10, 0.02 * n):
            rows.append({"step": name, "reachedBeforeGoalPct": bp, "notReachedPct": np_, "liftPoints": round(bp - np_, 1),
                         "reachedSessions": b, "notReachedSessions": nn})
    last = c.ch(f"""
        SELECT toString(id) AS id, arraySlice(arrayMap(x -> x.2, arraySort(groupArray((ts, step)))), -3) AS last3
        FROM (SELECT session_id AS id, created_at AS ts, {STEP_SQL} AS step FROM product_analytics.events
              WHERE {c.where()} AND `$event_name` NOT IN {NOT_STEPS}
                AND session_id NOT IN (SELECT session_id FROM product_analytics.events WHERE {c.where()} AND {gcond}))
        GROUP BY id""", params)
    last_step, last_seq = Counter(), Counter()
    for r in last:
        seq = [step_name(s) for s in r["last3"]]
        if seq:
            last_step[seq[-1]] += 1
            last_seq[" → ".join(seq)] += 1
    entry = c.shared.get("entry") or {}
    by_entry = defaultdict(list)
    for r in c.rows:
        if entry.get(r["id"]):
            by_entry[entry[r["id"]]].append(r["id"] in reached)
    dev = defaultdict(list)
    for r in c.rows:
        dev[r["device"] or "unknown"].append(r["id"] in reached)
    ttg = [t - int(c.by_id[sid]["ts"]) for sid, t in reached.items() if sid in c.by_id]
    nonreach = n - g
    return {
        "goal": goal.get("name", "the goal"), "sessions": n, "reached": g, "reachedPct": pct(g, n),
        "medianSecToGoal": med([max(0, x) for x in ttg]),
        "doBeforeGoal": sorted([r for r in rows if r["liftPoints"] > 0], key=lambda r: -r["liftPoints"])[:8],
        "moreCommonWithout": sorted([r for r in rows if r["liftPoints"] < 0], key=lambda r: r["liftPoints"])[:6],
        "lastStepWithoutGoal": [{"step": s, "sessions": k, "pct": pct(k, nonreach)} for s, k in last_step.most_common(8)],
        "lastThreeWithoutGoal": [{"steps": s, "sessions": k} for s, k in last_seq.most_common(5)],
        "byEntry": [{"page": p, "sessions": len(v), "reachedPct": pct(sum(v), len(v))}
                    for p, v in sorted(by_entry.items(), key=lambda kv: -len(kv[1]))[:8]],
        "byDevice": [{"device": d, "sessions": len(v), "reachedPct": pct(sum(v), len(v))}
                     for d, v in sorted(dev.items(), key=lambda kv: -len(kv[1])) if len(v) >= 20],
    }


# ------------------------------------------------------------------ flow (steps set by the user)

def flow(c):
    steps = c.inputs.get("steps") or []
    params = {}
    conds = [matcher(s.get("match") or {}, params, f"s{i}") for i, s in enumerate(steps)]
    rows = c.ch(f"""
        -- the earliest distinct times per (session, step): groupArray(N) would keep an arbitrary N in
        -- read order, and in-order matching below needs the first time after the previous step
        SELECT id, k, arraySlice(arraySort(groupUniqArray(t)), 1, 1000) AS ts FROM (
            SELECT toString(session_id) AS id, toUnixTimestamp(created_at) AS t,
                   arrayJoin(arrayFilter((i, x) -> x, range({len(steps)}), [{', '.join(conds)}])) AS k
            FROM product_analytics.events
            WHERE {c.where()} AND `$event_name` IN {matcher_events([s.get("match") or {} for s in steps])})
        GROUP BY id, k""", params)
    times = defaultdict(dict)
    for r in rows:
        times[r["id"]][int(r["k"])] = [int(x) for x in r["ts"]]
    reached = [[] for _ in steps]
    gaps = [[] for _ in steps]
    stopped_at = defaultdict(list)
    for sid, tm in times.items():
        prev = None
        for j in range(len(steps)):
            cand = [t for t in tm.get(j, []) if prev is None or t >= prev]
            if not cand:
                if j:
                    stopped_at[j - 1].append(sid)
                break
            reached[j].append(sid)
            if prev is not None:
                gaps[j - 1].append(cand[0] - prev)
            prev = cand[0]
    exit_page = c.shared.get("exit") or {}
    base = len(reached[0])
    out = []
    for j, s in enumerate(steps):
        k = len(reached[j])
        nxt = len(reached[j + 1]) if j + 1 < len(steps) else None
        lost = Counter(exit_page.get(sid) for sid in stopped_at.get(j, []) if exit_page.get(sid))
        out.append({"label": s.get("label", f"Step {j + 1}"), "sessions": k, "pctOfFirst": pct(k, base),
                    "pctOfMatched": pct(k, len(c.rows)), "dropSessions": (k - nxt) if nxt is not None else 0,
                    "dropPct": pct(k - nxt, k) if nxt is not None else 0.0,
                    "medianSecToNext": med(gaps[j]) if j + 1 < len(steps) else None,
                    "lastPagesOfLeavers": [{"page": p, "sessions": v} for p, v in lost.most_common(3)]})
    dev = defaultdict(lambda: [0, 0])
    first, final = set(reached[0]), set(reached[-1]) if steps else set()
    for sid in first:
        r = c.by_id.get(sid)
        if r:
            d = dev[r["device"] or "unknown"]
            d[0] += 1
            d[1] += sid in final
    return {"name": c.inputs.get("flowName") or "Flow", "steps": out, "sessions": len(c.rows), "started": base,
            "finished": len(reached[-1]) if steps else 0, "finishedPct": pct(len(reached[-1]), base) if steps else 0.0,
            "byDevice": [{"device": d, "started": v[0], "finishedPct": pct(v[1], v[0])} for d, v in dev.items() if v[0] >= 10]}


MODULES = {"traffic": traffic, "speed": speed, "interaction": interaction, "reliability": reliability,
           "adoption": adoption, "paths": paths, "flow": flow}
RUN_ORDER = ["traffic", "flow", "speed", "interaction", "reliability", "adoption", "paths"]  # traffic first: others reuse entry/exit pages


def run(names, ctx, log=print):
    out = {}
    for name in sorted(set(names), key=RUN_ORDER.index):
        try:
            out[name] = MODULES[name](ctx)
            log(f"[modules] {name}: ok")
        except Exception as e:  # any error: a bad URL in the data, a timeout, a query error
            out[name] = {"error": "the data for it could not be read"}
            log(f"[modules] {name}: failed ({type(e).__name__}: {str(e)[:300]})")
    return out


# ------------------------------------------------------------------ comparison

def compare(kind, label_a, label_b, a_rows, b_rows, a_mods, b_mods):
    """Side by side: A is the comparison (rest of the project or the period before), B is this audit."""
    def sig(rows, key):
        return pct(sum(1 for r in rows if tracker_has(r, key)), len(rows))

    def get(mods, mod, *path):
        x = mods.get(mod) or {}
        for p in path:
            x = (x or {}).get(p) if isinstance(x, dict) else None
        return x

    metrics = [
        ("Sessions", len(a_rows), len(b_rows), "", None),
        ("Identified users", get(a_mods, "traffic", "identifiedUsers"), get(b_mods, "traffic", "identifiedUsers"), "", None),
        ("Users with 2+ sessions", get(a_mods, "traffic", "returningPct"), get(b_mods, "traffic", "returningPct"), "%", "higher"),
        ("Median session length", get(a_mods, "traffic", "medianDurationSec"), get(b_mods, "traffic", "medianDurationSec"), "s", None),
        ("Viewed one page only", sig(a_rows, "page_bounce"), sig(b_rows, "page_bounce"), "%", "lower"),
        ("Hit an error", sig(a_rows, "error_encountered"), sig(b_rows, "error_encountered"), "%", "lower"),
        ("Rage or dead clicks", sig(a_rows, "frustration"), sig(b_rows, "frustration"), "%", "lower"),
        ("Sessions with a failed request (4xx)", get(a_mods, "reliability", "sessions4xxPct"), get(b_mods, "reliability", "sessions4xxPct"), "%", "lower"),
        ("Sessions with a server error (5xx)", get(a_mods, "reliability", "sessions5xxPct"), get(b_mods, "reliability", "sessions5xxPct"), "%", "lower"),
        ("Sessions with a JavaScript error", get(a_mods, "reliability", "jsErrorPct"), get(b_mods, "reliability", "jsErrorPct"), "%", "lower"),
        ("Median LCP", get(a_mods, "speed", "overall", "lcp", "median"), get(b_mods, "speed", "overall", "lcp", "median"), "ms", "lower"),
        ("Page loads with poor LCP", get(a_mods, "speed", "overall", "lcp", "poorPct"), get(b_mods, "speed", "overall", "lcp", "poorPct"), "%", "lower"),
        ("Median INP", get(a_mods, "speed", "overall", "inp", "median"), get(b_mods, "speed", "overall", "inp", "median"), "ms", "lower"),
        ("Median click hesitation", get(a_mods, "interaction", "hesitationMedianMs"), get(b_mods, "interaction", "hesitationMedianMs"), "ms", "lower"),
    ]
    rows = []
    for name, a, b, unit, better in metrics:
        if a is None or b is None:
            continue
        rows.append({"metric": name, "a": a, "b": b, "unit": unit, "better": better,
                     "delta": round(b - a, 1) if isinstance(a, (int, float)) and isinstance(b, (int, float)) else None})
    fa = {f["name"]: f for f in (get(a_mods, "reliability", "failures") or [])}
    fb = {f["name"]: f for f in (get(b_mods, "reliability", "failures") or [])}
    failures = []
    for name in list(dict.fromkeys(list(fb) + list(fa)))[:16]:
        x, y = fa.get(name), fb.get(name)
        failures.append({"name": name, "aPct": x["pct"] if x else 0.0, "bPct": y["pct"] if y else 0.0,
                         "aSessions": x["sessions"] if x else 0, "bSessions": y["sessions"] if y else 0,
                         "status": "new" if not x else "gone" if not y else "both"})
    feats = []
    if a_mods.get("adoption") and b_mods.get("adoption") and not a_mods["adoption"].get("error"):
        ua = {f["name"]: f for f in a_mods["adoption"].get("features", [])}
        for f in b_mods["adoption"].get("features", []):
            if f["name"] in ua:
                feats.append({"name": f["name"], "aPct": ua[f["name"]]["usersPct"], "bPct": f["usersPct"]})
    return {"kind": kind, "labelA": label_a, "labelB": label_b, "rows": rows, "failures": failures, "features": feats}
