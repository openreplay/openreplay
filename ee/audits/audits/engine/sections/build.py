"""Sections from collected data: each builder reads the collectors' results (never the database)
and returns the JSON its rendering block in engine/assets/sections.html draws.

Changes: rates change in percentage points, everything else in percent (the renderer computes
both from `value` and `prev`). `prev` is None when the earlier period is not stored or its read
failed; daily values are None on a day with no sessions, so the drawn line breaks there.
"""
import datetime as dt
import os
import re
from collections import Counter, defaultdict

from .collectors import MIN_CALLS, MIN_LOADS, MIN_SEGMENT_SESSIONS, THRESH

UNREADABLE = ("", "{}", "[object Object]")
TOP_FRICTIONS = 5
TOP_ISSUES = 10
IMPACT_HIGH, IMPACT_MEDIUM = 45, 25  # % of analysed sessions: the Smart Issues scale (High, Medium, else Low)
TOP_FEATURES = 10
FEW_PEOPLE = 30  # a rate over fewer people than this is shown but marked as a weak signal
DEFAULT_WEEKEND = [6, 0]
DEVICE_NAMES = {"K": "Android (model hidden by the browser)"}  # Chrome on Android reduces the model to "K"
SELECTOR = re.compile(r"^[.#\[]|css-[a-z0-9]|>|:nth|^[a-z]+(\.[\w-]+)+$")  # a CSS selector, not visible text (collect.py)
VITALS = [("dom", "DOM", "DOM building time"), ("ttfb", "TTFB", "Time to first byte"), ("si", "SI", "Speed index"),
          ("fcp", "FCP", "First contentful paint"), ("lcp", "LCP", "Largest contentful paint"),
          ("cls", "CLS", "Cumulative layout shift")]
COUNTRIES = {
    "US": "United States", "GB": "United Kingdom", "DE": "Germany", "FR": "France", "IN": "India", "AR": "Argentina",
    "NL": "Netherlands", "ES": "Spain", "IT": "Italy", "CA": "Canada", "BR": "Brazil", "PL": "Poland", "TR": "Türkiye",
    "IL": "Israel", "AU": "Australia", "JP": "Japan", "SG": "Singapore", "PT": "Portugal", "SE": "Sweden",
    "CH": "Switzerland", "BE": "Belgium", "AT": "Austria", "IE": "Ireland", "MX": "Mexico", "UA": "Ukraine",
    "RO": "Romania", "GR": "Greece", "DK": "Denmark", "NO": "Norway", "FI": "Finland", "CZ": "Czechia",
    "HU": "Hungary", "AE": "United Arab Emirates", "SA": "Saudi Arabia", "EG": "Egypt", "ZA": "South Africa",
    "NG": "Nigeria", "KE": "Kenya", "MA": "Morocco", "PK": "Pakistan", "BD": "Bangladesh", "ID": "Indonesia",
    "VN": "Vietnam", "TH": "Thailand", "PH": "Philippines", "MY": "Malaysia", "KR": "South Korea", "CN": "China",
    "HK": "Hong Kong", "TW": "Taiwan", "NZ": "New Zealand", "CO": "Colombia", "CL": "Chile", "PE": "Peru",
    "UY": "Uruguay", "AM": "Armenia", "GE": "Georgia", "LB": "Lebanon", "TN": "Tunisia", "DZ": "Algeria",
    "RS": "Serbia", "BG": "Bulgaria", "HR": "Croatia", "LT": "Lithuania", "LV": "Latvia", "EE": "Estonia",
    "SK": "Slovakia", "SI": "Slovenia", "CY": "Cyprus", "LU": "Luxembourg", "UZ": "Uzbekistan", "KZ": "Kazakhstan",
}


def pct(n, d):
    return round(100.0 * n / d, 1) if d else 0.0


# ------------------------------------------------------------------ facts: the big figures beside a list

def pct_text(v):
    """A share as the report writes it: one decimal, none when whole (28%, 78.8%)."""
    s = f"{v:.1f}"
    return (s[:-2] if s.endswith(".0") else s) + "%"


def whole_pct(n, d):
    return f"{round(100.0 * n / d)}%" if d else "0%"


def hm(seconds):
    """36h 58m: time spent, as the facts write it."""
    h, m = int(seconds // 3600), round((seconds % 3600) / 60)
    if m == 60:
        h, m = h + 1, 0
    return f"{h}h {m}m" if h else f"{m}m"


def sec_text(v):
    return f"{v:.1f} s"


def fact(value, label):
    """One big figure and the words under it. Derived figures (a sum of shares, a ratio) are
    arithmetic on the list's own numbers, and the list's note says how they were made."""
    return {"value": value, "label": label}


def _sum_share(rows, k):
    return round(sum(r["share"] for r in rows[:k]), 1)


class Results:
    """Collected data by (collector, window); `prev` is None when the earlier window was not read."""

    def __init__(self, results, compare_ok, meta_keys, unit="day"):
        self.r, self.compare_ok, self.meta_keys = results, compare_ok, meta_keys
        self.unit = unit  # what one point of a numbers series is: "day", or "hour" for the last 24 hours

    def cur(self, name):
        return self.r[(name, "cur")]

    def prev(self, name):
        return self.r.get((name, "prev")) if self.compare_ok else None


def tile(key, label, cur, prev, fn, unit, better, **extra):
    """A number tile: the period's value, the earlier period's, and both periods' daily values."""
    def daily(c):
        return [fn(d) if d else None for d in c["daily"]] if c else None
    value = fn(cur["total"]) if cur["total"].get("sessions") else None
    before = fn(prev["total"]) if prev and prev["total"].get("sessions") else None
    return {"key": key, "label": label, "value": value, "prev": before, "unit": unit, "better": better,
            "series": daily(cur), "prevSeries": daily(prev), **extra}


# ------------------------------------------------------------------ numbers

def page_views_tile(cur, prev):
    """Page views, with the desktop and mobile split under the number."""
    t = cur["total"]
    before = prev["total"]["views"] if prev and prev["total"].get("views") else None
    return {"key": "pageViews", "label": "Page views", "value": t["views"] if t.get("views") else None, "prev": before,
            "unit": "count", "better": "up", "series": [d["views"] if d else None for d in cur["daily"]],
            "prevSeries": [d["views"] if d else None for d in prev["daily"]] if prev else None,
            "split": {"desktop": t.get("desktop", 0), "mobile": t.get("mobile", 0)}}


def web_numbers(R):
    c, p = R.cur("summary"), R.prev("summary")
    metrics = [
        tile("sessions", "Sessions", c, p, lambda t: t["sessions"], "count", "up"),
        tile("users", "Unique users", c, p, lambda t: t["users"], "count", "up"),
        tile("sessionsPerUser", "Sessions per user", c, p, lambda t: t["sessionsPerUser"], "ratio", "up"),
        tile("avgDuration", "Avg. session duration", c, p, lambda t: t["avgDuration"], "duration", "up"),
        tile("pagesPerSession", "Avg. pages per session", c, p, lambda t: t["avgPages"], "ratio", "up"),
    ]
    pv = R.r.get(("pageViews", "cur"))
    if pv is not None:
        metrics.append(page_views_tile(pv, R.prev("pageViews")))
    return {"metrics": metrics, "seriesUnit": R.unit,
            "notes": {"users": "Distinct user IDs the app set.", "sessionsPerUser": "Sessions with a user ID, per identified user."}}


def errors_numbers(R):
    f, fp = R.cur("failures"), R.prev("failures")
    s, sp = R.cur("summary"), R.prev("summary")
    crash = lambda t: pct(t["crash"], t["sessions"])  # noqa: E731
    return {"of": "of sessions", "seriesUnit": R.unit, "metrics": [
        tile("failedRequests", "Failed requests (4xx/5xx)", f, fp, lambda t: pct(t["req"], t["sessions"]), "pct", "down",
             sessions=f["total"]["req"]),
        tile("jsErrors", "JS errors", f, fp, lambda t: pct(t["js"], t["sessions"]), "pct", "down", sessions=f["total"]["js"]),
        tile("crashes", "Crashes", s, sp, crash, "pct", "down", sessions=s["total"].get("crash", 0)),
    ]}


def ux_numbers(R):
    s, sp = R.cur("summary"), R.prev("summary")
    return {"of": "of sessions", "seriesUnit": R.unit, "metrics": [
        tile("deadClicks", "Dead clicks", s, sp, lambda t: pct(t["dead"], t["sessions"]), "pct", "down",
             sessions=s["total"].get("dead", 0)),
        tile("rageClicks", "Rage clicks", s, sp, lambda t: pct(t["rage"], t["sessions"]), "pct", "down",
             sessions=s["total"].get("rage", 0)),
        tile("crashes", "Crashes", s, sp, lambda t: pct(t["crash"], t["sessions"]), "pct", "down",
             sessions=s["total"].get("crash", 0)),
        tile("mouseThrashing", "Mouse thrashing", s, sp, lambda t: pct(t.get("thrash", 0), t["sessions"]), "pct", "down",
             sessions=s["total"].get("thrash", 0)),
    ]}


# ------------------------------------------------------------------ top lists

SAME_SITE = "same site (another tab or a reload)"
MOBILE_DEVICE = re.compile(r"iphone|ipad|android|^k$|pixel|galaxy|^sm-|redmi|moto", re.I)


def _list(key, title, by, cols, rows, facts=None, **extra):
    """One ranked list. facts: the big figures shown beside it; note: what it counts and how any
    derived figure was made."""
    return {"key": key, "title": title, "by": by, "cols": cols, "rows": rows, "facts": facts or [], **extra}


def _metadata(R, rows, title, by, rate=False):
    fields = []
    for k, name in R.meta_keys.items():
        mine = [r for r in rows if r["key"] == k]
        if not mine:
            continue
        out = []
        for r in mine:
            row = {"label": r["value"] or "(not set)", "sessions": r["err"] if rate else r["sessions"]}
            if not r["value"]:
                row["unset"] = True
            if rate:
                row["rate"] = pct(r["err"], r["sessions"])
            out.append(row)
        fields.append({"key": "metadata_" + k[1:], "name": name, "rows": out})
    return {"title": title, "by": by, "rate": rate, "fields": fields} if fields else None


def platform_kind(v):
    return "desktop" if v == "desktop" else "mobile" if v in ("mobile", "tablet") else "unknown"


def device_kind(v):
    return "mobile" if v and MOBILE_DEVICE.search(v) else "unknown"


def web_tops(R):
    d, p = R.cur("dims"), R.cur("pages")
    n, tops, own = d["sessions"], d["tops"], set(p["hosts"])
    scope = f"By sessions, of the {n:,} in this report."

    def rows(key, label=lambda v: v, extra=lambda r: {}):
        return [{"label": label(r["value"]), "sessions": r["sessions"], "share": pct(r["sessions"], n), **extra(r)}
                for r in tops[key]]

    pages = [{"label": r["title"] or "(no title)", "sub": r["path"], "code": r["path"], "views": r["views"],
              "share": pct(r["views"], p["views"])} for r in p["top"]]
    pf, pnote = [], "The title is the most common page title for the path."
    if len(pages) >= 2:
        two = _sum_share(pages, 2)
        pf.append(fact(pct_text(two), "of page views land on the top two pages"))
        pnote += f" {pct_text(two)} is {pct_text(pages[0]['share'])} + {pct_text(pages[1]['share'])} of all page views."
    if pages:
        pf.append(fact(f"{pages[0]['views']:,}", f"views of {pages[0]['label']}"))

    refs = rows("referrer", extra=lambda r: {"sub": SAME_SITE, "same": True} if r["value"] in own else {})
    rf = [fact(pct_text(refs[0]["share"]), f"of sessions come from {refs[0]['label']}" + (", the same site" if refs[0].get("same") else ""))] \
        if refs else []
    rf.append(fact(f"{d['noReferrer']:,}", "sessions had no referrer"))
    rnote = f"{scope} {d['noReferrer']:,} sessions had no referrer." + (
        " The top referrer is the same site: another tab or a reload." if refs and refs[0].get("same") else "")

    countries = rows("country", label=lambda v: COUNTRIES.get(v, v or "(unknown)"), extra=lambda r: {"code": r["value"]})
    cf, cnote = [], scope
    if countries:
        cf.append(fact(pct_text(countries[0]["share"]), f"of sessions come from {countries[0]['label']}"))
    if len(countries) >= 2:
        k = min(5, len(countries))
        cf.append(fact(pct_text(_sum_share(countries, k)), f"come from the top {k} countries"))
        cnote += f" {pct_text(_sum_share(countries, k))} is the sum of the {k} shares."

    users = rows("user")
    uf, unote = [fact(f"{d['users']:,}", "identified users")], f"{d['users']:,} identified users in the period."
    if users:
        k = len(users)
        top = sum(r["sessions"] for r in users)
        uf.append(fact(pct_text(pct(top, n)), f"of sessions come from the top {k}" if k > 1 else "of sessions come from the top user"))
        if k > 1:
            unote = f"By sessions. {pct_text(pct(top, n))} is the top {k} users’ {top:,} sessions of {n:,}."

    platforms = rows("platform", label=lambda v: (v or "(unknown)").capitalize(), extra=lambda r: {"kind": platform_kind(r["value"])})
    plf = [fact(pct_text(platforms[0]["share"]), f"of sessions are on {platforms[0]['label'].lower()}")] if platforms else []
    if len(platforms) >= 2:
        plf.append(fact(f"{platforms[1]['sessions']:,}", f"sessions are on {platforms[1]['label'].lower()}"))

    browsers = rows("browser", label=lambda v: v or "(unknown)")
    bf, bnote = [], scope
    if browsers:
        bf.append(fact(pct_text(browsers[0]["share"]), f"of sessions run on {browsers[0]['label']}"))
        if browsers[0]["share"] < 100:
            rest = round(100 - browsers[0]["share"], 1)
            bf.append(fact(pct_text(rest), "on every other browser"))
            bnote += f" {pct_text(rest)} is 100% minus {browsers[0]['label']}’s share."

    devices = rows("device", label=lambda v: DEVICE_NAMES.get(v, v) or "(not reported)",
                   extra=lambda r: dict({"unset": True} if not r["value"] else {}, kind=device_kind(r["value"])))
    df = []
    if devices and devices[0].get("unset"):
        df.append(fact(pct_text(devices[0]["share"]), "of sessions report no device model"))
        named = sum(r["sessions"] for r in devices[1:])
        if named:
            df.append(fact(f"{named:,}", "sessions name a device model" if named > 1 else "session names a device model"))
    elif devices:
        df.append(fact(pct_text(devices[0]["share"]), f"of sessions are on {devices[0]['label']}"))

    return {"lists": [
        _list("pages", "Pages", "views", [["views", "Views", "count"]], pages, pf, subMono=True,
              note=f"By views, of the {p['views']:,} page views in this report. {pnote}"),
        _list("referrers", "Referrers", "sessions", [["sessions", "Sessions", "count"]], refs, rf, note=rnote),
        _list("countries", "Countries", "sessions", [["sessions", "Sessions", "count"]], countries, cf, note=cnote),
        _list("users", "Users", "sessions", [["sessions", "Sessions", "count"]], users, uf, labelMono=True, note=unote),
        _list("platforms", "Platforms", "sessions", [["sessions", "Sessions", "count"]], platforms, plf,
              note=f"Platform is the device type, by sessions, of the {n:,} in this report."),
        _list("browsers", "Browsers", "sessions", [["sessions", "Sessions", "count"]], browsers, bf, note=bnote),
        _list("devices", "Devices", "sessions", [["sessions", "Sessions", "count"]], devices, df,
              note=f"{scope} Desktop browsers do not report a device model."),
    ]}


def _metadata_facts(md, rate):
    """Facts and a note for each metadata field: the commonest values, or the lowest and highest
    error rate."""
    for f in (md or {}).get("fields", []):
        rows = f["rows"]
        facts = []
        if rate:
            lo, hi = min(rows, key=lambda r: r["rate"]), max(rows, key=lambda r: r["rate"])
            facts.append(fact(pct_text(lo["rate"]), f"of {lo['label']} sessions hit an error"))
            if hi is not lo:
                facts.append(fact(pct_text(hi["rate"]), f"of {hi['label']} sessions do"))
            f["note"] = (f"Sessions with a failed request or a JS error, as a share of all sessions with that {f['name']} "
                         f"({f['key']}).")
        else:
            if len(rows) >= 2:
                facts.append(fact(pct_text(_sum_share(rows, 2)), f"of sessions are on {rows[0]['label']} or {rows[1]['label']}"))
            elif rows:
                facts.append(fact(pct_text(rows[0]["share"]), f"of sessions are on {rows[0]['label']}"))
            if len(rows) >= 3:
                facts.append(fact(f"{rows[2]['sessions']:,}", f"{rows[2]['label']} sessions"))
            f["note"] = f"By sessions, for the project’s metadata key {f['name']} ({f['key']})." + (
                f" {pct_text(_sum_share(rows, 2))} is {pct_text(rows[0]['share'])} + {pct_text(rows[1]['share'])}."
                if len(rows) >= 2 else "")
        f["facts"] = facts
    return md


def product_tops(R):
    d = R.cur("dims")
    clicks = []
    for r in R.cur("clicks"):
        row = {"label": None, "selector": r["label"]} if SELECTOR.search(r["label"]) else {"label": r["label"]}
        row.update({"sub": f"mostly on {r['page']}", "page": r["page"], "code": r["page"], "events": r["events"],
                    "sessions": r["sessions"]})
        clicks.append(row)
    clf = []
    if clicks:
        clf.append(fact(f"{clicks[0]['events']:,}", f"clicks on {clicks[0]['label'] or 'an unlabelled element'}"))
        page, m = Counter(c["page"] for c in clicks).most_common(1)[0]
        if m >= 2 and page:
            clf.append(fact(f"{m} of {len(clicks)}", f"top clicks are on {page}"))
    events = [{"label": r["name"], "count": r["count"]} for r in R.cur("events")]
    ef = [fact(f"{e['count']:,}", f"times {e['label']} was sent") for e in events[:2]]
    by_time = [{"label": r["user"], "time": r["seconds"]} for r in d["usersByTime"]]
    tf = [fact(hm(by_time[0]["time"]), "for the top user")] if by_time else []
    if len(by_time) >= 2:
        tf.append(fact(hm(sum(r["time"] for r in by_time)), f"for the top {len(by_time)} together"))
    meta = _metadata(R, [dict(r, err=0) for r in d["metadata"]], "Metadata", "sessions")
    for f in (meta or {}).get("fields", []):
        for x in f["rows"]:
            x["share"] = pct(x["sessions"], d["sessions"])
    return {"lists": [
        _list("usersByTime", "Users by time spent", "total session time", [["time", "Time", "hours"]], by_time, tf,
              labelMono=True, note="Total session time per user in the period. It includes idle time while the tab stays open."),
        _list("clicks", "Clicks", "events", [["events", "Clicks", "count"]], clicks, clf,
              note="By events. Each click’s most common page is shown beside its label."),
        _list("events", "Events", "occurrences", [["count", "Count", "count"]], events, ef,
              labelMono=True, note="By occurrences. Custom events the app sends itself."),
    ], "metadata": _metadata_facts(meta, False)}


def _js_row(r):
    if r["message"] in UNREADABLE:
        return {"label": f"{r['name'] or 'Error'} without a readable message", "sub": f"message: {r['message'] or '(empty)'}",
                "code": r["message"] or "(empty)"}
    return {"label": r["message"]}


def errors_tops(R):
    ft, pages = R.cur("failureTops"), R.cur("pages")
    tot = (R.r.get(("failures", "cur")) or {}).get("total") or {}
    js = [dict(_js_row(r), sessions=r["sessions"], users=r["users"]) for r in ft["js"]]
    jf, jnote = [], "By sessions. A session can hit more than one error."
    if js and 0 < js[0]["sessions"] <= (tot.get("js") or 0):
        x = whole_pct(js[0]["sessions"], tot["js"])
        jf = [fact(x, f"of sessions with a JS error hit “{js[0]['label']}”"), fact(f"{js[0]['users']:,}", "users reached by it")]
        jnote = (f"By sessions. {tot['js']:,} sessions had a JS error; {x} is {js[0]['sessions']:,} ÷ {tot['js']:,}. "
                 "A session can hit more than one error.")
    reqs = [{"label": r["request"], "status": r["status"], "sessions": r["sessions"], "users": r["users"]} for r in ft["requests"]]
    rf, rnote = [], "By sessions, 4xx and 5xx responses. A session can hit more than one."
    if reqs and 0 < reqs[0]["sessions"] <= (tot.get("req") or 0):
        x = whole_pct(reqs[0]["sessions"], tot["req"])
        rf = [fact(x, f"of sessions with a failed request hit one {reqs[0]['status']}"),
              fact(f"{reqs[0]['users']:,}", "users reached by it")]
        rnote = (f"By sessions, 4xx and 5xx responses. {tot['req']:,} sessions had a failed request; {x} is "
                 f"{reqs[0]['sessions']:,} ÷ {tot['req']:,}. A session can hit more than one.")
    slow = [{"label": r["request"], "avg": r["avg"], "p75": r["p75"]} for r in R.cur("slowRequests")]
    sf = [fact(sec_text(slow[0]["avg"]), f"average for {slow[0]['label']}")] if slow else []
    snote = (f"Endpoints with at least {MIN_CALLS} calls, by average duration. Durations are rounded to whole seconds. "
             "Under 0.5 s counts as 0, so a p75 can read lower than the average.")
    if len(slow) >= 2 and slow[1]["avg"] > 0:
        ratio = f"{slow[0]['avg'] / slow[1]['avg']:.1f}×"
        sf.append(fact(ratio, "slower than the next request"))
        snote += f" {ratio} is {sec_text(slow[0]['avg'])} ÷ {sec_text(slow[1]['avg'])}."
    spages = [{"label": r["title"] or "(no title)", "sub": r["path"], "code": r["path"], "avg": r["avg"], "p75": r["p75"]}
              for r in pages["slowest"]]
    pf = [fact(sec_text(spages[0]["avg"]), f"average load for {spages[0]['label']}, the slowest page"),
          fact(sec_text(spages[0]["p75"]), "75th percentile load of that page")] if spages else []
    meta = _metadata(R, R.cur("errorMeta")["metadata"], "Metadata in sessions with errors",
                     "sessions with a failed request or JS error", rate=True)
    return {"lists": [
        _list("jsErrors", "JS errors", "sessions", [["sessions", "Sessions", "count"], ["users", "Users", "count"]], js, jf,
              labelMono=True, subMono=True, barOn="sessions", alt=True, note=jnote),
        _list("failedRequests", "4xx/5xx requests", "sessions",
              [["status", "Status", "status"], ["sessions", "Sessions", "count"], ["users", "Users", "count"]], reqs, rf,
              labelMono=True, barOn="sessions", alt=True, note=rnote),
        _list("slowRequests", "Slowest requests", "average duration", [["avg", "Avg.", "sec"], ["p75", "p75", "sec"]], slow, sf,
              labelMono=True, barOn="avg", alt=True, note=snote),
        _list("slowPages", "Slowest pages", "average load time", [["avg", "Avg.", "sec"], ["p75", "p75", "sec"]], spages, pf,
              subMono=True, barOn="avg", alt=True,
              note=f"Pages with at least {MIN_LOADS} full page loads, by average load time; load time is the load event end."),
    ], "metadata": _metadata_facts(meta, True)}


# ------------------------------------------------------------------ features and vitals

def _match_text(f):
    if f.get("pages"):
        return "pages " + ", ".join(f["pages"][:2]) + (f" +{len(f['pages']) - 2} more" if len(f["pages"]) > 2 else "")
    return "event " + ", ".join(f.get("events") or [])


def _feature_facts(rows):
    out = [fact(pct_text(rows[0]["pct"]), f"of sessions use {rows[0]['name']}")] if rows else []
    if len(rows) >= 2:
        out.append(fact(pct_text(rows[1]["pct"]), f"use {rows[1]['name']}, the next feature"))
    return out


def product_features(R, scope_name):
    d = R.cur("features")
    if not d["rows"]:
        return {"source": d["source"], "mode": d["mode"], "columns": [], "rows": [], "facts": []}
    if d["mode"] == "segment":
        # a segments audit with several segments: each one's own share, then all traffic's
        segs = d.get("columns") or []
        rows = [{"name": r["name"], "match": _match_text(r["match"]), "sessions": r["sessions"], "pct": pct(r["sessions"], d["total"]),
                 "cells": {"segment": pct(r["sessions"], d["total"]), "all": pct(d["all"][i], d["allSessions"]),
                           **{c["id"]: pct(c["counts"][i], c["sessions"]) for c in segs}}}
                for i, r in enumerate(d["rows"])]
        cols = ([dict({"key": c["id"], "label": c["name"], "sessions": c["sessions"]}, **({"few": True} if c.get("few") else {}))
                 for c in segs] if segs else [{"key": "segment", "label": scope_name, "sessions": d["total"]}])
        return {"source": d["source"], "mode": "segment", "rows": rows, "facts": _feature_facts(rows), "segments": len(segs),
                "minSessions": MIN_SEGMENT_SESSIONS, "sessions": d["total"],
                "columns": cols + [{"key": "all", "label": "All traffic", "sessions": d["allSessions"]}]}
    cols = [dict({"key": c["id"], "label": c["name"], "sessions": c["sessions"]}, **({"few": True} if c.get("few") else {}))
            for c in d["columns"]]
    rows = [{"name": r["name"], "match": _match_text(r["match"]), "sessions": r["sessions"], "pct": pct(r["sessions"], d["total"]),
             "cells": {c["id"]: pct(c["counts"][i], c["sessions"]) for c in d["columns"]}} for i, r in enumerate(d["rows"])]
    skipped = ", ".join(f"“{x['name']}” ({x['why']})" for x in d.get("skipped") or [])
    small = len(d.get("tooSmall") or [])
    return {"source": d["source"], "mode": "full", "chosen": bool(d.get("chosen")), "columns": cols, "rows": rows, "skipped": skipped,
            "minSessions": MIN_SEGMENT_SESSIONS, "tooSmall": small, "facts": _feature_facts(rows)}


def errors_vitals(R):
    v, vp = R.cur("vitals"), R.prev("vitals")
    metrics = []
    for key, abbr, name in VITALS:
        m = {"key": key, "abbr": abbr, "name": name, "unit": "cls" if key == "cls" else "ms", "thresholds": list(THRESH[key]),
             "better": "down"}
        for dev in ("desktop", "mobile"):
            x = v["metrics"].get(key, {}).get(dev)
            if x:
                x = dict(x, prev=((vp or {}).get("metrics", {}).get(key, {}).get(dev) or {}).get("avg") if vp else None)
            m[dev] = x
        metrics.append(m)
    return {"loads": {d: v["views"].get(d, 0) for d in ("desktop", "mobile")}, "loadsAre": "page views",
            "thresholdsFrom": "the dashboard Web Vitals widget", "metrics": metrics}


# ------------------------------------------------------------------ melonade frictions

def impact_level(share):
    """The Smart Issues scale (frontend SmartAlerts impactLevel): a share of sessions of 45% or more
    is High, 25% or more Medium, anything below Low."""
    return "High" if share >= IMPACT_HIGH else "Medium" if share >= IMPACT_MEDIUM else "Low"


def _issue_name(name):
    name = name.replace("_", " ").strip()
    return name[:1].upper() + name[1:]


def _clip_text(text, n):
    text = " ".join(text.split())
    return text if len(text) <= n else text[:n - 1] + "…"


def _issues(R, top, desc_len, tag_key, tags):
    """Melonade's issues seen in the period, most impactful first. Impact is the Smart Issues
    measure: the share of the sessions Melonade analysed (in this period and scope) where the
    issue was seen. Issues span several journeys, so no journey weighting applies; the reader sees
    only its level. Tags: the issue's own labels, then those its sightings carry most often
    ("critical" is not a tag)."""
    d = R.cur("frictions")
    n = d["analysed"]
    ranked = sorted(d["issues"], key=lambda r: (-r["sessions"], r["name"]))
    rows = []
    for r in ranked[:top]:
        share = 100 * r["sessions"] / n if n else 0.0
        labels = [x for x in dict.fromkeys(r["labels"]) if x and x.lower() != "critical"]
        rows.append({"id": r.get("id"), "name": _issue_name(r["name"]), "description": _clip_text(r["description"], desc_len),
                     tag_key: labels[:tags] if tags else labels, "impact": impact_level(share), "share": round(share, 1),
                     "critical": bool(r.get("critical")), "sessions": r["sessions"]})
    return d, rows


def _levels_text(rows):
    """"all low impact", or "1 high, 4 low impact": the levels of the rows shown."""
    c = Counter(r["impact"] for r in rows)
    if len(c) == 1:
        return f"all {rows[0]['impact'].lower()} impact"
    return ", ".join(f"{c[lv]} {lv.lower()}" for lv in ("High", "Medium", "Low") if c[lv]) + " impact"


def _issue_facts(d, rows, noun, in_scope):
    crit = sum(1 for r in rows if r["critical"])
    facts = [fact(f"{len(rows):,}", f"{noun}, {_levels_text(rows)}"), fact(f"{crit:,}", "flagged critical")]
    read = f"sessions read, of {in_scope:,}" if in_scope else "sessions read"
    facts.append(fact(f"{d['analysed']:,}", read))
    return facts, crit


def _in_scope(R):
    return ((R.r.get(("summary", "cur")) or {}).get("total") or {}).get("sessions")


def ux_frustrations(R):
    """The 5 frictions with the highest impact, each with its description and categories."""
    d, rows = _issues(R, TOP_FRICTIONS, 240, "categories", 0)
    if not d["analysed"]:
        return {"analysed": 0, "seen": 0, "rows": [], "facts": [], "critical": 0,
                "empty": "No sessions of this project were analysed in this period, so there are no frictions to show."}
    facts, crit = _issue_facts(d, rows, "frustrations", _in_scope(R)) if rows else ([], 0)
    return {"analysed": d["analysed"], "seen": len(d["issues"]), "rows": rows, "facts": facts, "critical": crit,
            "inScope": _in_scope(R),
            "empty": "" if rows else f"No friction was found in the {d['analysed']:,} sessions analysed in this period."}


def journeys_issues(R):
    """The 10 issues with the highest impact, each with its top 3 tags and a short description."""
    d, rows = _issues(R, TOP_ISSUES, 180, "tags", 3)
    if not d["analysed"]:
        return {"analysed": 0, "seen": 0, "rows": [], "facts": [], "critical": 0,
                "empty": "No sessions of this project were analysed in this period, so there are no issues to rank."}
    facts, crit = [], 0
    if rows:
        crit = sum(1 for r in rows if r["critical"])
        c = Counter(r["impact"] for r in rows)
        top = next(lv for lv in ("High", "Medium", "Low") if c[lv])
        facts = [fact(f"{len(d['issues']):,}", "issues found"),
                 fact(top, f"impact, all {len(rows)}" if len(c) == 1 else f"impact, {c[top]} of {len(rows)}"),
                 fact(f"{crit:,}", "flagged critical")]
    return {"analysed": d["analysed"], "seen": len(d["issues"]), "rows": rows, "facts": facts, "critical": crit,
            "inScope": _in_scope(R),
            "empty": "" if rows else f"No issue was found in the {d['analysed']:,} sessions analysed in this period."}


# ------------------------------------------------------------------ feature audit and retention

def adoption_features(R):
    """The 10 pages, clicks and custom events the most people used: popularity (people who used it,
    of everyone), frequency (its uses, of every page view, click and custom event) and intensity
    (uses per person who used it)."""
    d = R.cur("featureUsage")
    cands = [r for r in d["rows"] if r["users"] and not (r["kind"] == "click" and SELECTOR.search(r["key"]))]
    cands.sort(key=lambda r: (-r["users"], -r["uses"], r["kind"], r["key"]))
    # a single-page app's title can lag its route, so one title often tops several paths: such a
    # title names no page, and the path does instead
    titled = defaultdict(int)
    for r in d["rows"]:
        if r["kind"] == "page" and r["title"]:
            titled[r["title"]] += 1
    items = []
    for i, r in enumerate(cands[:TOP_FEATURES]):
        if r["kind"] == "page":
            if r["title"] and titled[r["title"]] == 1:
                label, sub = r["title"], r["key"]
            else:
                label, sub = r["key"], f"shared title “{r['title']}”" if r["title"] else ""
        else:
            label, sub = r["key"], ""
        items.append({"n": i + 1, "kind": r["kind"], "label": label, "sub": sub, "users": r["users"], "uses": r["uses"],
                      "sessions": r["sessions"], "popularity": pct(r["users"], d["users"]), "frequency": pct(r["uses"], d["uses"]),
                      "perUser": round(r["uses"] / r["users"], 1)})
    return {"items": items, "users": d["users"], "identified": d["identified"], "uses": d["uses"]}


# The curve: everyone in the period, point N the share who came back on N or more other days than
# their first ("after", so the line can only fall; N = 0 is everyone) or on exactly N ("on"). Switch
# it here or per deploy with AUDITS_RETENTION_RULE; the block records the rule it was built with.
RETENTION_RULES = ("after", "on")
RETENTION_RULE = os.environ.get("AUDITS_RETENTION_RULE", "after")
ACTIVE_BUCKETS = ((1, 1), (2, 3), (4, 7), (8, 14), (15, None))  # days with a session, as the figures group them


def _rule(rule=None):
    rule = rule or RETENTION_RULE
    return rule if rule in RETENTION_RULES else "after"


def _active(d, dev=None):
    """{n: people}: people by the number of distinct days they had a session on in the period."""
    out = defaultdict(int)
    for r in (d or {}).get("active") or []:
        if not dev or r["dev"] == dev:
            out[r["n"]] += r["people"]
    return out


def _retention_points(d, dev=None, rule=None):
    """Point k: of everyone in the period, the share who came back on k or more other days (rule
    "after"; k = 0 is everyone) or on exactly k other days ("on"). The same people stand behind every
    point, so with "after" the line can only fall. Empty when nobody came back."""
    by = _active(d, dev)
    people, top = sum(by.values()), (max(by) - 1 if by else 0)
    if not people or top < 1:
        return []
    exact = _rule(rule) == "on"
    pts = []
    for k in range(top + 1):
        users = by.get(k + 1, 0) if exact else sum(c for n, c in by.items() if n > k)
        pts.append({"k": k, "users": users, "of": people, "pct": pct(users, people)})
    return pts


def weekend_days(value):
    if not isinstance(value, list) or len(value) != 2:
        return list(DEFAULT_WEEKEND)
    days = [int(v) for v in value if isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= 6 and v == int(v)]
    return days if len(days) == 2 and days[0] != days[1] else list(DEFAULT_WEEKEND)


def _groups(d, start=None, weekend=DEFAULT_WEEKEND):
    """The "Groups by first day" table: people by the day (week) of their first visit and, for each
    later day (week) k that is inside the period for all of them, how many came back on day k or a
    later one (`users`, `pct`: the curve's rule) and on day k itself (`onDay`, `onDayPct`). Dates
    count from the period's first day (`start`); with weeks a row's date is its week's first day.
    `weekend` is true on a day that is one of `weekend` (0 Sunday to 6 Saturday), never with weeks."""
    step, days = d["step"], d["days"]
    people, last, after, on = defaultdict(int), {}, defaultdict(int), defaultdict(int)
    for r in d["rows"]:
        g = r["off"] // step
        if r["k"] == 0 and r["users"]:
            people[g] += r["users"]
            last[g] = max(last.get(g, 0), r["off"])
        after[(g, r["k"])] += r["after"]
        on[(g, r["k"])] += r["users"]
    first = dt.date.fromisoformat(str(start)[:10]) if start else None
    day = lambda n: (first + dt.timedelta(days=n)).isoformat() if first else None  # noqa: E731
    rest = lambda n: bool(first) and step == 1 and (first + dt.timedelta(days=n)).isoweekday() % 7 in weekend  # noqa: E731
    out = []
    for g in sorted(people):
        n = people[g]
        cells = [{"k": k, "date": day((g + k) * step), "users": after[(g, k)], "pct": pct(after[(g, k)], n),
                  "onDay": on[(g, k)], "onDayPct": pct(on[(g, k)], n), "weekend": rest((g + k) * step)}
                 for k in range(1, days // step + 1) if last[g] + (k + 1) * step <= days]
        out.append({"off": g * step, "date": day(g * step), "weekend": rest(g * step), "people": n, "cells": cells})
    return out


def _came_back(d, dev=None):
    """Everyone in the period (by the device of their first session) and how many came back on at
    least one other day."""
    if not d:
        return None
    by = _active(d, dev)
    users = sum(by.values())
    back = users - by.get(1, 0)
    return {"users": users, "returned": back, "rate": pct(back, users) if users else None}


def _median(by, total):
    def nth(i):
        seen = 0
        for n in sorted(by):
            seen += by[n]
            if i < seen:
                return n
    return nth(total // 2) if total % 2 else (nth(total // 2 - 1) + nth(total // 2)) / 2


def _active_summary(d):
    """The days-active figures: everyone in the period, how many came back on another day, people by
    the number of days they had a session on (ACTIVE_BUCKETS), and the median and average of it."""
    by = _active(d)
    people = sum(by.values())
    if not people:
        return {"people": 0, "returned": 0, "rate": None, "median": None, "average": None, "buckets": []}
    back = people - by.get(1, 0)
    buckets = []
    for lo, hi in ACTIVE_BUCKETS:
        n = sum(c for k, c in by.items() if k >= lo and (hi is None or k <= hi))
        label = "1 day" if lo == hi == 1 else f"{lo}–{hi} days" if hi else f"{lo}+ days"
        buckets.append({"label": label, "from": lo, "to": hi, "people": n, "pct": pct(n, people)})
    return {"people": people, "returned": back, "rate": pct(back, people), "median": _median(by, people),
            "average": round(sum(k * c for k, c in by.items()) / people, 1), "buckets": buckets}


def _retention_facts(a, f, compare):
    """Unique people, the share who came back on another day (and its change), median days active."""
    if not a["people"]:
        return []
    facts = [fact(f"{a['people']:,}", "unique people in the period"),
             fact(pct_text(a["rate"]), f"came back on at least one other day ({a['returned']:,} people)")]
    if f.get("prev") is not None and compare:
        dpts = round(a["rate"] - f["prev"], 1)
        facts.append(fact(f"{'+' if dpts > 0 else '−' if dpts < 0 else ''}{abs(dpts):.1f} pts",
                          f"against {pct_text(f['prev'])} in the {compare['label']}"))
    facts.append(fact(f"{a['median']:g}", f"median days active (average {a['average']:.1f})"))
    return facts


def adoption_retention(R, X=None, rule=None):
    rule = _rule(rule)
    d, p = R.cur("retention"), R.prev("retention")
    first = {}
    for dev in (None, "desktop", "mobile"):
        cur, before = _came_back(d, dev), _came_back(p, dev)
        first[dev or "all"] = dict(cur, prev=before["rate"] if before and before["users"] else None)
    a, b = first["desktop"]["rate"], first["mobile"]["rate"]
    weekend = weekend_days((X or {}).get("weekend"))
    start = X["period"]["start"] if X and X.get("period") else None
    active = _active_summary(d)
    out = {"unit": "day" if d["step"] == 1 else "week", "days": d["days"], "rule": rule,
           "users": sum(r["users"] for r in d["rows"] if r["k"] == 0), "active": active,
           "points": _retention_points(d, rule=rule), "devices": {dev: _retention_points(d, dev, rule) for dev in ("desktop", "mobile")},
           "groups": _groups(d, start, weekend), "weekend": weekend,
           "first": first, "gap": round(a - b, 1) if a is not None and b is not None else None, "few": FEW_PEOPLE,
           "gapWeak": a is not None and b is not None and min(first["desktop"]["users"], first["mobile"]["users"]) < FEW_PEOPLE}
    out["facts"] = _retention_facts(active, first["all"], (X or {}).get("compare"))
    return out


BUILDERS = {
    "web.numbers": lambda R, X: web_numbers(R),
    "web.tops": lambda R, X: web_tops(R),
    "product.tops": lambda R, X: product_tops(R),
    "product.features": lambda R, X: product_features(R, X["scopeName"]),
    "errors.numbers": lambda R, X: errors_numbers(R),
    "errors.tops": lambda R, X: errors_tops(R),
    "errors.vitals": lambda R, X: errors_vitals(R),
    "ux.numbers": lambda R, X: ux_numbers(R),
    "ux.frustrations": lambda R, X: ux_frustrations(R),
    "adoption.features": lambda R, X: adoption_features(R),
    "adoption.retention": lambda R, X: adoption_retention(R, X),
    "journeys.issues": lambda R, X: journeys_issues(R),
}
