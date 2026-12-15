"""Section-based reports (audits/engine/sections): planner, scope SQL, windows, section builders,
failure isolation, AI sections (stage planning, sharing, failures, cancel, the summary's number
check), the worker paths, rendering and the email. No database and no model: collectors, the
session sample and the model are replaced by canned results.
"""
import calendar
import json
import os
import re
import sys
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from audits import notify, worker  # noqa: E402
from audits.engine import render, report_types, sections  # noqa: E402
from audits.engine.filters import UnsupportedFilter  # noqa: E402
from audits.engine.llm import LLMError  # noqa: E402
from audits.engine.sections import ai as ai_sections  # noqa: E402
from audits.engine.sections import build, collectors, registry  # noqa: E402
from audits.engine.sections.scope import DAY, Scope, UnionScope  # noqa: E402
from audits.outputs import Outputs  # noqa: E402

GO_TYPES = os.path.join(os.path.dirname(__file__), "..", "..", "..", "backend", "pkg", "audits", "report_types.go")
DATA_KEYS = ["web.numbers", "web.tops", "product.tops", "product.features", "errors.numbers", "errors.tops", "errors.vitals",
             "adoption.features", "adoption.retention", "ux.numbers", "ux.frustrations", "journeys.issues"]
AI_KEYS = ["ux.quickwins", "journeys.overview", "journeys.popular", "journeys.actions"]
ALL_KEYS = DATA_KEYS[:11] + ["ux.quickwins"] + AI_KEYS[1:4] + ["journeys.issues"]  # display order
DAYS7 = ["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"]
END = calendar.timegm(time.strptime("2026-11-18", "%Y-%m-%d"))


class TestRegistry(unittest.TestCase):
    def test_keys_match_the_api(self):
        self.assertEqual(registry.ORDER, ALL_KEYS)
        self.assertEqual([k for k in registry.ORDER if registry.SECTIONS[k]["kind"] == "ai"], AI_KEYS)
        self.assertEqual(report_types.TYPES["analytics"]["sections"], DATA_KEYS)  # the preset makes no AI call
        if os.path.exists(GO_TYPES):  # same keys, groups and kinds, in the same order, as ReportSections in Go
            go = open(GO_TYPES).read()
            rows = re.findall(r'\{"([a-z]+\.[a-z]+)", "([a-z]+)", "[^"]*", "(data|ai)", (?:true|false)\}', go)
            self.assertEqual(rows, [(k, registry.SECTIONS[k]["group"], registry.SECTIONS[k]["kind"]) for k in registry.ORDER])

    def test_ai_stages_with_what_they_need_in_run_order(self):
        self.assertEqual(registry.stages_for(DATA_KEYS), [])
        self.assertEqual(registry.stages_for(["ux.quickwins"]), ["summary"])
        self.assertEqual(registry.stages_for(AI_KEYS), ["steps", "journeys", "summary"])
        self.assertEqual(registry.stages_for(["journeys.overview", "journeys.popular"]), ["journeys"])  # one stage, shared
        self.assertEqual(registry.stages_for(["journeys.actions"]), ["steps"])
        # a report runs the summary whenever it runs any stage: it writes the executive summary and the insights
        self.assertEqual(registry.run_stages_for(["journeys.actions"]), ["steps", "summary"])
        self.assertEqual(registry.run_stages_for(["journeys.overview"]), ["journeys", "summary"])
        self.assertEqual(registry.run_stages_for(DATA_KEYS), [])
        for name, spec in registry.STAGES.items():  # run order puts every stage after what it needs or reads
            for dep in spec["needs"] + spec["uses"]:
                self.assertLess(registry.STAGE_ORDER.index(dep), registry.STAGE_ORDER.index(name))

    def test_the_sample_is_read_only_when_a_stage_reads_it(self):
        self.assertNotIn(("sample", "cur"), registry.plan(DATA_KEYS, compare_ok=True))

        self.assertNotIn(("sample", "cur"), registry.plan(["ux.quickwins"], compare_ok=True))  # quick wins read no session
        jobs = registry.plan(["web.numbers", "journeys.actions", "journeys.overview"], compare_ok=True)
        self.assertEqual(jobs.count(("sample", "cur")), 1)
        jobs = registry.plan(["journeys.overview", "journeys.popular", "journeys.issues"], compare_ok=True)
        self.assertEqual(jobs, [("coverage", "cur"), ("frictions", "cur"), ("journeyPeople", "cur"), ("sample", "cur"),
                                ("summary", "cur")])

    def test_the_report_totals_are_read_whatever_the_chapters(self):
        self.assertIn(("summary", "cur"), registry.plan(["adoption.features", "adoption.retention"], compare_ok=True))

    def test_check_orders_and_rejects(self):
        self.assertEqual(registry.check(["ux.numbers", "web.numbers"]), ["web.numbers", "ux.numbers"])
        with self.assertRaises(SystemExit):
            registry.check(["web.numbers", "nope"])
        with self.assertRaises(SystemExit):
            registry.check(["web.numbers", "web.numbers"])

    def test_each_collector_runs_once_and_the_earlier_window_only_for_comparisons(self):
        jobs = registry.plan(registry.ORDER, compare_ok=True)
        self.assertEqual(len(jobs), len(set(jobs)))
        prev = {c for c, w in jobs if w == "prev"}
        self.assertEqual(prev, {"summary", "pageViews", "failures", "vitals", "retention", "coverage"})
        self.assertNotIn(("pages", "prev"), jobs)  # top lists never compare
        self.assertIn(("summary", "cur"), jobs)

    def test_no_earlier_window_without_coverage_or_without_comparing_sections(self):
        self.assertFalse([j for j in registry.plan(registry.ORDER, compare_ok=False) if j[1] == "prev"])
        self.assertFalse([j for j in registry.plan(["web.tops", "product.tops"], compare_ok=True) if j[1] == "prev"])
        self.assertEqual(registry.plan(["ux.numbers"], compare_ok=True),
                         [("coverage", "cur"), ("coverage", "prev"), ("summary", "cur"), ("summary", "prev")])


class TestReportType(unittest.TestCase):
    def test_analytics_is_a_section_type_and_never_inferred(self):
        self.assertTrue(report_types.is_section_type("analytics"))
        self.assertFalse(report_types.is_section_type("health"))
        self.assertEqual(report_types.infer("", {"filters": []}), ("health", {}))
        self.assertEqual(report_types.focus("analytics", {}), "")

    def test_sections_only_for_section_types(self):
        report_types.check_inputs("analytics", {"sections": ["web.numbers"]})
        with self.assertRaises(SystemExit):
            report_types.check_inputs("health", {"sections": ["web.numbers"]})
        with self.assertRaises(SystemExit):
            report_types.check_inputs("analytics", {"sections": ["web.nope"]})

    def test_sections_for_uses_inputs_then_the_preset(self):
        self.assertEqual(sections.sections_for({"type": "analytics", "inputs": {}}), DATA_KEYS)
        self.assertEqual(sections.sections_for({"type": "analytics", "inputs": {"sections": ["ux.numbers"]}}), ["ux.numbers"])
        self.assertTrue(sections.is_data_only({"type": "analytics", "inputs": {}}))
        self.assertFalse(sections.is_data_only({"type": "health", "inputs": {}}))


class TestScope(unittest.TestCase):
    def test_full_traffic_reads_the_project_and_window_only(self):
        s = Scope(1234)
        self.assertFalse(s.filtered)
        sql = s.sessions((0, DAY), ["day", "uid"])
        self.assertIn("GROUP BY session_id", sql)  # the sessions table repeats rows
        self.assertNotIn("HAVING", sql)
        self.assertIn("datetime < toDateTime(86400)", sql)
        self.assertNotIn("GROUP BY", s.ids((0, DAY)))

    def test_a_negative_event_filter_leaves_out_sessions_with_that_event(self):
        g = {"filters": [{"name": "CLICK", "isEvent": True, "value": [], "operator": "is",
                          "filters": [{"name": "label", "operator": "isNot", "value": ["Save"]}]}]}
        s = Scope(1, g, prefix="s1_")
        self.assertTrue(s.filtered)
        for sql in (s.sessions((0, DAY), []), s.ids((0, DAY))):
            self.assertIn("session_id NOT IN (", sql)
            self.assertNotIn("HAVING", sql)
            self.assertIn("{s1_f1:String}", sql)
        self.assertEqual(s.params["s1_f1"], "Save")

    def test_event_filters_are_bound_and_prefixed(self):
        g = {"filters": [{"name": "CLICK", "isEvent": True, "value": [], "operator": "is",
                          "filters": [{"name": "label", "operator": "is", "value": ["Pay'; DROP"]}]},
                         {"name": "userCountry", "operator": "is", "value": ["DE"]}]}
        s = Scope(1, g, prefix="s3_")
        self.assertTrue(s.filtered)
        sql = s.sessions((0, DAY), [])
        self.assertIn("HAVING session_id IN", sql)
        self.assertNotIn("DROP", sql)  # values travel as parameters
        self.assertTrue(all(k.startswith("s3_") for k in s.params))
        self.assertIn("{s3_n0:String}", sql)
        self.assertIn("CLICK", s.params.values())

    def test_unsupported_filters_raise(self):
        with self.assertRaises(UnsupportedFilter):
            Scope(1, {"filters": [{"name": "distinct_id", "operator": "is", "value": ["x"]}]})


class TestWindows(unittest.TestCase):
    def test_whole_days_ending_today_and_compare_when_stored(self):
        cur, prev, clamped, ok = sections.windows(7, floor=END - 40 * DAY, end_ts=END + 3600)
        self.assertEqual(cur, (END - 7 * DAY, END))
        self.assertEqual(prev, (END - 14 * DAY, END - 7 * DAY))
        self.assertTrue(ok)
        self.assertFalse(clamped)

    def test_no_comparison_when_the_earlier_days_are_gone(self):
        _, _, clamped, ok = sections.windows(30, floor=END - 31 * DAY + 3600, end_ts=END)
        self.assertFalse(ok)
        self.assertFalse(clamped)

    def test_a_longer_period_than_stored_is_clamped_to_the_first_whole_day(self):
        cur, _, clamped, ok = sections.windows(90, floor=END - 31 * DAY + 3600, end_ts=END)
        self.assertTrue(clamped)
        self.assertFalse(ok)
        self.assertEqual(cur[0], END - 30 * DAY)

    def test_nothing_stored_yet(self):
        with self.assertRaises(SystemExit):
            sections.windows(7, floor=END - 3600, end_ts=END)


def summary_day(n, users=None, rage=0, dead=0, crash=0, thrash=0):
    users = users if users is not None else n // 2
    return {"sessions": n, "users": users, "identified": users * 2, "sessionsPerUser": 2.0 if users else None,
            "avgDuration": 60.0, "avgPages": 3.0, "rage": rage, "dead": dead, "thrash": thrash, "crash": crash}


FRICTIONS = {"analysed": 40, "issues": [
    {"id": "b", "name": "slow_board", "description": "The board  takes long to load.", "labels": ["Slowness"], "critical": False,
     "created": 0, "sessions": 9, "impact": 0.4, "windowDays": 30, "sessionIds": ["s1", "s9"]},
    {"id": "c", "name": "new_one", "description": "", "labels": [], "critical": False, "created": 0, "sessions": 3, "impact": None,
     "windowDays": None},
    {"id": "a", "name": "save_button_unresponsive", "description": "Save does nothing.", "labels": ["UI/UX", "Critical"],
     "critical": False, "created": 0, "sessions": 6, "impact": 12.7, "windowDays": 30},
    {"id": "d", "name": "Upload fails", "description": "Upload returns 500.", "labels": ["Errors"], "critical": True, "created": 0,
     "sessions": 1, "impact": 3.0, "windowDays": 30}]}
FEATURE_USAGE = {"users": 40, "identified": 30, "uses": 1000, "rows": [
    {"kind": "page", "key": "/:id/board", "title": "Board", "uses": 300, "users": 35, "sessions": 45},
    {"kind": "click", "key": "div.css-1x8f2 > svg", "title": "", "uses": 200, "users": 38, "sessions": 40},
    {"kind": "page", "key": "/settings", "title": "", "uses": 20, "users": 20, "sessions": 20},
    {"kind": "page", "key": "/account", "title": "Board", "uses": 3, "users": 2, "sessions": 2},
    {"kind": "click", "key": "Save", "title": "", "uses": 80, "users": 20, "sessions": 30},
    {"kind": "event", "key": "task_created", "title": "", "uses": 12, "users": 6, "sessions": 6}]}


JOURNEY_PEOPLE = {"segments": [{"key": "g0", "name": "Pros", "sessions": 60}], "metaKeys": {"m1": "plan"}, "sessions": {}}


def retention_rows(cur=True):
    """7 days by day: desktop people first seen on day 0 (10: 4 back on day 1, 2 others on day 6) and
    day 1 (5, 1 back the next day), mobile on day 0 (4, 1 back on day 2). `after`: back on day k or
    any later day, so a person counts on every day up to their last."""
    r = lambda dev, off, k, users, after, ret=0: {"dev": dev, "off": off, "k": k, "users": users, "after": after, "returned": ret}  # noqa: E731
    a = lambda dev, n, people: {"dev": dev, "n": n, "people": people}  # noqa: E731  people with a session on n days
    if not cur:
        return {"days": 7, "step": 1, "rows": [r("desktop", 0, 0, 8, 8, 4), r("desktop", 0, 1, 2, 4), r("mobile", 0, 0, 2, 2, 1),
                                               r("mobile", 0, 1, 1, 1)],
                "active": [a("desktop", 1, 4), a("desktop", 2, 3), a("desktop", 3, 1), a("mobile", 1, 1), a("mobile", 2, 1)]}
    return {"days": 7, "step": 1, "rows": [r("desktop", 0, 0, 10, 10, 6), r("desktop", 0, 1, 4, 6)]
            + [r("desktop", 0, k, 0, 2) for k in range(2, 6)]
            + [r("desktop", 0, 6, 2, 2), r("desktop", 1, 0, 5, 5, 1), r("desktop", 1, 1, 1, 1),
               r("mobile", 0, 0, 4, 4, 1), r("mobile", 0, 1, 0, 1), r("mobile", 0, 2, 1, 1)],
            "active": [a("desktop", 1, 8), a("desktop", 2, 7), a("mobile", 1, 3), a("mobile", 2, 1)]}


def canned(compare=True, gap_prev=None):
    """Collector results for a 7-day report: 7 sessions a day."""
    cur_days = [summary_day(7, rage=1) for _ in DAYS7]
    prev_days = [summary_day(5) for _ in DAYS7]
    if gap_prev is not None:
        prev_days[gap_prev] = None
    total = lambda days: {**summary_day(sum(d["sessions"] for d in days if d), 20), "rage": sum(d["rage"] for d in days if d)}  # noqa: E731
    fail = lambda days, req: {"total": {"sessions": sum(d["sessions"] for d in days if d), "req": req, "js": 1},  # noqa: E731
                              "daily": [{"sessions": d["sessions"], "req": 1, "js": 0} if d else None for d in days]}
    vit = {"metrics": {"lcp": {"desktop": {"n": 40, "avg": 2100.0, "p75": 2500.0, "p90": 3900.0, "p99": 8000.0, "dist": [75, 15, 10]}},
                       "cls": {"desktop": {"n": 10, "avg": 0.02, "p75": 0.03, "p90": 0.1, "p99": 0.3, "dist": [95, 3, 2]}}},
           "views": {"desktop": 400, "mobile": 3}}
    r = {
        ("coverage", "cur"): {"gaps": []},
        ("summary", "cur"): {"total": total(cur_days), "daily": cur_days},
        ("failures", "cur"): fail(cur_days, 14),
        ("pageViews", "cur"): {"total": {"views": 403, "desktop": 400, "mobile": 3},
                               "daily": [{"views": 60} for _ in DAYS7[:6]] + [{"views": 43}]},
        ("vitals", "cur"): vit,
        ("dims", "cur"): {"sessions": 49, "noReferrer": 9, "users": 20,
                          "tops": {"referrer": [{"value": "app.example.com", "sessions": 30}, {"value": "google.com", "sessions": 10}],
                                   "country": [{"value": "DE", "sessions": 20}, {"value": "ZZ", "sessions": 3}],
                                   "platform": [{"value": "desktop", "sessions": 49}], "browser": [{"value": "Chrome", "sessions": 49}],
                                   "device": [{"value": "", "sessions": 45}, {"value": "K", "sessions": 4}],
                                   "user": [{"value": "a@example.com", "sessions": 9}]},
                          "usersByTime": [{"user": "a@example.com", "seconds": 7200.0, "sessions": 9}],
                          "metadata": [{"key": "m1", "value": "pro", "sessions": 30}, {"key": "m1", "value": "", "sessions": 19}]},
        ("pages", "cur"): {"views": 200, "hosts": ["app.example.com"],
                           "top": [{"path": "/:id/board", "title": "Board", "views": 120}],
                           "slowest": [{"path": "/:id/board", "title": "Board", "loads": 25, "avg": 2.5, "p75": 3.0}]},
        ("clicks", "cur"): [{"label": "Save", "events": 40, "sessions": 20, "page": "/:id/board"},
                            {"label": "div.css-1x8f2 > svg", "events": 5, "sessions": 4, "page": "/:id/board"}],
        ("events", "cur"): [{"name": "task_created", "count": 12, "sessions": 6}],
        ("failureTops", "cur"): {"js": [{"message": "[object Object]", "name": "Error", "sessions": 9, "users": 4},
                                        {"message": "TypeError: x is undefined", "name": "TypeError", "sessions": 2, "users": 2}],
                                 "requests": [{"request": "GET /api/me", "status": 401, "sessions": 5, "users": 3}]},
        ("slowRequests", "cur"): [{"request": "GET /api/report", "avg": 3.2, "p75": 4.0, "calls": 30}],
        ("frictions", "cur"): FRICTIONS,
        ("featureUsage", "cur"): FEATURE_USAGE,
        ("retention", "cur"): retention_rows(),
        ("journeyPeople", "cur"): JOURNEY_PEOPLE,
        ("errorMeta", "cur"): {"metadata": [{"key": "m1", "value": "pro", "sessions": 30, "err": 12}]},
        ("features", "cur"): {"source": "feature map", "mode": "full", "total": 49,
                              "rows": [{"name": "Boards", "match": {"pages": ["/:id/board"]}, "sessions": 40}],
                              "columns": [{"id": "seg-1", "name": "Pros", "sessions": 60, "counts": [30]}],
                              "skipped": [{"name": "Odd", "why": "filter 'distinct_id'"}], "tooSmall": [{"name": "Tiny", "sessions": 5}]},
    }
    if compare:
        r[("coverage", "prev")] = {"gaps": [DAYS7[gap_prev].replace("11-1", "11-0")] if gap_prev is not None else []}
        r[("summary", "prev")] = {"total": total(prev_days), "daily": prev_days}
        r[("failures", "prev")] = fail(prev_days, 7)
        r[("pageViews", "prev")] = {"total": {"views": 310, "desktop": 300, "mobile": 10},
                                    "daily": [{"views": 50} if d else None for d in prev_days]}
        r[("vitals", "prev")] = {"metrics": {"lcp": {"desktop": dict(vit["metrics"]["lcp"]["desktop"], avg=2300.0)}}, "views": {}}
        r[("retention", "prev")] = retention_rows(cur=False)
    return r


class TestBuilders(unittest.TestCase):
    def setUp(self):
        self.R = build.Results(canned(gap_prev=4), True, {"m1": "plan"})

    def test_number_tiles_carry_both_periods_and_break_on_missing_days(self):
        web = build.web_numbers(self.R)["metrics"]
        sessions = web[0]
        self.assertEqual((sessions["value"], sessions["prev"]), (49, 30))
        self.assertEqual(len(sessions["series"]), 7)
        self.assertIsNone(sessions["prevSeries"][4])  # the gap day is left out, not drawn as zero
        errors = build.errors_numbers(self.R)["metrics"]
        self.assertEqual(errors[0]["value"], round(100 * 14 / 49, 1))
        self.assertEqual(errors[0]["prev"], round(100 * 7 / 30, 1))
        self.assertEqual(errors[2]["key"], "crashes")  # from the shared sessions collector
        ux = build.ux_numbers(self.R)["metrics"]
        self.assertEqual(ux[1]["value"], round(100 * 7 / 49, 1))
        self.assertEqual([m["key"] for m in ux], ["deadClicks", "rageClicks", "crashes", "mouseThrashing"])  # the deck's order
        self.assertEqual(ux[3]["value"], 0.0)
        self.assertEqual(web[1]["label"], "Unique users")
        views = web[5]
        self.assertEqual((views["key"], views["value"], views["prev"]), ("pageViews", 403, 310))
        self.assertEqual(views["split"], {"desktop": 400, "mobile": 3})
        self.assertIsNone(views["prevSeries"][4])
        self.assertEqual(views["series"][6], 43)

    def test_no_comparison_means_no_previous_values(self):
        R = build.Results(canned(compare=False), False, {"m1": "plan"})
        m = build.web_numbers(R)["metrics"][0]
        self.assertIsNone(m["prev"])
        self.assertIsNone(m["prevSeries"])

    def test_top_lists(self):
        lists = {l["key"]: l for l in build.web_tops(self.R)["lists"]}
        self.assertEqual(lists["referrers"]["rows"][0]["sub"], "same site (another tab or a reload)")
        self.assertEqual(lists["countries"]["rows"][0]["label"], "Germany")
        self.assertEqual(lists["countries"]["rows"][1]["label"], "ZZ")  # unknown codes stay as they are
        self.assertEqual([r["label"] for r in lists["devices"]["rows"]], ["(not reported)", "Android (model hidden by the browser)"])
        self.assertIn("9 sessions had no referrer", lists["referrers"]["note"])
        product = build.product_tops(self.R)
        clicks = product["lists"][1]["rows"]
        self.assertIsNone(clicks[1]["label"])  # a CSS selector is not a label
        self.assertEqual(clicks[1]["selector"], "div.css-1x8f2 > svg")
        plan = product["metadata"]["fields"][0]
        self.assertEqual((plan["name"], plan["key"]), ("plan", "metadata_1"))
        self.assertEqual([r["label"] for r in plan["rows"]], ["pro", "(not set)"])

    def test_list_facts_and_row_marks(self):
        lists = {l["key"]: l for l in build.web_tops(self.R)["lists"]}
        self.assertEqual(lists["referrers"]["facts"], [
            {"value": "61.2%", "label": "of sessions come from app.example.com, the same site"},
            {"value": "9", "label": "sessions had no referrer"}])
        self.assertEqual(lists["countries"]["rows"][0]["code"], "DE")
        self.assertEqual(lists["countries"]["facts"][1], {"value": "46.9%", "label": "come from the top 2 countries"})
        self.assertEqual([r["kind"] for r in lists["devices"]["rows"]], ["unknown", "mobile"])
        self.assertEqual(lists["devices"]["facts"][1], {"value": "4", "label": "sessions name a device model"})
        self.assertEqual(lists["platforms"]["rows"][0]["kind"], "desktop")
        self.assertEqual(lists["browsers"]["facts"], [{"value": "100%", "label": "of sessions run on Chrome"}])
        self.assertEqual(lists["pages"]["rows"][0]["code"], "/:id/board")
        product = {l["key"]: l for l in build.product_tops(self.R)["lists"]}
        self.assertEqual(product["clicks"]["facts"], [{"value": "40", "label": "clicks on Save"},
                                                      {"value": "2 of 2", "label": "top clicks are on /:id/board"}])
        self.assertEqual(product["usersByTime"]["facts"], [{"value": "2h 0m", "label": "for the top user"}])
        plan = build.product_tops(self.R)["metadata"]["fields"][0]
        self.assertEqual(plan["facts"], [{"value": "100%", "label": "of sessions are on pro or (not set)"}])
        self.R.r[("failures", "cur")]["total"]["js"] = 14
        errors = build.errors_tops(self.R)
        js = errors["lists"][0]
        self.assertEqual(js["rows"][0]["code"], "[object Object]")
        self.assertEqual(js["facts"][0], {"value": "64%", "label": "of sessions with a JS error hit “Error without a readable message”"})
        self.assertIn("14 sessions had a JS error; 64% is 9 ÷ 14", js["note"])
        req = errors["lists"][1]
        self.assertEqual(req["facts"][0], {"value": "36%", "label": "of sessions with a failed request hit one 401"})
        self.assertEqual(errors["metadata"]["fields"][0]["facts"], [{"value": "40%", "label": "of pro sessions hit an error"}])

    def test_retention_facts(self):
        X = {"period": {"start": "2026-11-11", "end": "2026-11-17"}, "compare": {"label": "previous 7 days"}}
        d = build.adoption_retention(self.R, X)
        self.assertEqual(d["facts"], [
            {"value": "19", "label": "unique people in the period"},
            {"value": "42.1%", "label": "came back on at least one other day (8 people)"},
            {"value": "−7.9 pts", "label": "against 50% in the previous 7 days"},
            {"value": "1", "label": "median days active (average 1.4)"}])

    def test_errors_tops(self):
        t = build.errors_tops(self.R)
        js = t["lists"][0]["rows"]
        self.assertEqual(js[0]["label"], "Error without a readable message")
        self.assertEqual(js[0]["sub"], "message: [object Object]")
        self.assertEqual(js[1]["label"], "TypeError: x is undefined")
        self.assertEqual(t["metadata"]["fields"][0]["rows"][0]["rate"], 40.0)
        slow = t["lists"][2]
        self.assertEqual([c[0] for c in slow["cols"]], ["avg", "p75"])  # avg and p75, nothing more
        self.assertEqual(slow["rows"][0]["p75"], 4.0)
        self.assertIn("Durations are rounded to whole seconds. Under 0.5 s counts as 0", slow["note"])  # one fact per sentence
        for l in t["lists"]:  # the 12-01 wording: "in this report", never "in scope"
            self.assertNotIn("in scope", l.get("note") or "")

    def test_report_words(self):
        self.assertEqual(ai_sections.report_words("Of the 49 sessions in scope, out of scope and in scope."),
                         "Of the 49 sessions in this report, out of this report and in this report.")
        self.assertEqual(ai_sections.report_words("scope.py in scopes"), "scope.py in scopes")

    def test_features_and_vitals(self):
        f = build.product_features(self.R, "Full traffic")
        self.assertEqual(f["rows"][0]["cells"], {"seg-1": 50.0})
        self.assertEqual(f["rows"][0]["match"], "pages /:id/board")
        self.assertIn("Odd", f["skipped"])
        self.assertEqual(f["tooSmall"], 1)
        v = {m["key"]: m for m in build.errors_vitals(self.R)["metrics"]}
        self.assertEqual(v["lcp"]["desktop"]["prev"], 2300.0)
        self.assertIsNone(v["lcp"]["mobile"])
        self.assertIsNone(v["cls"]["desktop"]["prev"])
        self.assertEqual(v["ttfb"]["thresholds"], [200, 600])  # the dashboard widget's limits


    def test_frictions_by_impact_level_like_smart_issues(self):
        f = build.ux_frustrations(self.R)
        # by the share of analysed sessions where each was seen: 9, 6, 3, 1 of 40
        self.assertEqual([r["name"] for r in f["rows"]], ["Slow board", "Save button unresponsive", "New one", "Upload fails"])
        self.assertEqual([r["impact"] for r in f["rows"]], ["Low"] * 4)  # 22.5% and less
        self.assertEqual(f["rows"][1]["categories"], ["UI/UX"])  # "Critical" is not a category
        self.assertEqual(f["rows"][0]["description"], "The board takes long to load.")
        self.assertEqual((f["analysed"], f["seen"]), (40, 4))
        self.assertEqual([r["share"] for r in f["rows"]], [22.5, 15.0, 7.5, 2.5])  # % of the 40 analysed, one decimal
        self.assertEqual([r["critical"] for r in f["rows"]], [False, False, False, True])  # a sighting with critical_ids
        self.assertEqual(f["critical"], 1)
        self.assertEqual(f["facts"], [{"value": "4", "label": "frustrations, all low impact"},
                                      {"value": "1", "label": "flagged critical"},
                                      {"value": "40", "label": "sessions read, of 49"}])
        for r in f["rows"]:
            self.assertNotIn("severity", r)

    def test_impact_levels_follow_the_smart_issues_scale(self):
        self.assertEqual([build.impact_level(v) for v in (60, 45, 44.9, 25, 24.9, 0)], ["High", "High", "Medium", "Medium", "Low", "Low"])
        issues = [{"id": str(n), "name": f"issue_{n}", "description": "", "labels": [], "sessions": n} for n in (5, 3, 1)]
        f = build.ux_frustrations(build.Results({("frictions", "cur"): {"analysed": 10, "issues": issues}}, False, {}))
        self.assertEqual([(r["name"], r["impact"]) for r in f["rows"]], [("Issue 5", "High"), ("Issue 3", "Medium"), ("Issue 1", "Low")])

    def test_frictions_empty_states(self):
        R = build.Results({("frictions", "cur"): {"analysed": 0, "issues": []}}, False, {})
        self.assertIn("were analysed in this period", build.ux_frustrations(R)["empty"])
        R = build.Results({("frictions", "cur"): {"analysed": 12, "issues": []}}, False, {})
        self.assertIn("No friction was found in the 12 sessions", build.ux_frustrations(R)["empty"])

    def test_impactful_issues_are_the_top_10_by_impact_with_3_tags(self):
        issues = FRICTIONS["issues"] + [
            {"id": "e", "name": "captcha_expired", "description": "x" * 300, "labels": ["Errors", "UI/UX", "Critical", "Login", "Auth"],
             "sessions": 20}] + [{"id": f"z{n}", "name": f"small_{n}", "description": "", "labels": [], "sessions": 1} for n in range(9)]
        d = build.journeys_issues(build.Results({("frictions", "cur"): {"analysed": 40, "issues": issues}}, False, {}))
        self.assertEqual(len(d["rows"]), 10)
        self.assertEqual([(r["name"], r["impact"]) for r in d["rows"][:3]],
                         [("Captcha expired", "High"), ("Slow board", "Low"), ("Save button unresponsive", "Low")])  # 50%, 22.5%, 15%
        self.assertEqual(d["rows"][0]["tags"], ["Errors", "UI/UX", "Login"])  # three at most, "Critical" is not a tag
        self.assertEqual(len(d["rows"][0]["description"]), 180)
        self.assertNotIn("severity", d["rows"][0])
        self.assertEqual(d["seen"], 14)

    def test_impactful_issues_empty_states(self):
        R = build.Results({("frictions", "cur"): {"analysed": 0, "issues": []}}, False, {})
        self.assertIn("were analysed in this period", build.journeys_issues(R)["empty"])
        R = build.Results({("frictions", "cur"): {"analysed": 12, "issues": []}}, False, {})
        self.assertIn("No issue was found in the 12 sessions", build.journeys_issues(R)["empty"])

    def test_feature_audit(self):
        f = build.adoption_features(self.R)
        self.assertEqual([i["label"] for i in f["items"]], ["/:id/board", "Save", "/settings", "task_created", "/account"])  # by people
        board = f["items"][0]
        self.assertEqual((board["n"], board["kind"]), (1, "page"))
        self.assertEqual(board["sub"], "shared title “Board”")  # "Board" tops two paths: the path names the page
        self.assertEqual((board["popularity"], board["frequency"], board["perUser"]), (87.5, 30.0, 8.6))
        self.assertEqual(f["items"][2]["sub"], "")  # a page with no title is named by its path

    def test_retention_counts_everyone_by_the_other_days_they_came_back_on(self):
        # 19 people: 11 had a session on 1 day, 8 on 2 days
        d = build.adoption_retention(self.R)
        self.assertEqual(d["rule"], "after")
        self.assertEqual([(p["k"], p["users"], p["of"], p["pct"]) for p in d["points"]], [(0, 19, 19, 100.0), (1, 8, 19, 42.1)])
        self.assertEqual(d["active"], {"people": 19, "returned": 8, "rate": 42.1, "median": 1, "average": 1.4, "buckets": [
            {"label": "1 day", "from": 1, "to": 1, "people": 11, "pct": 57.9},
            {"label": "2–3 days", "from": 2, "to": 3, "people": 8, "pct": 42.1},
            {"label": "4–7 days", "from": 4, "to": 7, "people": 0, "pct": 0.0},
            {"label": "8–14 days", "from": 8, "to": 14, "people": 0, "pct": 0.0},
            {"label": "15+ days", "from": 15, "to": None, "people": 0, "pct": 0.0}]})
        self.assertEqual(d["users"], 19)
        self.assertEqual(d["first"]["all"], {"users": 19, "returned": 8, "rate": 42.1, "prev": 50.0})  # everyone, not a first day
        self.assertEqual((d["first"]["desktop"]["rate"], d["first"]["desktop"]["prev"]), (46.7, 50.0))
        self.assertEqual((d["first"]["mobile"]["rate"], d["first"]["mobile"]["prev"]), (25.0, 50.0))
        self.assertEqual(d["gap"], 21.7)
        self.assertTrue(d["gapWeak"])  # 4 mobile people
        self.assertEqual([(p["k"], p["users"]) for p in d["devices"]["mobile"]], [(0, 4), (1, 1)])

    def test_retention_curve_only_falls_and_on_counts_exactly_n(self):
        a = lambda n, people: {"dev": "desktop", "n": n, "people": people}  # noqa: E731
        rows = {"days": 29, "step": 1, "rows": [], "active": [a(1, 5), a(2, 3), a(4, 2), a(5, 1)]}
        R = build.Results({("retention", "cur"): rows}, False, {})
        after = build.adoption_retention(R)["points"]
        self.assertEqual([(p["k"], p["users"], p["pct"]) for p in after],
                         [(0, 11, 100.0), (1, 6, 54.5), (2, 3, 27.3), (3, 3, 27.3), (4, 1, 9.1)])  # k or more other days
        self.assertEqual([p["pct"] for p in after], sorted((p["pct"] for p in after), reverse=True))
        on = build.adoption_retention(R, rule="on")
        self.assertEqual(on["rule"], "on")
        self.assertEqual([(p["k"], p["users"]) for p in on["points"]], [(0, 5), (1, 3), (2, 0), (3, 2), (4, 1)])  # exactly k
        self.assertEqual((on["active"]["median"], on["active"]["average"]), (2, 2.2))
        with mock.patch.object(build, "RETENTION_RULE", "on"):
            self.assertEqual(build.adoption_retention(R)["rule"], "on")  # the module switch
        with mock.patch.object(build, "RETENTION_RULE", "weekly"):
            self.assertEqual(build.adoption_retention(R)["rule"], "after")  # an unknown rule falls back

    def test_retention_median_of_an_even_count_and_nobody_back(self):
        a = lambda n, people: {"dev": "desktop", "n": n, "people": people}  # noqa: E731
        R = build.Results({("retention", "cur"): {"days": 7, "step": 1, "rows": [], "active": [a(1, 2), a(2, 1), a(3, 1)]}}, False, {})
        self.assertEqual(build.adoption_retention(R)["facts"][-1], {"value": "1.5", "label": "median days active (average 1.8)"})
        R = build.Results({("retention", "cur"): {"days": 7, "step": 1, "rows": [], "active": [a(1, 5)]}}, False, {})
        d = build.adoption_retention(R)
        self.assertEqual(d["points"], [])  # nobody came back: no line
        self.assertEqual(d["facts"][1], {"value": "0%", "label": "came back on at least one other day (0 people)"})

    def test_retention_groups_by_first_day(self):
        X = {"period": {"start": "2026-11-11", "end": "2026-11-17"}, "compare": {"label": "previous 7 days"}}
        g = build.adoption_retention(self.R, X)["groups"]
        self.assertEqual([(r["off"], r["date"], r["people"], len(r["cells"])) for r in g],
                         [(0, "2026-11-11", 14, 6), (1, "2026-11-12", 5, 5)])  # each row stops at the period's end
        self.assertEqual(g[0]["cells"][0], {"k": 1, "date": "2026-11-12", "users": 7, "pct": 50.0, "onDay": 4, "onDayPct": 28.6,
                                            "weekend": False})
        self.assertEqual(g[0]["cells"][1], {"k": 2, "date": "2026-11-13", "users": 3, "pct": 21.4, "onDay": 1, "onDayPct": 7.1,
                                            "weekend": False})
        self.assertEqual(g[1]["cells"][0], {"k": 1, "date": "2026-11-13", "users": 1, "pct": 20.0, "onDay": 1, "onDayPct": 20.0,
                                            "weekend": False})
        self.assertEqual(build.adoption_retention(self.R, X)["weekend"], [6, 0])
        self.assertEqual([r["weekend"] for r in g], [False, False])
        self.assertEqual([c["date"] for c in g[0]["cells"] if c["weekend"]], ["2026-11-14", "2026-11-15"])

    def test_retention_groups_mark_the_creators_weekend(self):
        X = {"period": {"start": "2026-11-11", "end": "2026-11-17"}, "compare": {"label": "previous 7 days"}, "weekend": [5, 6]}
        d = build.adoption_retention(self.R, X)
        self.assertEqual(d["weekend"], [5, 6])
        self.assertEqual([c["date"] for c in d["groups"][0]["cells"] if c["weekend"]], ["2026-11-13", "2026-11-14"])
        self.assertEqual([c["date"] for c in d["groups"][1]["cells"] if c["weekend"]], ["2026-11-13", "2026-11-14"])
        self.assertEqual(build.adoption_retention(self.R, dict(X, weekend=[6, 6]))["weekend"], [6, 0])

    def test_weekend_days_are_two_different_days_else_saturday_and_sunday(self):
        self.assertEqual(build.weekend_days([5, 6]), [5, 6])
        self.assertEqual(build.weekend_days([0, 6.0]), [0, 6])
        for bad in (None, [], [6], [6, 6], [4, 5, 6], [7, 0], [-1, 0], [5.5, 6], ["sat", "sun"], [True, 0], "5,6", {"0": 1}):
            self.assertEqual(build.weekend_days(bad), [6, 0], bad)

    def test_retention_by_week_for_long_periods(self):
        r = lambda off, k, users, after, ret=0: {"dev": "desktop", "off": off, "k": k, "users": users, "after": after, "returned": ret}  # noqa: E731
        rows = {"days": 60, "step": 7, "rows": [r(0, 0, 10, 10, 5)] + [r(0, k, int(k == 8), 1) for k in range(1, 9)]
                + [r(3, 0, 2, 2), r(10, 0, 4, 4)]}
        d = build.adoption_retention(build.Results({("retention", "cur"): rows}, False, {}))
        self.assertEqual(d["unit"], "week")
        g = build._groups(rows, "2026-11-14", [6, 0])
        self.assertFalse(any(r["weekend"] or any(c["weekend"] for c in r["cells"]) for r in g))
        self.assertEqual([(r["off"], r["people"], len(r["cells"]), r["date"]) for r in d["groups"]],
                         [(0, 12, 7, None), (7, 4, 6, None)])  # first weeks; no period, no dates
        self.assertEqual(d["groups"][0]["cells"][6]["users"], 1)
        self.assertIsNone(d["first"]["all"]["prev"])


class TestCollectorSQL(unittest.TestCase):
    def test_project_info_names_the_organization_when_there_are_tenants(self):
        def pg(sql, params=None):
            if "tenants" in sql:
                return [{"name": " Northfield Labs "}]
            return [{"name": "Shop", "metadata_1": "plan", **{f"metadata_{i}": None for i in range(2, 11)}}]
        with mock.patch.object(collectors.db, "pg", side_effect=pg):
            info = collectors.project_info(7)
        self.assertEqual((info["name"], info["org"], info["metaKeys"]), ("Shop", "Northfield Labs", {"m1": "plan"}))

        def no_tenants(sql, params=None):
            if "tenants" in sql:
                raise RuntimeError('relation "public.tenants" does not exist')
            return [{"name": "Shop"}]
        with mock.patch.object(collectors.db, "pg", side_effect=no_tenants):
            self.assertEqual(collectors.project_info(7)["org"], "")

    def test_only_shared_saved_searches_become_columns(self):
        seen = []
        with mock.patch.object(collectors.db, "pg", side_effect=lambda sql, params=None: seen.append(sql) or []):
            out, skipped = collectors.segments(collectors.Ctx(7, Scope(7)), (END - 7 * DAY, END))
        self.assertEqual((out, skipped), ([], []))
        self.assertIn("is_public", seen[0])

    def test_frictions_skip_the_issue_tables_when_nothing_was_analysed(self):
        sqls = []
        with mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append(sql) or [{"n": 0}]):
            out = collectors.frictions(collectors.Ctx(7, Scope(7)), (END - 7 * DAY, END))
        self.assertEqual(out, {"analysed": 0, "issues": []})
        self.assertEqual(len(sqls), 1)
        self.assertIn("finetuning.user_journey_data", sqls[0])

    def test_saved_segments_are_read_once_per_window(self):
        reads = []
        c = collectors.Ctx(7, Scope(7))
        with mock.patch.object(collectors.db, "pg", side_effect=lambda sql, params=None: reads.append(sql) or []):
            collectors.segments(c, (END - 7 * DAY, END))
            collectors.segments(c, (END - 7 * DAY, END))
            collectors.segments(c, (END - 14 * DAY, END - 7 * DAY))
        self.assertEqual(len(reads), 2)

    def test_journey_people_reads_analysed_sessions_with_the_largest_segments(self):
        segs = [{"id": "a", "name": "Pros", "sessions": 60, "scope": Scope(7, {"filters": [
                    {"name": "userCountry", "operator": "is", "value": ["DE"]}]}, prefix="s0_")},
                {"id": "b", "name": "Tiny", "sessions": 3, "scope": Scope(7, prefix="s1_")}]
        sqls = []
        rows = [{"id": "1", "person": "u1", "m1": "pro", "g0": 1}, {"id": "2", "person": "", "m1": "", "g0": 0}]
        with mock.patch.object(collectors, "segments", return_value=(segs, [])), \
                mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append((sql, params)) or rows):
            out = collectors.journey_people(collectors.Ctx(7, Scope(7), {"m1": "plan"}), (END - 7 * DAY, END))
        sql, params = sqls[0]
        self.assertIn("finetuning.user_journey_data", sql)
        self.assertIn("AS g0", sql)
        self.assertNotIn("AS g1", sql)  # under MIN_SEGMENT_SESSIONS
        self.assertTrue(any(k.startswith("s0_") for k in params))
        self.assertEqual(out["segments"], [{"key": "g0", "name": "Pros", "sessions": 60}])
        self.assertEqual(out["sessions"]["1"], {"person": "u1", "meta": {"m1": "pro"}, "segments": ["g0"]})
        self.assertEqual(out["sessions"]["2"], {"person": None, "meta": {}, "segments": []})

    def test_retention_uses_weeks_beyond_a_month(self):
        sqls = []
        with mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append(sql) or []):
            self.assertEqual(collectors.retention(collectors.Ctx(7, Scope(7)), (END - 7 * DAY, END))["step"], 1)
            self.assertEqual(collectors.retention(collectors.Ctx(7, Scope(7)), (END - 60 * DAY, END))["step"], 7)
        self.assertIn("intDiv(dateDiff('day', d0, x), 7)", sqls[2])
        self.assertIn("uniqExact(day) AS n", sqls[1])  # people by the days they had a session on
        self.assertIn("count() AS after", sqls[0])  # back on day k or later: the curve's rule
        self.assertIn("ARRAY JOIN range(toUInt64(arrayMax(ks) + 1)) AS k", sqls[0])


def fake_collectors(results, fail=()):
    def make(name):
        def fn(ctx, w):
            if name in fail:
                raise RuntimeError("Code: 159. Timeout exceeded")
            return results[(name, "prev" if w[1] <= END - 7 * DAY else "cur")]
        return fn
    return {k: make(k) for k in collectors.COLLECTORS}


class TestRun(unittest.TestCase):
    AUDIT = {"projectId": 7, "periodDays": 7, "filter": {"filters": []}, "type": "analytics", "inputs": {}, "name": "Weekly"}

    def run_with(self, results, fail=(), audit=None):
        with mock.patch.dict(collectors.COLLECTORS, fake_collectors(results, fail)), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {"m1": "plan"}}):
            return sections.run(audit or self.AUDIT, end_ts=END, log=lambda m: None)

    def test_a_full_report(self):
        r = self.run_with(canned(gap_prev=4))
        self.assertEqual(r["schemaVersion"], 4)
        self.assertIsNone(r["health"])
        self.assertEqual([s["key"] for s in r["sections"]], DATA_KEYS)
        self.assertFalse([s for s in r["sections"] if s.get("error")])
        self.assertEqual(r["meta"]["aiCalls"], 0)
        self.assertTrue(r["meta"]["compare"]["available"])
        self.assertEqual(r["meta"]["period"], {"start": "2026-11-11", "end": "2026-11-17", "days": 7, "requestedDays": 7,
                                               "label": "7 days", "kind": "days", "seriesUnit": "day",
                                               "startAt": "2026-11-11T00:00:00Z", "endAt": "2026-11-18T00:00:00Z",
                                               "clamped": False, "note": "", "gaps": []})
        self.assertEqual(r["meta"]["periodLabel"], "Last 7 days")
        self.assertEqual(r["meta"]["scope"]["kind"], "full")
        self.assertTrue(r["meta"]["compare"]["gaps"])
        self.assertEqual(r["summary"]["headline"], "49 sessions from 20 users in 7 days, up 63.3% on the 7 days before. "
                                                   "28.6% of sessions hit a failed request and 2.0% a JavaScript error.")

    def test_the_creators_weekend_reaches_retention(self):
        by = {s["key"]: s for s in self.run_with(canned(), audit=dict(self.AUDIT, weekend=[5, 6]))["sections"]}
        self.assertEqual(by["adoption.retention"]["data"]["weekend"], [5, 6])
        by = {s["key"]: s for s in self.run_with(canned())["sections"]}
        self.assertEqual(by["adoption.retention"]["data"]["weekend"], [6, 0])

    def test_a_failing_collector_costs_only_its_sections(self):
        r = self.run_with(canned(), fail=("vitals",))
        bad = {s["key"]: s for s in r["sections"] if s.get("error")}
        self.assertEqual(list(bad), ["errors.vitals"])
        self.assertIn("took too long", bad["errors.vitals"]["error"])
        self.assertIsNone(bad["errors.vitals"]["data"])

    def test_a_subset_runs_only_what_it_needs(self):
        seen = []
        res = canned()

        def spy(name):
            def fn(ctx, w):
                seen.append(name)
                return res[(name, "prev" if w[1] <= END - 7 * DAY else "cur")]
            return fn
        audit = dict(self.AUDIT, inputs={"sections": ["ux.numbers"]})
        with mock.patch.dict(collectors.COLLECTORS, {k: spy(k) for k in collectors.COLLECTORS}), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {}}):
            r = sections.run(audit, end_ts=END, log=lambda m: None)
        self.assertEqual(sorted(seen), ["coverage", "coverage", "summary", "summary"])
        self.assertEqual([s["key"] for s in r["sections"]], ["ux.numbers"])

    def test_no_sessions_stops_the_run(self):
        res = canned()
        res[("summary", "cur")] = {"total": {"sessions": 0}, "daily": [None] * 7}
        with self.assertRaises(SystemExit):
            self.run_with(res)


class FakeLLM:
    """Answers each stage from `answers[stage]` (a list tried in order, like retries); counts calls."""

    def __init__(self, answers=None):
        self.answers, self.calls, self.cached, self.stages, self.vars = answers or {}, 0, 0, [], {}

    def prompt(self, name, **variables):
        self.vars[name] = variables
        return name

    def call(self, stage, prompt, model, validate=None, retries=2):
        last = None
        for a in self.answers.get(stage, [])[:retries + 1]:
            self.calls += 1
            self.stages.append(stage)
            d = json.loads(json.dumps(a))
            try:
                if validate:
                    validate(d)
                return d
            except ValueError as e:
                last = e
        raise LLMError(f"stage {stage}: no valid answer ({last})")

    def map(self, stage, prompts, model, validate=None):
        vals = validate if isinstance(validate, list) else [validate] * len(prompts)
        return [self.call(stage, p, model, v) for p, v in zip(prompts, vals)]

    def model_id(self, m):
        return m

    def usage(self):
        return {"provider": "fake", "calls": self.calls, "fromCache": 0}


EV = {"coverage": {"matched": 49, "read": 40, "reviewed": 12}, "source": {"mode": "events"}, "appUrl": "https://app.example.com",
      "sessions": [{"id": "s1", "w": 1.0}, {"id": "s2", "w": 1.0}, {"id": "s3", "w": 2.0}]}
THEME = {"id": "t1", "title": "Board saves fail silently", "description": "Save shows nothing.", "area": "Board", "sessions": 4,
         "reviewed": 12, "estPct": 30.0, "margin": 9.1, "abandonedSessions": 2, "abandonedPct": 50.0, "overallAbandonedPct": 20.0,
         "blockers": 1, "avgSeverity": 2.5, "evidence": [{"sessionId": "s1", "at": "01:10", "note": "clicked Save twice", "kind": "friction"}]}
FAMILY = {"id": "i1", "title": "Auth requests fail", "issueNames": ["bad_request"], "userImpact": "Profile does not load.",
          "likelyCause": "Expired token", "ownerArea": "Auth", "blocksTask": True, "sessions": 5, "pct": 12.5, "severity": "critical",
          "isNewInPeriod": False, "evidence": [{"sessionId": "s2", "at": "00:05", "note": "401 on /api/me", "kind": "issue"}]}
FUNNEL = {"id": "f1", "name": "Create a task", "why": "", "sessionsWithSteps": 30,
          "steps": [{"id": "a", "label": "Open board", "sessions": 30, "pctOfFirst": 100.0, "dropSessions": 10, "dropPct": 33.3,
                     "medianSecToNext": 4}, {"id": "b", "label": "Save task", "sessions": 20, "pctOfFirst": 66.7, "dropSessions": 0,
                                            "dropPct": 0.0, "medianSecToNext": None}]}
STAGE_RESULTS = {
    "steps": {"topSteps": [{"id": "a", "label": "Open board", "sessions": 30, "pct": 75.0}], "loops": [], "sessionsWithSteps": 2,
              "defined": [{"id": "a", "label": "Open board", "means": "Opens a board"}, {"id": "b", "label": "Save task", "means": ""}],
              "label": {"a": "Open board", "b": "Save task"}, "seqs": {"s1": [(1, "a"), (2, "b")], "s3": [(1, "a")]}},
    "review": [{"rw": 1.0, "outcome": "achieved"}, {"rw": 1.0, "outcome": "abandoned"}],
    "themes": {"problems": [THEME], "strengths": [], "jobs": [{"label": "Plan work", "sessions": 2, "estPct": 100.0, "achieved": 1,
                                                              "partial": 0, "abandoned": 1, "unclear": 0}]},
    "funnels": [FUNNEL],
    "issues": [FAMILY],
    "journeys": {"journeys": [{"id": "watch", "name": "Watch a user's session", "means": "", "text": "They search and play a replay.",
                               "sessions": 30, "share": 0.6, "visitsPct": 60, "margin": 9, "estSessions": 29, "users": 12,
                               "usersPct": 70, "outcomes": {"completed": 50, "partly": 30, "dropped": 20}, "outcomeOf": 12,
                               "outcomeBy": "people", "examples": ["Searched a user, played a replay"]}],
                 "cells": {"watch": [60, 80]}, "columns": [{"key": "all", "kind": "all", "name": "All", "sessions": 40},
                                                           {"key": "g0", "kind": "segment", "name": "Pros", "sessions": 25}],
                 "other": {"sessions": 10, "visitsPct": 40}, "people": 17, "read": 40, "matched": 49, "outcomes": True,
                 "overview": "Most people come to watch a user's session (60% of visits, 70% of users).", "unverified": [], "note": "",
                 "filed": {"s1": "watch", "s2": "other"}},
}
SUMMARY = {"headline": "28.6% of sessions hit a failed request; rage clicks hit 14.3% of sessions.",
           "summary": "49 sessions from 20 identified users.",
           "findings": [{"severity": "critical", "title": "Auth requests fail", "detail": "Profile does not load.", "refs": ["i1"],
                         "facts": ["f2"]},
                        {"severity": "major", "title": "Traffic grew", "detail": "Sessions rose to 49.", "refs": [],
                         "facts": ["f1"]}],
           "recommendations": [{"title": "Refresh the token before it expires", "do": "Renew the auth token on the profile page.",
                                "why": "Fixes finding 1.", "effort": "M", "findings": [1]},
                               {"title": "Confirm a saved task", "do": "Show a message after Save on the board.", "why": "Finding 2.",
                                "effort": "S", "findings": [2]}],
           "questions": ["Which accounts are affected? Check the auth logs."],
           "points": [{"figure": "28.6%", "tone": "bad", "lead": "of sessions hit a failed request.", "text": "14 sessions in all."},
                      {"figure": "49", "tone": "good", "lead": "Sessions in the period", "text": "Up 40.0% on the week before."},
                      {"figure": "14.3%", "tone": "bad", "lead": "of sessions had rage clicks.", "text": "Mostly on the board."}],
           "insights": {k: {"text": f"Sessions reached 49 ({k}).", "em": ["49", "not in the text"], "basis": "49 sessions in scope."}
                        for k in ("summary", "frustrations", "quickwins", "groups", "actions", "issues", "unknown")},
           "highlights": {"frustrations": {"rows": [1, 2], "says": "slow down the board."}, "issues": {"rows": [9], "says": "x"}}}


class Hooks:
    def __init__(self):
        self.fractions, self.stop = [], False

    def set(self, f):
        self.fractions.append(f)

    def check(self):
        if self.stop:
            raise worker.Stopped("cancelled")


class TestAISections(unittest.TestCase):
    AUDIT = dict(TestRun.AUDIT, inputs={"sections": DATA_KEYS + AI_KEYS})

    def run_ai(self, audit=None, fail=(), sample=None, hooks=None, answers=None):
        ran, samples, seen_data = [], [], []
        self.seen_data = seen_data
        llm = FakeLLM(answers or {"sections_summary": [SUMMARY]})

        def stage(name):
            real = ai_sections.STAGE_FNS[name]

            def fn(ev, out, failed, ai, summary_input, data):
                ran.append(name)
                if name == "summary":
                    return real(ev, out, failed, ai, summary_input, data)
                if name == "journeys":
                    seen_data.append(data)
                ai.llm.calls += 2  # two model answers per canned stage
                if name in fail:
                    raise LLMError(f"stage {name}: no valid answer")
                if hooks and name == "journeys":
                    hooks.stop = True
                    raise worker.Stopped("cancelled")
                return STAGE_RESULTS[name]
            return fn

        def take_sample(audit, end_ts):
            samples.append((audit, end_ts))
            return sample(audit) if sample else EV
        ai = ai_sections.AI(llm, take_sample)
        with mock.patch.dict(collectors.COLLECTORS, fake_collectors(canned())), \
                mock.patch.dict(ai_sections.STAGE_FNS, {k: stage(k) for k in ai_sections.STAGE_FNS}), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {"m1": "plan"}}):
            r = sections.run(audit or self.AUDIT, end_ts=END, log=lambda m: None, ai=ai, hooks=hooks)
        return r, ran, samples, llm

    def test_every_stage_runs_once_and_sections_share_them(self):
        r, ran, samples, llm = self.run_ai()
        self.assertEqual(ran, ["steps", "journeys", "summary"])
        self.assertEqual(self.seen_data, [{"journeyPeople": JOURNEY_PEOPLE}])  # the stage reads the people collector
        self.assertEqual(len(samples), 1)
        self.assertIsNone(samples[0][0]["type"])           # the sample runs no type modules
        self.assertEqual(samples[0][1], END)               # and ends where the report's period ends
        by = {s["key"]: s for s in r["sections"]}
        self.assertEqual([s["key"] for s in r["sections"]], ALL_KEYS)
        self.assertFalse([k for k, s in by.items() if s.get("error")])
        self.assertEqual(by["ux.quickwins"]["aiCalls"], 1)  # the summary stage's one call
        self.assertEqual(by["journeys.overview"]["aiCalls"], 2)
        self.assertEqual(by["journeys.popular"]["aiCalls"], 2)  # the same stage as the overview
        self.assertEqual(by["journeys.actions"]["aiCalls"], 2)  # the steps stage
        self.assertEqual(r["meta"]["aiCalls"], 5)          # shared stages counted once
        self.assertEqual(r["meta"]["sample"], {"mode": "events", "matched": 49, "read": 40, "reviewed": 12})
        self.assertEqual(r["method"]["ai"]["calls"], 5)
        ov, pop, act = (by[k]["data"] for k in ("journeys.overview", "journeys.popular", "journeys.actions"))
        self.assertEqual(ov["text"], "Most people come to watch a user's session (60% of visits, 70% of users).")
        self.assertEqual((ov["top"]["name"], ov["top"]["visitsPct"]), ("Watch a user's session", 60))
        self.assertEqual(pop["journeys"][0]["cells"], [60, 80])
        self.assertEqual(pop["restPct"], 40)
        self.assertNotIn("share", pop["journeys"][0])
        # common actions: reach over every session read (s2 has no step), weighted (s3 counts double)
        self.assertEqual([(a["label"], a["pct"], a["estSessions"]) for a in act["actions"]],
                         [("Open board", 75, 37), ("Save task", 25, 12)])
        self.assertEqual(act["actions"][0]["means"], "Opens a board")
        self.assertEqual(by["ux.quickwins"]["data"]["unverified"], [])
        self.assertEqual(r["summary"]["headline"], SUMMARY["headline"])  # checked, so it leads the list and the email
        self.assertEqual(r["summary"]["findings"][0]["severity"], "critical")
        # the executive summary slide and the insight slides
        self.assertEqual([p["figure"] for p in r["summary"]["points"]], ["28.6%", "49", "14.3%"])
        self.assertEqual(r["summary"]["insight"], {"text": "Sessions reached 49 (summary).", "em": ["49"], "basis": "49 sessions in this report."})  # the model's "in scope", reworded
        self.assertEqual(by["ux.frustrations"]["insight"]["text"], "Sessions reached 49 (frustrations).")
        self.assertEqual(by["ux.quickwins"]["insight"]["text"], "Sessions reached 49 (quickwins).")
        self.assertEqual(by["journeys.popular"]["groupsInsight"]["text"], "Sessions reached 49 (groups).")
        self.assertEqual(by["journeys.actions"]["insight"]["text"], "Sessions reached 49 (actions).")
        self.assertEqual(by["journeys.issues"]["insight"]["text"], "Sessions reached 49 (issues).")
        fr = by["ux.frustrations"]["data"]
        self.assertEqual([r.get("hl", False) for r in fr["rows"]], [True, True, False, False])
        self.assertEqual(fr["facts"][0], {"value": "2 of 4", "label": "slow down the board"})
        self.assertNotIn("highlight", by["journeys.issues"]["data"])  # one row is not a group
        self.assertEqual(by["journeys.issues"]["data"]["rows"][0]["journeys"], ["Watch a user's session"])  # its sessions' journey
        self.assertEqual(pop["facts"][:2], [{"value": "60%", "label": "of visits watch a user's session"},
                                            {"value": "1", "label": "journeys named by AI"}])
        self.assertEqual(pop["groupFacts"], [{"value": "80%", "label": "of Pros visits: watch a user's session"}])
        self.assertEqual(act["facts"][0], {"value": "75%", "label": "of sessions open board"})
        self.assertEqual(by["ux.quickwins"]["data"]["facts"], [{"value": "2", "label": "quick wins, smallest effort first"},
                                                              {"value": "1", "label": "small: a copy or config change"},
                                                              {"value": "1", "label": "medium: one feature area each"}])
        self.assertEqual(llm.vars["sections_summary"]["insight_keys"].count("\n") + 1, 6)  # every slide with an insight

    def test_the_summary_reads_the_reports_numbers_and_never_people(self):
        _, _, _, llm = self.run_ai()
        v = llm.vars["sections_summary"]
        self.assertIn("f1: The report covers 2026-11-11 to 2026-11-17 (7 days), full traffic", v["facts"])
        self.assertIn("Sessions: 49, up 40.0% from 35 in the previous 7 days.", v["facts"])
        self.assertEqual(v["facts"].count("Crashes: 0.0% of sessions"), 1)  # shown by two sections, one fact
        self.assertIn("Failed requests (4xx/5xx): 28.6% of sessions (14 sessions), up 8.6 points from 20.0%", v["facts"])
        self.assertIn("LCP (Largest contentful paint): desktop p75 2.50 s, 75% good and 10% poor", v["facts"])
        self.assertIn("random sample of 40 of the 49 sessions", v["facts"])
        self.assertNotIn("a@example.com", v["facts"])  # user lists stay out of the model's input
        self.assertIn("Watch a user's session | est. 60% of visits, 70% of users | 50% completed, 30% partly, 20% dropped off"
                      " | share of each group's visits: all sessions 60%; Pros 80%", v["journeys"])
        self.assertIn("Open board | 75% of sessions", v["actions"])
        self.assertIn('Issue "Slow board" (Slowness): Low impact; seen in 9 of the 40 sessions analysed in this period (22.5%)',
                      v["facts"])
        self.assertIn('"Upload fails" (Errors): Low impact; seen in 1 of the 40 sessions analysed in this period (2.5%), marked critical',
                      v["facts"])
        self.assertIn("1 | Slow board | Low impact, seen in 22.5% of the 40 sessions analysed | The board takes long to load.",
                      v["frustrations"])
        self.assertIn("Web analytics, referrers: 61.2% of sessions come from app.example.com, the same site", v["facts"])
        self.assertNotIn("Melonade estimates", v["facts"])
        self.assertIn("Sections the reader sees: Web analytics: Numbers, Tops;", v["audit"])
        self.assertIn('Friction "Save button unresponsive" (UI/UX): Low impact; seen in 6 of the 40 sessions analysed',
                      v["facts"])
        self.assertIn('Feature "/:id/board" (page): used by 35 of 40 people (87.5%), 30.0% of all interactions', v["facts"])
        self.assertIn("19 unique people had a session in the period; 8 (42.1%) came back on at least one other day", v["facts"])
        self.assertIn("desktop 46.7% of 15, down 3.3 points from 50.0% in the previous 7 days", v["facts"])

    def test_a_data_only_report_reads_no_sample_and_calls_no_model(self):
        r, ran, samples, llm = self.run_ai(audit=TestRun.AUDIT)
        self.assertEqual((ran, samples, llm.calls), ([], [], 0))
        self.assertEqual(r["meta"]["aiCalls"], 0)
        self.assertEqual(r["method"]["ai"], {"calls": 0})

    def test_the_summary_alone_needs_no_sample(self):
        r, ran, samples, llm = self.run_ai(audit=dict(TestRun.AUDIT, inputs={"sections": ["web.numbers", "ux.quickwins"]}))
        self.assertEqual((ran, samples), (["summary"], []))
        self.assertEqual(llm.vars["sections_summary"]["journeys"], "(not part of this report)")
        self.assertEqual(llm.vars["sections_summary"]["insight_keys"].count('"'), 4)  # the summary's and quick wins' insights
        self.assertIsNone(r["meta"]["sample"])

    def test_quick_wins_alone_share_the_summary_call_and_sort_by_effort(self):
        answer = dict(SUMMARY, headline="Rage clicks hit 14.3% of sessions.", summary="49 sessions.",
                      findings=[{"severity": "major", "title": "Save does nothing", "detail": "Melonade saw it in 6 of the 40 sessions it analysed.",
                                 "refs": [], "facts": ["f2"]},
                                {"severity": "minor", "title": "Rage clicks", "detail": "14.3% of sessions.", "refs": [], "facts": ["f1"]}],
                      points=[{"figure": "14.3%", "tone": "bad", "lead": "of sessions had rage clicks.", "text": "In 7 sessions."},
                              {"figure": "49", "tone": "neutral", "lead": "sessions in the period", "text": "From 20 identified users."},
                              {"figure": "6", "tone": "bad", "lead": "sessions where Save did nothing", "text": "Of the 40 analysed."}])
        r, ran, samples, llm = self.run_ai(audit=dict(TestRun.AUDIT, inputs={"sections": ["ux.numbers", "ux.quickwins"]}),
                                           answers={"sections_summary": [answer]})
        self.assertEqual((ran, samples, llm.calls), (["summary"], [], 1))
        self.assertIn('Friction "Save button unresponsive"', llm.vars["sections_summary"]["facts"])  # read for the model only
        self.assertEqual([s["key"] for s in r["sections"]], ["ux.numbers", "ux.quickwins"])
        qw = r["sections"][1]["data"]
        self.assertEqual([i["effort"] for i in qw["items"]], ["S", "M"])
        self.assertEqual(qw["items"][0]["do"], "Show a message after Save on the board.")
        self.assertEqual(set(qw["items"][0]), {"title", "do", "effort"})  # what to do, nothing more
        self.assertIsNone(r["meta"]["sample"])

    def test_an_unreachable_model_costs_only_the_ai_sections(self):
        audit = dict(TestRun.AUDIT, inputs={"sections": ["web.numbers", "ux.numbers", "ux.quickwins", "journeys.popular"]})
        seen = []

        def spy(name):
            def fn(ctx, w):
                seen.append(name)
                return canned()[(name, "prev" if w[1] <= END - 7 * DAY else "cur")]
            return fn
        with mock.patch.dict(collectors.COLLECTORS, {k: spy(k) for k in collectors.COLLECTORS}), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {}}):
            r = sections.run(audit, end_ts=END, log=lambda m: None, ai=None, ai_unavailable=LLMError("no valid AWS session"))
            with self.assertRaises(SystemExit):  # nothing to show without the model
                sections.run(dict(TestRun.AUDIT, inputs={"sections": ["ux.quickwins"]}), end_ts=END, log=lambda m: None,
                             ai=None, ai_unavailable=LLMError("no valid AWS session"))
        by = {s["key"]: s for s in r["sections"]}
        self.assertFalse(by["web.numbers"].get("error"))
        self.assertIsNotNone(by["ux.numbers"]["data"])
        for k in ("ux.quickwins", "journeys.popular"):
            self.assertEqual(by[k]["error"], sections.AI_UNAVAILABLE)
            self.assertEqual(by[k]["aiCalls"], 0)
        self.assertNotIn("sample", seen)
        self.assertEqual(r["meta"]["aiCalls"], 0)

    def test_ai_sections_without_a_model_stop_the_run(self):
        with mock.patch.dict(collectors.COLLECTORS, fake_collectors(canned())), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {}}):
            with self.assertRaises(SystemExit):
                sections.run(self.AUDIT, end_ts=END, log=lambda m: None)

    def test_a_failed_stage_costs_only_the_sections_that_need_it(self):
        r, ran, _, llm = self.run_ai(fail=("journeys",))
        self.assertEqual(ran, ["steps", "journeys", "summary"])  # the others still run
        bad = {s["key"] for s in r["sections"] if s.get("error")}
        self.assertEqual(bad, {"journeys.overview", "journeys.popular"})
        self.assertIn("could not be written", next(s for s in r["sections"] if s["key"] == "journeys.popular")["error"])
        self.assertEqual(llm.vars["sections_summary"]["journeys"], "(not available: this step did not complete)")

    def test_a_sample_that_cannot_be_read_costs_only_the_sections_that_read_it(self):
        def none(audit):
            raise SystemExit("The audit matches no sessions in this period. Nothing to report.")
        facts_only = dict(SUMMARY, headline="28.6% of sessions hit a failed request.",
                          findings=[dict(f, refs=[], facts=["f2"], detail="") for f in SUMMARY["findings"]])
        r, ran, _, _ = self.run_ai(sample=none, answers={"sections_summary": [facts_only]})
        self.assertEqual(ran, ["summary"])
        errs = {s["key"]: s.get("error") for s in r["sections"] if s.get("error")}
        self.assertEqual(set(errs), {"journeys.overview", "journeys.popular", "journeys.actions"})
        self.assertIn("matches no sessions", errs["journeys.actions"])

    def test_the_worker_bar_moves_inside_ai_stages_from_where_the_collectors_stop(self):
        run = worker.Run(FakeStore(), {"audit_id": "x", "project_id": 7, "sample_size": 100}, 60, threading.Event())
        ai_sections.run_stages([], None, None, None, lambda: ([], ""), hooks=run, span=(0.3, 0.92))
        run.planned("steps_map", 10)
        run.after("steps_map")
        self.assertGreater(run.fraction, 0.3)
        self.assertLess(run.fraction, 0.92)

    def test_a_cancel_ends_the_run_instead_of_failing_a_section(self):
        hooks = Hooks()
        with self.assertRaises(worker.Stopped):
            self.run_ai(hooks=hooks)
        self.assertLessEqual(max(hooks.fractions), sections.AI_END)


class TestSummaryNumbers(unittest.TestCase):
    FACTS = [{"id": "f1", "text": "Sessions: 49, up 63.3% from 30 in the previous 7 days."},
             {"id": "f2", "text": "Failed requests (4xx/5xx): 28.6% of sessions (14 sessions)."}]
    ANSWER = {"headline": "Sessions rose 63.3% to 49.", "summary": "28.6% of sessions hit a failed request.",
              "findings": [{"severity": "major", "title": "Failed requests", "detail": "14 sessions.", "facts": ["f2"]},
                           {"severity": "minor", "title": "Traffic grew", "detail": "Up 63.3%.", "facts": ["f1"]}],
              "recommendations": [{"title": "Fix the request", "why": "Finding 1.", "effort": "S", "findings": [1]}],
              "points": [{"figure": "+63.3%", "tone": "good", "lead": "Sessions rose to 49", "text": "From 30."},
                         {"figure": "28.6%", "tone": "bad", "lead": "of sessions hit a failed request.", "text": "14 sessions."},
                         {"figure": "14", "tone": "bad", "lead": "sessions with a failed request", "text": "Of 49."}],
              "insights": {"summary": {"text": "Sessions rose 63.3%, but 28.6% hit a failed request.", "em": ["63.3%"],
                                       "basis": "14 of 49 sessions."}}}

    def write(self, answers, keys=()):
        llm = FakeLLM(answers)
        inp = {"facts": self.FACTS, "about": "Report for project 7.", "keys": list(keys), "frictions": None, "issues": None}
        return ai_sections.write_summary({}, set(), ai_sections.AI(llm, None), None, inp), llm

    def test_a_number_not_in_the_facts_is_sent_back(self):
        bad = dict(self.ANSWER, headline="Sessions rose 64% to 49.")
        s, llm = self.write({"sections_summary": [bad, self.ANSWER]})
        self.assertEqual(llm.stages, ["sections_summary", "sections_summary"])
        self.assertEqual(s["unverified"], [])
        self.assertEqual(s["headline"], "Sessions rose 63.3% to 49.")

    def test_ids_in_sentences_are_sent_back(self):
        leaky = dict(self.ANSWER, summary="28.6% of sessions hit a failed request (f2).")
        s, llm = self.write({"sections_summary": [leaky, self.ANSWER]})
        self.assertEqual(len(llm.stages), 2)

    def test_still_wrong_after_retries_is_kept_and_flagged(self):
        bad = dict(self.ANSWER, headline="Sessions rose 64% to 49.")
        s, llm = self.write({"sections_summary": [bad, bad, bad], "sections_summary_unchecked": [bad]})
        self.assertEqual(s["unverified"], [{"field": "headline", "number": "64"}])
        self.assertEqual(llm.stages[-1], "sections_summary_unchecked")

    def test_facts_a_finding_cites_must_exist(self):
        ghost = dict(self.ANSWER, findings=[dict(f, facts=["f9", "f2"]) for f in self.ANSWER["findings"]])
        s, llm = self.write({"sections_summary": [ghost]})
        self.assertEqual(s["findings"][0]["facts"], ["Failed requests (4xx/5xx): 28.6% of sessions (14 sessions)."])

    def test_at_most_five_quick_wins_the_models_first_five(self):
        recs = [{"title": f"Fix thing {i}", "do": "Change it.", "why": "Finding 1.", "effort": "LMSMSLS"[i - 1], "findings": [1]}
                for i in range(1, 8)]
        recs[5]["do"] = "Cut the 77% of failures."  # a number in no fact, in one that is dropped anyway
        ins = dict(self.ANSWER["insights"], quickwins={"text": "Fix the request first.", "em": []})
        s, llm = self.write({"sections_summary": [dict(self.ANSWER, recommendations=recs, insights=ins)]}, keys=["ux.quickwins"])
        self.assertEqual(len(llm.stages), 1, "a dropped recommendation must not send the answer back")
        self.assertEqual([r["title"] for r in s["recommendations"]], [f"Fix thing {i}" for i in range(1, 6)])
        q = ai_sections.quickwins_section({"summary": s}, None)
        self.assertEqual(len(q["items"]), 5)
        self.assertEqual([w["effort"] for w in q["items"]], ["S", "S", "M", "M", "L"])
        self.assertEqual(q["facts"][0], {"value": "5", "label": "quick wins, smallest effort first"})

    def test_points_and_insights_are_checked_like_the_rest(self):
        bad = dict(self.ANSWER, points=[dict(p, figure="71%") for p in self.ANSWER["points"]])
        s, llm = self.write({"sections_summary": [bad, self.ANSWER]})
        self.assertEqual(len(llm.stages), 2)  # 71% is in no fact
        self.assertEqual(s["points"][0], {"figure": "+63.3%", "tone": "good", "lead": "Sessions rose to 49", "text": "From 30."})
        both = dict(self.ANSWER, insights=dict(self.ANSWER["insights"], quickwins={"text": "Fix the request first.", "em": []}))
        s, llm = self.write({"sections_summary": [self.ANSWER, both]}, keys=["ux.quickwins"])
        self.assertEqual(len(llm.stages), 2)  # the quick wins slide's insight was missing
        self.assertEqual(s["insights"]["quickwins"], {"text": "Fix the request first.", "em": [], "basis": ""})
        toned = dict(self.ANSWER, points=[dict(p, tone="great") for p in self.ANSWER["points"]])
        s, llm = self.write({"sections_summary": [toned, self.ANSWER]})
        self.assertEqual(len(llm.stages), 2)
        self.assertEqual(s["insights"]["summary"]["em"], ["63.3%"])


def journey_sample():
    """60 sessions Melonade described: 36 watch a replay (weight 0.5, 18 people, all in segment Pros and plan "pro"), 14 set up
    the tracker (weight 2, 7 people with two sessions each, plan "free"), 10 idle (weight 1, 5 without a person). Every
    session has its own m2 (an e-mail-like identifier)."""
    sessions, ppl = [], {}
    for i in range(60):
        sid = f"s{i:02d}"
        if i < 36:
            kind, w, person, labels = "watch", 0.5, f"p{10 + i // 2}", ["navigation"]
        elif i < 50:
            kind, w, person = "setup", 2.0, f"p{(i - 36) // 2}"
            labels = ["drop_off"] if i in (36, 37, 39) else ["workflow_completed"] if i == 38 else ["onboarding"]
        else:
            kind, w, person, labels = "idle", 1.0, (None if i < 55 else f"p{30 + i - 55}"), ["drop_off"]
        sessions.append({"id": sid, "w": w, "labels": labels, "summary": f"{kind} session {i}", "journey": f"The user did {kind}."})
        ppl[sid] = {"person": person, "meta": {k: v for k, v in (("m1", {"watch": "pro", "setup": "free"}.get(kind)),
                                                                   ("m2", f"user{i}@x.io")) if v},
                    "segments": ["g0"] if kind == "watch" else ["g1"] if i in (50, 51, 52) else []}
    ev = {"audit": {"id": "a1", "name": "Weekly", "projectId": 7}, "coverage": {"matched": 1000, "read": 60, "analysedInScope": 60},
          "source": {"mode": "journeys"}, "sessions": sessions, "filterDescription": [], "period": {"effectiveDays": 7}}
    people = {"segments": [{"key": "g0", "name": "Pros", "sessions": 400}, {"key": "g1", "name": "Tiny", "sessions": 60}],
              "metaKeys": {"m1": "plan", "m2": "email"}, "sessions": ppl}
    return ev, people


class TestJourneysStage(unittest.TestCase):
    DEFINE = {"journeys": [{"id": "watch_session", "name": "Watch a user's session", "means": "Plays replays"},
                           {"id": "set_up", "name": "Set up the tracker", "means": ""}]}
    MAP = {str(i + 1): "watch_session" if i < 36 else "set_up" if i < 50 else "other" for i in range(60)}
    WRITE = {"overview": "The most common journey is setting up the tracker (50% of visits, 23% of users).",
             "journeys": {"j1": "People copy the snippet; 1 in 7 finishes.", "j2": "People search for a user and play replays."}}

    def run_stage(self, write=None, people=True):
        ev, ppl = journey_sample()
        llm = FakeLLM({"journeys_define": [self.DEFINE], "journeys_map": [self.MAP],
                       "journeys_write": write or [self.WRITE], "journeys_write_unchecked": [self.WRITE]})
        out = ai_sections.STAGE_FNS["journeys"](ev, {}, set(), ai_sections.AI(llm, None), None,
                                                {"journeyPeople": ppl if people else None})
        return out, llm

    def test_shares_are_weighted_and_people_counted_once(self):
        out, llm = self.run_stage()
        self.assertEqual(llm.stages, ["journeys_define", "journeys_map", "journeys_write"])
        setup, watch = out["journeys"]  # weighted: setup is 28 of 56, watch 18 of 56 although watch has more sessions
        self.assertEqual((setup["name"], setup["visitsPct"], setup["estSessions"], setup["margin"]), ("Set up the tracker", 50, 500, 15))
        self.assertEqual((watch["visitsPct"], watch["sessions"], watch["usersPct"], watch["users"]), (32, 36, 60, 18))
        self.assertEqual((setup["users"], setup["usersPct"]), (7, 23))  # 7 of the 30 people
        self.assertEqual(out["other"], {"sessions": 10, "visitsPct": 18})
        # by person, the best outcome: p0 dropped twice, p1 dropped then completed, p2..p6 neither
        self.assertEqual(setup["outcomes"], {"completed": 14, "partly": 71, "dropped": 14})
        self.assertEqual((setup["outcomeOf"], setup["outcomeBy"]), (7, "people"))
        self.assertEqual(out["overview"], self.WRITE["overview"])
        self.assertEqual(setup["text"], "People copy the snippet; 1 in 7 finishes.")

    def test_split_by_large_segments_and_group_like_metadata(self):
        out, llm = self.run_stage()
        self.assertEqual([(c["kind"], c["name"], c["sessions"]) for c in out["columns"]],
                         [("all", "All", 60), ("segment", "Pros", 36), ("meta", "pro", 36)])  # Tiny, "free" too small; m2 an id
        self.assertEqual(out["columns"][2]["metaKey"], "plan")
        self.assertEqual(out["cells"]["set_up"], [50, 0, 0])
        self.assertEqual(out["cells"]["watch_session"], [32, 100, 100])
        self.assertTrue(out["columns"][1]["few"])  # 36 sessions read
        facts = llm.vars["journeys_write"]["journeys"]
        self.assertIn("no segment differs clearly", facts)  # Pros has too few sessions read to compare
        self.assertNotIn("pro\"", facts.replace('"Pros"', ""))  # metadata values stay out of the model's input
        self.assertNotIn("@x.io", facts + llm.vars["journeys_define"]["summaries"])

    def test_segment_differences_are_decided_in_code(self):
        from audits.engine.sections import journeys
        j = {"name": "Browse replays", "visitsPct": 37, "margin": 6, "estSessions": 485, "usersPct": 35, "users": 59,
             "outcomes": None, "means": "", "examples": ["x"]}
        cols = [{"kind": "all", "name": "All", "sessions": 280}, {"kind": "segment", "name": "401 Errors", "sessions": 27},
                {"kind": "segment", "name": "Power", "sessions": 120}, {"kind": "segment", "name": "Trial", "sessions": 90},
                {"kind": "meta", "name": "free", "metaKey": "plan", "sessions": 142}]
        line = journeys.journey_line("j1", j, cols, [37, 15, 52, 22, 70])
        self.assertIn('more common in the "Power" segment: 52% of its visits against 37% overall', line)
        self.assertIn('less common in the "Trial" segment: 22% of its visits against 37% overall', line)
        self.assertNotIn("401 Errors", line)  # 27 sessions read: too few to compare
        self.assertNotIn("free", line)  # metadata values never reach the model
        self.assertIn("no segment differs clearly", journeys.journey_line("j1", j, cols, [37, 40, 41, 30, 70]))

    def test_without_people_the_shares_stand_and_outcomes_count_sessions(self):
        out, _ = self.run_stage(people=False)
        setup = out["journeys"][0]
        self.assertEqual((setup["visitsPct"], setup["usersPct"], setup["outcomeBy"]), (50, None, "sessions"))
        self.assertEqual([c["key"] for c in out["columns"]], ["all"])

    def test_a_number_not_in_the_journeys_is_sent_back_then_flagged(self):
        bad = dict(self.WRITE, overview="Setting up the tracker is 55% of visits.")
        out, llm = self.run_stage(write=[bad, self.WRITE])
        self.assertEqual(llm.stages[-2:], ["journeys_write", "journeys_write"])
        self.assertEqual(out["unverified"], [])
        out, llm = self.run_stage(write=[bad, bad, bad])
        self.assertEqual(llm.stages[-1], "journeys_write_unchecked")
        out2, _ = self.run_stage(write=[dict(self.WRITE, journeys={"j1": "See j2.", "j2": "x"}), self.WRITE])
        self.assertEqual(out2["journeys"][0]["text"], self.WRITE["journeys"]["j1"])  # ids in sentences are sent back

    def test_too_few_described_sessions_name_no_journey(self):
        ev, ppl = journey_sample()
        ev["source"]["mode"] = "events"
        ev["coverage"]["analysedInScope"] = 12
        llm = FakeLLM({})
        out = ai_sections.STAGE_FNS["journeys"](ev, {}, set(), ai_sections.AI(llm, None), None, {"journeyPeople": ppl})
        self.assertEqual((out["journeys"], llm.calls), ([], 0))
        self.assertIn("fewer than the 40 needed", out["note"])


class TestCommonActions(unittest.TestCase):
    """Common actions list actions only; navigation still counts in the back-and-forth fact."""
    STEPS = {"defined": [{"id": "list", "label": "View the list", "means": "", "kind": "navigation"},
                         {"id": "open", "label": "Open an item", "means": "", "kind": "navigation"},
                         {"id": "back", "label": "Go back to the list", "means": "", "kind": "navigation"},
                         {"id": "play", "label": "Play a replay", "means": "Plays it", "kind": "action"},
                         {"id": "filter", "label": "Filter the list", "means": "", "kind": "action"}],
             "sessionsWithSteps": 6}

    def run_section(self, seqs, defined=None):
        from audits.engine.sections import journeys
        st = dict(self.STEPS, seqs={k: list(enumerate(v)) for k, v in seqs.items()})
        if defined is not None:
            st["defined"] = defined
        st["label"] = {d["id"]: d["label"] for d in st["defined"]}
        ev = {"sessions": [{"id": f"s{i}", "w": 1.0} for i in range(10)], "coverage": {"matched": 1000}}
        return journeys.actions_section({"steps": st}, ev, None)

    SEQS = {"s0": ["list", "open", "back", "open", "back"], "s1": ["list", "open", "back", "open", "back", "play"],
            "s2": ["list", "open", "back", "open", "back"], "s3": ["list", "open", "play", "filter"],
            "s4": ["list", "filter"], "s5": ["list"]}   # s6..s9 read, no step

    def test_navigation_is_left_out_of_the_list(self):
        d = self.run_section(self.SEQS)
        self.assertEqual([(a["label"], a["pct"], a["estSessions"]) for a in d["actions"]],
                         [("Filter the list", 20, 200), ("Play a replay", 20, 200)])
        self.assertEqual([n["label"] for n in d["navigation"]], ["View the list", "Open an item", "Go back to the list"])

    def test_facts_are_the_top_actions_and_the_back_and_forth(self):
        d = self.run_section(self.SEQS)
        self.assertEqual(d["backAndForth"]["sessions"], 3)  # s0, s1, s2: open, back, open, back
        self.assertEqual((d["backAndForth"]["from"], d["backAndForth"]["to"]), ("Open an item", "Go back to the list"))
        self.assertEqual(d["facts"], [
            {"value": "20%", "label": "of sessions filter the list"},
            {"value": "20%", "label": "play a replay"},
            {"value": "30%", "label": "of sessions go back and forth: open an item ⇄ go back to the list"},
            {"value": "10", "label": "sessions read, of 1,000"}])

    def test_a_back_and_forth_needs_enough_sessions(self):
        d = self.run_section({"s0": ["open", "back", "open", "back"], "s1": ["open", "back", "open"], "s2": ["play"]})
        self.assertIsNone(d["backAndForth"])
        self.assertEqual([f["label"] for f in d["facts"]], ["of sessions play a replay", "sessions read, of 1,000"])

    def test_steps_without_a_kind_are_all_actions(self):
        defined = [{k: v for k, v in s.items() if k != "kind"} for s in self.STEPS["defined"]]
        d = self.run_section(self.SEQS, defined)
        self.assertEqual(d["actions"][0]["label"], "View the list")
        self.assertEqual(d["navigation"], [])

    def test_only_navigation_names_no_action(self):
        d = self.run_section({"s0": ["list", "open"], "s1": ["list"]})
        self.assertEqual(d["actions"], [])
        self.assertIn("navigation", d["note"])


class FakeStore:
    def __init__(self):
        self.finished, self.failed = None, None

    def heartbeat(self, pid, aid, processed, claimed_at=None):
        return True

    def finish(self, pid, aid, report, html_key=None, pdf_key=None, metadata=None, claimed_at=None):
        self.finished = (report, html_key)
        self.metadata = metadata
        return True

    def fail(self, pid, aid, cause, metadata=None, claimed_at=None):
        self.failed = cause
        self.metadata = metadata
        return True

    def release(self, pid, aid, claimed_at=None):
        return True


class FakeS3:
    def __init__(self):
        self.put = {}

    def put_object(self, Bucket, Key, Body, ContentType):
        self.put[Key] = Body


class TestWorkerPath(unittest.TestCase):
    def test_an_analytics_audit_runs_without_collect_or_ai(self):
        store, s3 = FakeStore(), FakeS3()
        w = worker.Worker(store, worker.Settings(heartbeat_s=60, bucket="b", pdf=False), outputs=Outputs("b", s3=s3, pdf=False))
        a = {"audit_id": "00000000-0000-0000-0000-000000000001", "project_id": 7, "report_type": "analytics", "name": "Weekly",
             "sample_size": 0, "notify": False, "attempts": 1}
        report = {"schemaVersion": 4, "health": None, "meta": {"title": "Weekly", "period": {"days": 7}}, "sections": [],
                  "summary": {"headline": "49 sessions.", "findings": []}, "reportType": {"title": "Analytics report"}}
        with mock.patch.object(worker.collect, "resolve_audit", return_value=dict(TestRun.AUDIT)) as res, \
                mock.patch.object(worker.sections, "run", return_value=report) as run, \
                mock.patch.object(worker.collect, "collect") as col, mock.patch.object(worker.analyze, "analyze") as ana:
            self.assertEqual(w.run_audit(a), "ready")
        res.assert_called_once()
        run.assert_called_once()
        self.assertIsNone(run.call_args.kwargs["ai"])  # no model client, no sample
        col.assert_not_called()
        ana.assert_not_called()
        self.assertIsNone(store.failed)
        html = s3.put[store.finished[1]].decode() if isinstance(s3.put[store.finished[1]], bytes) else open(s3.put[store.finished[1]]).read()
        self.assertIn("const REPORTS = [", html)
        self.assertIn('id="deck"', html)  # the sections template (the slide deck), not the AI report's


    def test_an_analytics_audit_with_ai_sections_gets_a_model_client_with_the_runs_hooks(self):
        store, s3 = FakeStore(), FakeS3()
        w = worker.Worker(store, worker.Settings(heartbeat_s=60, bucket="b", pdf=False, model="sonnet", fast_model="haiku"),
                          outputs=Outputs("b", s3=s3, pdf=False))
        a = {"audit_id": "00000000-0000-0000-0000-000000000002", "project_id": 7, "report_type": "analytics", "name": "Weekly",
             "sample_size": 500, "notify": False, "attempts": 1}
        audit = dict(TestAISections.AUDIT, sampleSize=500, reviewDepth=60)
        report = {"schemaVersion": 4, "health": None, "meta": {"title": "Weekly", "period": {"days": 7}}, "sections": [],
                  "summary": {"headline": "x", "findings": []}, "reportType": {"title": "Analytics report"}}
        made = []

        class LLMSpy:
            def __init__(self, cache_dir, workers, provider, region=None, hooks=None):
                made.append(hooks)

        def fake_run(audit, hooks=None, ai=None, log=None, ai_unavailable=None):
            ai.sample(dict(audit, type=None), END)  # the sample reads through collect with the resolved audit
            return report
        with mock.patch.object(worker.collect, "resolve_audit", return_value=audit), \
                mock.patch.object(worker, "LLM", LLMSpy), mock.patch.object(worker.sections, "run", side_effect=fake_run), \
                mock.patch.object(worker.collect, "collect", return_value=EV) as col, mock.patch.object(worker.analyze, "analyze") as ana:
            self.assertEqual(w.run_audit(a), "ready")
        self.assertEqual(len(made), 1)
        self.assertIsInstance(made[0], worker.Run)  # a cancel stops the next model call
        self.assertEqual(col.call_args.kwargs["audit"]["type"], None)
        self.assertEqual(col.call_args.args[0].end_ts, END)
        ana.assert_not_called()

    def test_without_a_model_session_the_report_is_made_without_the_ai_sections(self):
        store, s3 = FakeStore(), FakeS3()
        w = worker.Worker(store, worker.Settings(heartbeat_s=60, bucket="b", pdf=False), outputs=Outputs("b", s3=s3, pdf=False))
        a = {"audit_id": "00000000-0000-0000-0000-000000000003", "project_id": 7, "report_type": "analytics", "name": "Weekly",
             "sample_size": 500, "notify": False, "attempts": 1}
        audit = dict(TestAISections.AUDIT, sampleSize=500, reviewDepth=60)
        report = {"schemaVersion": 4, "health": None, "meta": {"title": "Weekly", "period": {"days": 7}}, "sections": [],
                  "summary": {"headline": "x", "findings": []}, "reportType": {"title": "Analytics report"}}
        calls = []

        def no_session(*args, **kw):
            raise LLMError("no valid AWS session")

        def fake_run(audit, hooks=None, ai=None, log=None, ai_unavailable=None):
            calls.append((ai, ai_unavailable))
            return report
        with mock.patch.object(worker.collect, "resolve_audit", return_value=audit), \
                mock.patch.object(worker, "LLM", side_effect=no_session), mock.patch.object(worker.sections, "run", side_effect=fake_run):
            self.assertEqual(w.run_audit(a), "ready")
        self.assertIsNone(calls[0][0])
        self.assertIn("no valid AWS session", str(calls[0][1]))

    def test_without_a_bucket_no_html_or_pdf_is_made(self):
        store = FakeStore()
        w = worker.Worker(store, worker.Settings(heartbeat_s=60, pdf=False), outputs=Outputs(None, pdf=False))
        a = {"audit_id": "00000000-0000-0000-0000-000000000005", "project_id": 7, "report_type": "analytics", "name": "Weekly",
             "sample_size": 0, "notify": False, "attempts": 1}
        report = {"schemaVersion": 4, "health": None, "meta": {"title": "Weekly", "period": {"days": 7}}, "sections": [],
                  "summary": {"headline": "49 sessions.", "findings": []}, "reportType": {"title": "Analytics report"}}
        with mock.patch.object(worker.collect, "resolve_audit", return_value=dict(TestRun.AUDIT)), \
                mock.patch.object(worker.sections, "run", return_value=report), \
                mock.patch("audits.outputs.render.render") as rendered:
            self.assertEqual(w.run_audit(a), "ready")
        rendered.assert_not_called()
        self.assertEqual(store.finished, (report, None))
        self.assertEqual(report["artifacts"], {"pdf": False, "slides": False, "html": False})

    def run_off(self, a, audit):
        store, s3 = FakeStore(), FakeS3()
        w = worker.Worker(store, worker.Settings(heartbeat_s=60, bucket="b", pdf=False, ai=False, melonade=False),
                          outputs=Outputs("b", s3=s3, pdf=False))
        report = {"schemaVersion": 4, "health": None, "meta": {"title": "Weekly", "period": {"days": 7}}, "sections": [],
                  "summary": {"headline": "x", "findings": []}, "reportType": {"title": "Analytics report"}}
        calls, made = [], []

        def fake_run(audit, hooks=None, ai=None, log=None, ai_unavailable=None):
            calls.append((sections.sections_for(audit), ai, ai_unavailable))
            return report
        with mock.patch.object(worker.collect, "resolve_audit", return_value=audit), \
                mock.patch.object(worker, "LLM", side_effect=lambda *x, **kw: made.append(1)), \
                mock.patch.object(worker.sections, "run", side_effect=fake_run), \
                mock.patch.object(worker.collect, "collect") as col, mock.patch.object(worker.analyze, "analyze") as ana:
            outcome = w.run_audit(dict({"audit_id": "00000000-0000-0000-0000-000000000004", "project_id": 7, "name": "Weekly",
                                        "sample_size": 500, "notify": False, "attempts": 1}, **a))
        self.assertEqual(made, [], "no model client is made with AI off")
        col.assert_not_called()
        ana.assert_not_called()
        return outcome, store, calls

    def test_with_ai_off_a_typed_report_fails_before_reading_data(self):
        outcome, store, calls = self.run_off({"report_type": "page"}, dict(TestRun.AUDIT, type="page"))
        self.assertEqual((outcome, store.failed, calls), ("failed", worker.NEEDS_AI, []))

    def test_with_ai_off_the_ai_sections_are_marked_unavailable(self):
        outcome, store, calls = self.run_off({"report_type": "analytics"}, dict(TestAISections.AUDIT, sampleSize=500, reviewDepth=60))
        self.assertEqual(outcome, "ready")
        keys, ai, down = calls[0]
        self.assertIsNone(ai)
        self.assertIn("not set up", str(down))
        self.assertIn("ux.quickwins", keys)
        self.assertFalse(set(keys) & set(registry.MELONADE_SECTIONS), "melonade sections are dropped when it is off")
        self.assertIn("web.numbers", keys)

    def test_a_report_of_only_melonade_sections_fails_clearly(self):
        audit = dict(TestRun.AUDIT, inputs={"sections": ["ux.frustrations", "journeys.issues"]})
        outcome, store, calls = self.run_off({"report_type": "analytics"}, audit)
        self.assertEqual((outcome, store.failed, calls), ("failed", worker.NEEDS_MELONADE, []))


class TestRenderAndEmail(unittest.TestCase):
    def test_reports_show_no_run_internals(self):
        """Readers see what was written with AI and from how many sessions, not call counts, model ids,
        collector names or timings (they stay in the report JSON for whoever runs the job)."""
        v4 = render.render({"schemaVersion": 4, "meta": {"title": "Weekly", "auditName": "Weekly"}, "sections": []})
        for internal in ("AI call", "aiCalls", "collector runs", "Data read", "method.ai.model"):
            self.assertNotIn(internal, v4.split("const REPORTS")[0] + v4.split("/*__PRINT__*/")[-1], internal)
        tpl = open(os.path.join(os.path.dirname(render.__file__), "assets", "report.html")).read()
        for internal in ("AI calls group", "effective sample", "M.auditId", "type ${esc(T.source)}"):
            self.assertNotIn(internal, tpl, internal)

    def test_schema_4_uses_the_sections_template_and_mixing_is_refused(self):
        v4 = {"schemaVersion": 4, "meta": {"title": "Weekly", "auditName": "Weekly"}, "sections": []}
        page = render.render(v4)
        self.assertIn('id="deck"', page)  # the slide deck
        self.assertNotIn("__REPORTS__", page)
        old = {"schemaVersion": 3, "meta": {"title": "Old", "auditName": "Old"}}
        self.assertNotIn('id="deck"', render.render(old))
        with self.assertRaises(ValueError):
            render.render_many([v4, old])

    def test_ready_email_for_a_data_only_report(self):
        report = {"health": None, "reportType": {"title": "Analytics report"}, "meta": {"title": "Weekly"},
                  "summary": {"headline": "49 sessions from 20 users in 7 days.", "findings": []}}
        subject, body, _ = notify.ready_email({"name": "Weekly"}, report, "https://app.example.com/7/audits/x")
        self.assertIn("Weekly", subject)
        self.assertIn("Your audit is ready", body)
        self.assertIn("49 sessions from 20 users in 7 days.&#8203;", body)  # the inbox preview line
        self.assertNotIn("Top findings", body)
        self.assertNotIn("of 100 health", body)


if __name__ == "__main__":
    unittest.main()


NOW = END + 5 * 3600 + 123  # 05:02 on the 18th


class TestStoredPeriods(unittest.TestCase):
    def test_the_last_24_hours_are_read_as_stored_and_compared_with_the_24_hours_before(self):
        period = (NOW - DAY, NOW)
        cur, prev, clamped, ok = sections.windows(1, floor=END - 40 * DAY, end_ts=END, period=period)
        self.assertEqual(cur, period)
        self.assertEqual(prev, (NOW - 2 * DAY, NOW - DAY))
        self.assertTrue(ok)
        self.assertFalse(clamped)

    def test_a_custom_range_keeps_its_days_and_the_comparison_is_as_long(self):
        period = (END - 14 * DAY, END - 4 * DAY)  # 10 whole days
        cur, prev, _, ok = sections.windows(10, floor=END - 40 * DAY, period=period)
        self.assertEqual((cur, prev), (period, (END - 24 * DAY, END - 14 * DAY)))
        self.assertTrue(ok)

    def test_a_stored_window_is_clamped_to_the_data_floor_like_the_others(self):
        cur, _, clamped, ok = sections.windows(30, floor=END - 10 * DAY + 3600, period=(END - 30 * DAY, END))
        self.assertEqual(cur[0], END - 9 * DAY)  # the first whole day that is stored
        self.assertTrue(clamped)
        self.assertFalse(ok)
        cur, _, clamped, _ = sections.windows(1, floor=NOW - 3 * 3600, period=(NOW - DAY, NOW))
        self.assertEqual((cur, clamped), ((NOW - 3 * 3600, NOW), True))  # the last hours start where the data does

    def test_an_audit_without_a_stored_period_keeps_whole_days(self):
        self.assertIsNone(sections.audit_period({"periodDays": 7}))
        self.assertIsNone(sections.audit_period({"periodStart": None, "periodEnd": None}))
        self.assertEqual(sections.audit_period({"periodStart": 10, "periodEnd": 20}), (10, 20))
        cur, _, _, _ = sections.windows(7, floor=0, end_ts=NOW, period=sections.audit_period({"periodDays": 7}))
        self.assertEqual(cur, (END - 7 * DAY, END))

    def test_the_bucket_is_the_hour_below_two_days(self):
        self.assertEqual(sections.unit_of((NOW - DAY, NOW)), "hour")
        self.assertEqual(sections.unit_of((END - 2 * DAY, END)), "day")
        hours = collectors.buckets_of((NOW - DAY, NOW))
        self.assertEqual((len(hours), hours[0], hours[-1]), (24, "2026-11-17 05:02:03", "2026-11-18 04:02:03"))
        self.assertEqual(collectors.buckets_of((END - 7 * DAY, END)), DAYS7)

    def test_the_summary_collector_buckets_by_hour_from_the_windows_start(self):
        w = (NOW - DAY, NOW)
        keys = collectors.buckets_of(w)
        total = {"day": "1970-01-01 00:00:00", "sessions": 5, "users": 2, "identified": 4, "dur": 100000, "pages": 10,
                 "rage": 0, "dead": 0, "thrash": 0, "crash": 0}
        rows = [total, dict(total, day=keys[3], sessions=5)]
        sqls = []
        with mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append(sql) or rows):
            out = collectors.summary(collectors.Ctx(7, Scope(7)), w)
        self.assertIn(f"toDateTime({w[0]} + 3600 * intDiv(toUnixTimestamp(min(datetime)) - {w[0]}, 3600)) AS hour", sqls[0])
        self.assertEqual((out["unit"], len(out["daily"])), ("hour", 24))
        self.assertEqual([i for i, d in enumerate(out["daily"]) if d], [3])
        with mock.patch.object(collectors.db, "ch", return_value=[]):
            self.assertEqual(collectors.summary(collectors.Ctx(7, Scope(7)), (END - 7 * DAY, END))["unit"], "day")

    def test_no_day_gaps_are_reported_for_a_short_window(self):
        with mock.patch.object(collectors.db, "ch", return_value=[]) as ch:
            self.assertEqual(collectors.coverage(collectors.Ctx(7, Scope(7)), (NOW - DAY, NOW)), {"gaps": []})
        ch.assert_not_called()

    def run_24h(self, **audit):
        asked = []
        res = canned()

        def make(name):
            def fn(ctx, w):
                asked.append(name)
                return res[(name, "prev" if w[1] <= NOW - DAY else "cur")]
            return fn
        a = dict(TestRun.AUDIT, periodDays=1, periodStart=NOW - DAY, periodEnd=NOW, **audit)
        with mock.patch.dict(collectors.COLLECTORS, {k: make(k) for k in collectors.COLLECTORS}), \
                mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {}}):
            return sections.run(a, log=lambda m: None), asked

    def test_retention_is_left_out_of_the_last_24_hours_with_a_note(self):
        r, asked = self.run_24h()
        by = {s["key"]: s for s in r["sections"]}
        self.assertNotIn("retention", asked)
        self.assertIsNone(by["adoption.retention"]["data"])
        self.assertTrue(by["adoption.retention"]["unavailable"])
        self.assertIn("at least two days", by["adoption.retention"]["error"])
        self.assertEqual([k for k, s in by.items() if s.get("error")], ["adoption.retention"])  # nothing else is lost

    def test_the_last_24_hours_say_so(self):
        r, _ = self.run_24h()
        m = r["meta"]
        self.assertEqual(m["periodLabel"], "Last 24 hours")
        self.assertEqual((m["period"]["kind"], m["period"]["seriesUnit"], m["period"]["gaps"]), ("rolling", "hour", []))
        self.assertEqual((m["period"]["startAt"], m["period"]["endAt"]), (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - DAY)),
                                                                         time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW))))
        self.assertEqual(m["compare"]["label"], "previous 24 hours")
        self.assertIn("in 24 hours", r["summary"]["headline"])
        self.assertEqual({s["key"]: s["data"]["seriesUnit"] for s in r["sections"]
                          if s["key"] in ("web.numbers", "errors.numbers", "ux.numbers")},
                         {"web.numbers": "hour", "errors.numbers": "hour", "ux.numbers": "hour"})

    def test_a_week_is_daily_and_a_custom_range_is_named_by_its_dates(self):
        self.assertEqual(sections.period_label({"periodDays": 7}, (END - 7 * DAY, END)), "Last 7 days")
        c = {"periodCustom": True}
        self.assertEqual(sections.period_label(c, (END - 17 * DAY, END - 3 * DAY)), "1–14 Nov 2026")
        self.assertEqual(sections.period_label(c, (END - 25 * DAY, END - 14 * DAY)), "24 Oct – 3 Nov 2026")
        self.assertEqual(sections.period_label(c, (END - 1 * DAY, END)), "17 Nov 2026")
        self.assertEqual(sections.range_text("2025-12-28", "2026-01-03"), "28 Dec 2025 – 3 Jan 2026")
        self.assertEqual(build.Results({}, False, {}).unit, "day")

    def test_a_custom_range_ending_in_a_part_day_counts_the_day(self):
        cur = (END - 4 * DAY, END + 7200)
        self.assertEqual(sections.span_text(cur), "5 days")
        r = self.run_range(cur)
        self.assertEqual((r["meta"]["periodLabel"], r["meta"]["period"]["kind"], r["meta"]["period"]["end"]),
                         ("14–18 Nov 2026", "custom", "2026-11-18"))

    def run_range(self, cur):
        res = canned()
        fake = {k: (lambda name: lambda ctx, w: res[(name, "prev" if w[1] <= cur[0] else "cur")])(k) for k in collectors.COLLECTORS}
        a = dict(TestRun.AUDIT, periodDays=5, periodStart=cur[0], periodEnd=cur[1], periodCustom=True)
        with mock.patch.dict(collectors.COLLECTORS, fake), mock.patch.object(sections, "data_floor", return_value=END - 40 * DAY), \
                mock.patch.object(sections, "project_info", return_value={"name": "Shop", "metaKeys": {}}):
            return sections.run(a, log=lambda m: None)


class TestGroups(unittest.TestCase):
    def test_groups_are_renamed_and_ordered_like_the_chapters(self):
        self.assertEqual([g[0] for g in registry.GROUPS], ["web", "usage", "errors", "retention", "ux", "journeys"])
        seen = []
        for k in registry.ORDER:
            g = registry.SECTIONS[k]["group"]
            if not seen or seen[-1] != g:
                seen.append(g)
        self.assertEqual(seen, [g[0] for g in registry.GROUPS])  # sections are listed group by group, in group order
        self.assertEqual(registry.SECTIONS["product.features"]["group"], "usage")  # the keys stay, the groups move
        self.assertEqual(registry.SECTIONS["adoption.retention"]["group"], "retention")

    def test_the_deck_uses_the_same_chapters_and_reads_old_reports(self):
        html = open(os.path.join(os.path.dirname(__file__), "..", "..", "audits", "engine", "assets", "sections.html")).read()
        chapters = re.search(r"const CHAPTERS = (\[.*?\]);", html, re.S).group(1)
        self.assertEqual(re.findall(r"\['([a-z]+)', '", chapters), [g[0] for g in registry.GROUPS])
        self.assertIn("LEGACY_GROUPS = { product: 'usage', adoption: 'retention' }", html)
        self.assertNotIn("sec: 'product'", html)
        self.assertNotIn("sec: 'adoption'", html)


SEGMENTS = [{"id": "p1", "name": "Mine", "filter": {"filters": [{"name": "userCountry", "operator": "is", "value": ["DE"]}]}},
            {"id": "p2", "name": "Tiny", "filter": {"filters": [], "eventsOrder": "then"}}]


class TestComparisonColumns(unittest.TestCase):
    def counted(self, c, w=(END - 7 * DAY, END), sessions=(80, 3)):
        it = iter(sessions)
        with mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: [{"n": next(it)}]), \
                mock.patch.object(collectors.db, "pg", side_effect=AssertionError("saved_searches must not be read")):
            return collectors.comparison_segments(c, w)

    def test_the_audits_segments_are_the_columns_in_its_order_small_ones_marked_few(self):
        c = collectors.Ctx(7, Scope(7), chosen=SEGMENTS)
        segs, skipped, small = self.counted(c)
        self.assertEqual([(s["id"], s["name"], s["sessions"], s["few"]) for s in segs], [("p1", "Mine", 80, False), ("p2", "Tiny", 3, True)])
        self.assertEqual((skipped, small), ([], []))
        self.assertTrue(segs[0]["scope"].filtered)
        self.assertTrue(all(k.startswith("s0_") for k in segs[0]["scope"].params))

    def test_a_stored_filter_the_engine_cannot_read_is_skipped_and_listed(self):
        bad = [{"id": "x", "name": "Odd", "filter": {"filters": [{"name": "distinct_id", "operator": "is", "value": ["x"]}]}}]
        segs, skipped, _ = self.counted(collectors.Ctx(7, Scope(7), chosen=bad), sessions=())
        self.assertEqual((segs, [s["name"] for s in skipped]), ([], ["Odd"]))

    def test_without_audit_segments_the_three_largest_shared_ones_with_enough_sessions(self):
        mk = lambda i, n: {"id": f"s{i}", "name": f"S{i}", "sessions": n, "scope": Scope(7, prefix=f"s{i}_")}  # noqa: E731
        shared = [mk(0, 900), mk(1, 400), mk(2, 200), mk(3, 100), mk(4, 49)]
        c = collectors.Ctx(7, Scope(7))
        with mock.patch.object(collectors, "segments", return_value=(shared, [])):
            segs, _, small = collectors.comparison_segments(c, (0, DAY))
        self.assertEqual([s["id"] for s in segs], ["s0", "s1", "s2"])
        self.assertEqual([s["id"] for s in small], ["s4"])
        self.assertEqual(collectors.FEATURE_SEGMENTS, 3)
        self.assertEqual(collectors.JOURNEY_SEGMENTS, 3)

    def test_journey_people_splits_by_the_audits_segments_even_the_small_ones(self):
        segs = [{"id": "p1", "name": "Mine", "sessions": 80, "few": False, "scope": Scope(7, prefix="s0_")},
                {"id": "p2", "name": "Tiny", "sessions": 3, "few": True, "scope": Scope(7, prefix="s1_")}]
        sqls = []
        with mock.patch.object(collectors, "segments", return_value=(segs, [])), \
                mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append(sql) or []):
            out = collectors.journey_people(collectors.Ctx(7, Scope(7), chosen=SEGMENTS), (END - 7 * DAY, END))
        self.assertIn("AS g1", sqls[0])
        self.assertEqual([(g["name"], g["chosen"]) for g in out["segments"]], [("Mine", True), ("Tiny", True)])

    def test_the_journeys_keep_a_chosen_segment_with_few_sessions_read(self):
        from audits.engine.sections import journeys
        sessions = [{"id": str(i)} for i in range(40)]
        people = {"segments": [{"key": "g0", "name": "Mine", "chosen": True}, {"key": "g1", "name": "Shared"}],
                  "metaKeys": {}, "sessions": {str(i): {"person": f"u{i}", "segments": ["g0", "g1"] if i < 5 else []} for i in range(40)}}
        cols = journeys._columns(sessions, people, lambda s: s["id"])
        self.assertEqual([c["name"] for c in cols], ["All", "Mine"])  # the shared one has too few sessions, the chosen one stays

    def test_the_features_table_marks_few_columns_and_says_the_columns_were_chosen(self):
        d = {"source": "feature map", "mode": "full", "total": 49, "chosen": True,
             "rows": [{"name": "Boards", "match": {"pages": ["/:id/board"]}, "sessions": 40}],
             "columns": [{"id": "p1", "name": "Mine", "sessions": 80, "counts": [30]},
                         {"id": "p2", "name": "Tiny", "sessions": 3, "few": True, "counts": [1]}], "skipped": [], "tooSmall": []}
        out = build.product_features(build.Results({("features", "cur"): d}, False, {}), "Full traffic")
        self.assertEqual([(c["label"], c.get("few")) for c in out["columns"]], [("Mine", None), ("Tiny", True)])
        self.assertTrue(out["chosen"])

    def test_full_traffic_scope_meta(self):
        self.assertEqual(sections.scope_meta({}, Scope(7), "Full traffic")["kind"], "full")


TWO = [{"id": "p1", "name": "Mine", "filter": {"filters": [{"name": "userCountry", "operator": "is", "value": ["DE"]}]}},
       {"id": "p2", "name": "Clickers", "filter": {"filters": [{"name": "CLICK", "isEvent": True, "value": [], "operator": "is",
                                                               "filters": [{"name": "label", "operator": "is", "value": ["Pay"]}]}]}}]


class TestSegmentsScope(unittest.TestCase):
    """A segments audit reads the sessions in any of its segments."""

    def test_one_segment_is_that_segments_scope(self):
        u, s = UnionScope(7, TWO[:1]), Scope(7, TWO[0]["filter"], prefix="u0_")
        self.assertEqual((u.conds, u.having, u.params), (s.conds, s.having, s.params))
        self.assertNotIn(" OR ", u.sessions((0, DAY), []))
        self.assertTrue(u.filtered)

    def test_several_segments_are_any_of_them_each_session_once(self):
        u = UnionScope(7, TWO)
        sql = u.sessions((0, DAY), [])
        self.assertEqual(sql.count("session_id IN (SELECT session_id FROM experimental.sessions"), 2)
        self.assertIn(") OR session_id IN (", sql)
        self.assertTrue(sql.rstrip().endswith("GROUP BY session_id"))  # one row per session
        self.assertTrue(any(k.startswith("u0_") for k in u.params) and any(k.startswith("u1_") for k in u.params))
        self.assertIn('"Mine", "Clickers"', u.described[0])
        self.assertIn("datetime < toDateTime(0)", UnionScope(7, TWO).ids((-DAY, 0)))  # the previous window, same segments

    def test_a_segment_with_no_rules_makes_it_every_session(self):
        u = UnionScope(7, [TWO[0], {"id": "e", "name": "Everyone", "filter": {"filters": []}}])
        self.assertFalse(u.filtered)
        self.assertNotIn("session_id IN", u.ids((0, DAY)))

    def test_a_segment_the_engine_cannot_read_fails_the_report_naming_it(self):
        bad = {"id": "x", "name": "Odd", "filter": {"filters": [{"name": "distinct_id", "operator": "is", "value": ["x"]}]}}
        with self.assertRaisesRegex(UnsupportedFilter, '"Odd"'):
            UnionScope(7, [TWO[0], bad])

    def test_a_segments_audit_reads_its_segments_a_filtered_one_its_filter(self):
        self.assertIsInstance(sections.audit_scope(7, {"segments": TWO, "filter": {"filters": []}}), UnionScope)
        self.assertNotIsInstance(sections.audit_scope(7, {"segments": [], "filter": TWO[0]["filter"]}), UnionScope)

    def test_scope_meta_and_text_name_the_segments(self):
        u = UnionScope(7, TWO)
        out = sections.scope_meta({"segments": TWO}, u, "Mine, Clickers")
        self.assertEqual((out["kind"], out["name"]), ("segments", "Mine, Clickers"))
        self.assertEqual(out["segments"], [{"id": "p1", "name": "Mine"}, {"id": "p2", "name": "Clickers"}])
        self.assertIn("any of the segments", out["filter"])
        self.assertIn('any of the saved segments "Mine", "Clickers"', sections.scope_text(u, "Mine, Clickers"))
        self.assertEqual(sections.scope_text(UnionScope(7, TWO[:1]), "Mine"), 'the sessions in the saved segment "Mine"')

    def test_the_features_table_sets_each_segment_and_all_traffic_beside_the_scope(self):
        d = {"source": "feature map", "mode": "segment", "total": 200, "allSessions": 1000, "all": [400],
             "rows": [{"name": "Boards", "match": {"pages": ["/:id/board"]}, "sessions": 100}],
             "columns": [{"id": "p1", "name": "Mine", "sessions": 150, "counts": [90], "few": False},
                         {"id": "p2", "name": "Clickers", "sessions": 20, "counts": [5], "few": True}]}
        out = build.product_features(build.Results({("features", "cur"): d}, False, {}), "Mine, Clickers")
        self.assertEqual([(c["key"], c.get("few")) for c in out["columns"]], [("p1", None), ("p2", True), ("all", None)])
        self.assertEqual(out["rows"][0]["cells"], {"segment": build.pct(100, 200), "all": build.pct(400, 1000),
                                                   "p1": build.pct(90, 150), "p2": build.pct(5, 20)})
        self.assertEqual((out["segments"], out["sessions"]), (2, 200))
        one = {k: v for k, v in d.items() if k != "columns"}
        out1 = build.product_features(build.Results({("features", "cur"): one}, False, {}), "Mine")
        self.assertEqual([c["label"] for c in out1["columns"]], ["Mine", "All traffic"])

    def features_with(self, segs):
        c = collectors.Ctx(7, UnionScope(7, segs), chosen=segs)
        cols = [{"id": s["id"], "name": s["name"], "sessions": 150, "few": False, "scope": Scope(7, s["filter"], prefix=f"s{i}_")}
                for i, s in enumerate(segs)]
        with mock.patch.object(collectors, "feature_list", return_value=([{"name": "Boards", "pages": ["/:id/board"]}], "feature map")), \
                mock.patch.object(collectors, "_feature_counts", return_value={0: 10}), \
                mock.patch.object(collectors, "comparison_segments", return_value=(cols, [], [])), \
                mock.patch.object(collectors.db, "ch", return_value=[{"n": 100}]):
            return collectors.features(c, (END - 7 * DAY, END))

    def test_the_features_collector_adds_segment_columns_only_for_several_segments(self):
        two = self.features_with(TWO)
        self.assertEqual((two["mode"], [c["name"] for c in two["columns"]], two["allSessions"]), ("segment", ["Mine", "Clickers"], 100))
        self.assertNotIn("columns", self.features_with(TWO[:1]))

    def test_the_journeys_split_by_segment_only_with_several(self):
        def people(segs):
            cols = [{"id": s["id"], "name": s["name"], "sessions": 150, "few": False, "scope": Scope(7, s["filter"], prefix=f"s{i}_")}
                    for i, s in enumerate(segs)]
            sqls = []
            with mock.patch.object(collectors, "comparison_segments", return_value=(cols, [], [])), \
                    mock.patch.object(collectors.db, "ch", side_effect=lambda sql, params=None, timeout=240: sqls.append(sql) or []):
                out = collectors.journey_people(collectors.Ctx(7, UnionScope(7, segs), chosen=segs), (END - 7 * DAY, END))
            return out, sqls[0]
        one, sql1 = people(TWO[:1])
        self.assertEqual((one["segments"], "AS g0" in sql1), ([], False))
        two, sql2 = people(TWO)
        self.assertEqual([g["name"] for g in two["segments"]], ["Mine", "Clickers"])
        self.assertIn(") OR session_id IN (", sql2)  # the sessions read are the union's

    def test_the_ai_sample_reads_the_same_segments(self):
        from audits.engine import collect
        from audits.engine.filters import compile_filter_group
        conds, having, names, params, described, excluded = collect.sample_scope({"segments": TWO, "filter": {"filters": []}}, 7, 0, DAY)
        self.assertEqual((len(conds), having, names, excluded), (1, None, [], None))
        self.assertTrue(conds[0].startswith("session_id IN (") and ") OR session_id IN (" in conds[0])
        self.assertTrue(params and all(k.startswith("u") for k in params))
        self.assertEqual(collect.sample_scope({"segments": [], "filter": TWO[0]["filter"]}, 7, 0, DAY), compile_filter_group(TWO[0]["filter"]))
