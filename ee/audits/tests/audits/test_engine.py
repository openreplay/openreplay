"""Offline tests for the parts that produce or guard numbers.

Run from ee/audits: python -m unittest discover -s tests -t .   (no database, no AI calls)
"""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from audits.engine import analyze, collect, modules, report_types  # noqa: E402
from audits.engine.filters import UnsupportedFilter, compile_filter_group  # noqa: E402


def ev(name, nested=None, value=None):
    return {"name": name, "isEvent": True, "operator": "is", "value": value or [], "filters": nested or []}


def prop(name, op, value):
    return {"name": name, "operator": op, "value": value, "isEvent": False}


class Filters(unittest.TestCase):
    def test_url_path_becomes_a_location_event_condition(self):
        conds, having, names, params, said, _ = compile_filter_group({"filters": [prop("urlPath", "is", ["/client/account"])]})
        self.assertEqual(conds, [])
        self.assertIn("`$event_name` = 'LOCATION'", having)
        self.assertEqual(names, ["LOCATION"])
        self.assertIn("/client/account", params.values())
        self.assertNotIn("/client/account", having)  # the value is bound, never inlined
        self.assertEqual(said, ['page visited is "/client/account"'])

    def test_then_uses_sequence_match_and_and_uses_count(self):
        group = {"filters": [ev("CLICK", [prop("label", "contains", ["login"])]), ev("ISSUE", [prop("issue_type", "is", ["bad_request"])])]}
        _, having, names, _, _, _ = compile_filter_group({**group, "eventsOrder": "then"})
        self.assertIn("sequenceMatch('(?1).*(?2)')", having)
        self.assertEqual(names, ["CLICK", "ISSUE"])
        _, having, _, _, _, _ = compile_filter_group({**group, "eventsOrder": "and"})
        self.assertEqual(having.count("countIf("), 2)
        self.assertIn(" AND ", having)
        _, having, _, _, _, _ = compile_filter_group({**group, "eventsOrder": "or"})
        self.assertIn(" OR ", having)

    def test_empty_value_means_any(self):
        conds, having, _, _, _, _ = compile_filter_group({"filters": [prop("userId", "is", []), ev("CLICK")]})
        self.assertEqual(conds, ["notEmpty(ifNull(user_id, ''))"])
        self.assertIn("countIf((`$event_name` =", having)

    def test_session_columns_and_numeric_status(self):
        conds, having, _, params, _, _ = compile_filter_group({"filters": [
            prop("metadata_1", "is", ["pay_as_you_go"]), prop("userCountry", "isNot", ["FR", "DE"]),
            ev("REQUEST", [prop("status", "=", ["400"]), prop("urlPath", "contains", ["/v2/"])])]})
        self.assertEqual(len(conds), 2)
        self.assertIn(" AND ", conds[1])            # isNot joins with AND
        self.assertIn("toInt32OrZero", having)
        self.assertIn(400.0, params.values())

    def test_unknown_filter_property_and_operator_raise(self):
        for group in ({"filters": [prop("fooBar", "is", ["x"])]},
                      {"filters": [ev("CLICK", [prop("selector", "is", ["#a"])])]},
                      {"filters": [prop("userId", "regex", ["a.*"])]},
                      {"filters": [ev("REQUEST", value=["x"])]},
                      {"filters": [ev("CLICK"), ev("INPUT")], "eventsOrder": "sideways"}):
            with self.assertRaises(UnsupportedFilter):
                compile_filter_group(group)

    def test_no_filters_is_all_traffic(self):
        self.assertEqual(compile_filter_group({"filters": []})[:3], ([], None, []))

    def test_all_negative_event_filter_excludes_sessions(self):
        conds, having, names, params, said, excluded = compile_filter_group(
            {"filters": [ev("CLICK", [prop("label", "isNot", ["Save"])])]})
        self.assertEqual((conds, having, names), ([], None, []))
        self.assertIn("`$event_name` = ", excluded)
        self.assertIn(" = {f1:String}", excluded)
        self.assertNotIn("!=", excluded)
        self.assertEqual(set(params.values()), {"CLICK", "Save"})
        self.assertEqual(said, ['no CLICK event where label is "Save"'])

    def test_negative_and_positive_event_filters_split(self):
        _, having, names, _, _, excluded = compile_filter_group({"filters": [
            ev("CLICK", [prop("label", "notContains", ["Save"])]),
            ev("INPUT", [prop("label", "is", ["email"])])]})
        self.assertIn("countIf(", having)
        self.assertEqual(names, ["INPUT"])
        self.assertIn("positionCaseInsensitive(", excluded)
        self.assertIn("> 0", excluded)

    def test_mixed_event_properties_stay_positive(self):
        _, having, names, _, _, excluded = compile_filter_group(
            {"filters": [ev("CLICK", [prop("label", "isNot", ["Save"]), prop("label", "contains", ["Sa"])])]})
        self.assertIsNone(excluded)
        self.assertIn("!=", having)
        self.assertEqual(names, ["CLICK"])


class Period(unittest.TestCase):
    def read_window(self, end_ts, period_end):
        audit = {"projectId": 7, "name": "Checkout", "periodStart": 100 * 86400, "periodEnd": period_end,
                 "periodDays": 7, "sampleSize": 500, "filter": {"filters": []}, "segments": []}
        seen = []
        with mock.patch.object(collect, "data_floor", return_value=0), \
                mock.patch.object(collect, "load_centroids", return_value=None), \
                mock.patch.object(collect, "population", side_effect=lambda pid, s, e, *a, **k: seen.append((s, e)) or []):
            with self.assertRaises(SystemExit):
                collect.collect(types.SimpleNamespace(end_ts=end_ts, review=10), audit)
        return seen[0]

    def test_a_stored_period_end_bounds_the_sessions(self):
        self.assertEqual(self.read_window(None, 107 * 86400), (100 * 86400, 107 * 86400))

    def test_an_explicit_end_still_wins(self):
        self.assertEqual(self.read_window(105 * 86400, 107 * 86400), (100 * 86400, 105 * 86400))


class Weights(unittest.TestCase):
    def test_oversampled_cluster_is_weighted_down(self):
        # cluster 0: 90 sessions, 10 analysed; cluster 1: 10 sessions, 10 analysed (rare, oversampled)
        pop = [{"id": f"a{i}", "cluster": 0} for i in range(90)] + [{"id": f"b{i}", "cluster": 1} for i in range(10)]
        analysed = {f"a{i}" for i in range(10)} | {f"b{i}" for i in range(10)}
        w, clusters, uncovered = collect.cluster_weights(pop, analysed)
        self.assertAlmostEqual(w[0], 1.8)
        self.assertAlmostEqual(w[1], 0.2)
        self.assertEqual(uncovered, 0.0)
        sessions = [{"w": w[0], "labels": [], "issues": []}] * 10 + [{"w": w[1], "labels": ["drop_off"], "issues": []}] * 10
        r = collect.wrate(sessions, lambda s: collect.has(s, "drop_off"))
        self.assertEqual(r["naivePct"], 50.0)   # half of the analysed sessions dropped off
        self.assertEqual(r["pct"], 10.0)        # but they stand for a tenth of the traffic
        self.assertGreater(r["margin"], 0)

    def test_cluster_without_analysed_sessions_is_reported_and_weights_are_capped(self):
        pop = [{"id": f"a{i}", "cluster": 0} for i in range(98)] + [{"id": "b", "cluster": 1}, {"id": "c", "cluster": 2}]
        w, _, uncovered = collect.cluster_weights(pop, {"a0", "b"})
        self.assertEqual(uncovered, 1.0)
        self.assertNotIn(2, w)
        self.assertLessEqual(max(w.values()), collect.WEIGHT_CAP)

    def test_review_sample_keeps_every_outcome_and_preserves_total_weight(self):
        def s(i, labels):
            return {"id": str(i), "w": 1.0, "labels": labels, "issues": [], "journey": "x"}
        sessions = [s(i, ["drop_off"]) for i in range(40)] + [s(100 + i, ["workflow_completed"]) for i in range(40)] + \
                   [s(200 + i, ["hesitation"]) for i in range(15)] + [s(300 + i, ["error_encountered"]) for i in range(5)]
        picked = collect.pick_review_sample(sessions, 24, "seed")
        self.assertEqual(len(picked), 24)
        self.assertEqual({p["bucket"] for p in picked}, {"drop", "completed", "friction", "issue"})
        self.assertAlmostEqual(sum(p["reviewWeight"] for p in picked), 100.0, places=2)
        again = collect.pick_review_sample([dict(x) for x in sessions], 24, "seed")
        self.assertEqual([p["id"] for p in picked], [p["id"] for p in again])  # same audit, same sample


class Funnel(unittest.TestCase):
    def test_steps_count_only_in_order(self):
        st = {"label": {"a": "A", "b": "B", "c": "C"}, "sessionsWithSteps": 4, "seqs": {
            "1": [(0, "a"), (10, "b"), (40, "c")],
            "2": [(0, "a"), (20, "b")],
            "3": [(0, "b"), (5, "a")],            # b before a: reaches a only
            "4": [(0, "c")],                      # never starts
        }}
        f = analyze.compute_funnel({"name": "n", "steps": ["a", "b", "c"]}, st, {})
        self.assertEqual([s["sessions"] for s in f["steps"]], [3, 2, 1])
        self.assertEqual(f["steps"][0]["dropSessions"], 1)
        self.assertEqual(f["steps"][0]["dropPct"], 33.3)
        self.assertEqual(f["steps"][0]["medianSecToNext"], 15)
        self.assertEqual(f["steps"][2]["dropSessions"], 0)


class NumberCheck(unittest.TestCase):
    allowed = analyze.numbers_in("f1: 692 sessions matched, 7.8% of 8,857. Health is 56 out of 100. 16 of 90 reviewed.")

    def test_figures_from_the_evidence_pass(self):
        syn = {"headline": "Health is 56 out of 100 across 692 sessions (7.8% of 8,857).", "summary": "", "findings": [
            {"title": "t", "detail": "Seen in 16 of 90 sessions reviewed at 02:13 in session 4097603025324122898."}]}
        self.assertEqual(analyze.unverified_numbers(syn, self.allowed | {4097603025324122898.0}), [])

    def test_invented_figure_is_flagged_but_small_counts_and_times_are_not(self):
        syn = {"headline": "About 43% of users give up after step 2, at 12:45.", "summary": "", "findings": []}
        bad = analyze.unverified_numbers(syn, self.allowed)
        self.assertEqual([b["number"] for b in bad], ["43"])
        self.assertEqual(bad[0]["field"], "headline")

    def test_ids_are_not_numbers(self):
        self.assertEqual(analyze.numbers_in("see t12, f3 and s4.m2"), set())


class Scorecard(unittest.TestCase):
    def test_score_scale_and_minimum_evidence(self):
        def r(v, rw=1.0):
            return {"ratings": {k: v for k, _ in analyze.DIMENSIONS}, "rw": rw}
        rows, health = analyze.scorecard([r(5)] * 3 + [r(1)] * 3)
        self.assertEqual({x["score"] for x in rows}, {50})
        self.assertEqual(health, 50)
        rows, health = analyze.scorecard([r(5), r(5, 3.0), r(1), r(1), r(1)])   # weights pull it up
        self.assertEqual(rows[0]["score"], 57)
        rows, health = analyze.scorecard([r(4)] * 4)                              # under MIN_RATED
        self.assertTrue(all(x["score"] is None for x in rows))
        self.assertIsNone(health)


class TrackerEvidence(unittest.TestCase):
    def test_paths_lose_their_ids(self):
        self.assertEqual(collect.norm_path("/1234/session/9918273645?x=1"), "/:id/session/:id")
        self.assertEqual(collect.norm_path("/client/account"), "/client/account")
        self.assertEqual(collect.norm_path("/p/3f2b8c1e-1d2a-4c3b-9a8e-0f1e2d3c4b5a/edit"), "/p/:id/edit")
        self.assertEqual(collect.norm_path(""), "/")

    def test_tracker_signals_come_from_the_session_row(self):
        row = {"pages": 1, "issue_types": ["click_rage", "bad_request"]}
        self.assertTrue(collect.tracker_has(row, "page_bounce"))
        self.assertTrue(collect.tracker_has(row, "error_encountered"))
        self.assertTrue(collect.tracker_has(row, "frustration"))
        self.assertFalse(collect.tracker_has(row, "slow_web_performance"))
        self.assertFalse(collect.tracker_has({"pages": 4, "issue_types": ["custom"]}, "has_issue"))
        self.assertEqual(collect.tracker_bucket(row), "issue")
        self.assertEqual(collect.tracker_bucket({"pages": 6, "issue_types": []}), "other")

    def test_issue_names_are_stable_and_not_doubled(self):
        tl = [{"t": 5, "k": "request", "v": "POST /api/projects", "x": "403"},
              {"t": 5, "k": "issue", "v": "bad_request", "x": ""},           # same failure, already named by the request
              {"t": 9, "k": "issue", "v": "click_rage", "x": "Save"},
              {"t": 12, "k": "issue", "v": "click_rage", "x": "Save"},      # repeats once per session
              {"t": 70, "k": "error", "v": "TypeError: x is not a function", "x": ""}]
        names = [i["name"] for i in collect.tracker_issues(tl)]
        self.assertEqual(names, ["Failed request: POST /api/projects (403)", "Rage clicks on 'Save'",
                                 "JavaScript error: TypeError: x is not a function"])
        self.assertEqual(collect.tracker_issues(tl)[2]["at"], "01:10")

    def test_steps_from_pages_and_clicks_collapse_repeats(self):
        tl = [{"t": 0, "k": "page", "v": "/a"}, {"t": 1, "k": "page", "v": "/a"}, {"t": 3, "k": "click", "v": "Save"},
              {"t": 4, "k": "click", "v": ""}, {"t": 6, "k": "request", "v": "GET /x", "x": "500"}, {"t": 8, "k": "page", "v": "/b"}]
        self.assertEqual(collect.timeline_steps(100, tl), [[100, "Open /a"], [103, "Click 'Save'"], [108, "Open /b"]])

    def test_timeline_rows_become_entries_without_duplicates_or_noise(self):
        rows = [
            {"id": "1", "e": "LOCATION", "ts": 1000, "path": "/1234/onboarding/installing", "title": "Setup"},
            {"id": "1", "e": "CLICK", "ts": 1003, "label": ".ant-btn.css-wgezi7.ant-btn-default"},
            {"id": "1", "e": "CLICK", "ts": 1004, "label": "Continue"},
            {"id": "1", "e": "CLICK", "ts": 1005, "label": "Continue"},
            {"id": "1", "e": "REQUEST", "ts": 1006, "method": "POST", "path": "/signup?x=1", "status": "400"},
            {"id": "1", "e": "ISSUE", "ts": 1006, "it": "bad_request", "ctx": "https://api.example.com/signup"},
            {"id": "1", "e": "ERROR", "ts": 1007, "msg": "ResizeObserver loop completed with undelivered notifications."},
            {"id": "1", "e": "ISSUE", "ts": 1009, "it": "dead_click", "ctx": "Finish setting up"},
        ]
        real = collect.db.ch
        collect.db.ch = lambda sql, params=None, timeout=120: ([] if "NOT IN" in sql else [dict(r) for r in rows])
        try:
            tl = collect.timelines(1234, 0, 2000, [{"id": "1", "ts": 1000}])["1"]
        finally:
            collect.db.ch = real
        self.assertEqual([(e["t"], e["k"], e["v"], e.get("x"), e.get("n", 1)) for e in tl], [
            (0, "page", "/:id/onboarding/installing", "Setup", 1),
            (3, "click", "", "", 1),                         # a CSS selector is not shown as a label
            (4, "click", "Continue", "", 2),                 # repeats collapse
            (6, "request", "POST /signup", "400", 1),        # the matching bad_request issue is dropped
            (9, "issue", "dead_click", "Finish setting up", 1),
        ])

    def test_review_sample_takes_sessions_with_a_timeline(self):
        tl = [{"t": i, "k": "page", "v": f"/p{i}"} for i in range(4)]
        sessions = [{"id": f"e{i}", "w": 1.0, "journey": "", "timeline": tl if i % 2 else [], "bucket": "other",
                     "labels": [], "issues": []} for i in range(20)]
        picked = collect.pick_review_sample(sessions, 6, "seed")
        self.assertEqual(len(picked), 6)
        self.assertTrue(all(len(s["timeline"]) >= 3 for s in picked))


class PromptsAndCache(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.dir = tempfile.mkdtemp(prefix="audit-test-")

    def test_template_override_and_fill(self):
        from audits.engine.llm import LLM, LLMError
        llm = LLM(self.dir, provider="cache", templates={"issues": "Scope {{scope}} has {{issues}}"})
        self.assertEqual(llm.prompt("issues", scope="X", issues=["a"]), 'Scope X has ["a"]')
        with self.assertRaises(LLMError):
            llm.prompt("issues", scope="X")  # {{issues}} left unfilled

    def test_cache_key_is_unchanged_without_inference_options(self):
        import hashlib
        from audits.engine.llm import LLM, SYSTEM
        llm = LLM(self.dir, provider="cache")
        old = hashlib.sha256(f"global.anthropic.claude-sonnet-5-5\n{SYSTEM}\nhello".encode()).hexdigest()[:24]
        self.assertEqual(llm.cache_key("hello", "sonnet"), old)  # caches written before options existed still hit
        self.assertEqual(llm.cache_key("hello", "global.anthropic.claude-sonnet-5-5"), old)
        tuned = LLM(self.dir, provider="cache", inference={"effort": "low"})
        self.assertNotEqual(tuned.cache_key("hello", "sonnet"), old)

    def test_cache_only_raises_on_a_miss_and_answers_from_the_cache(self):
        import json
        from audits.engine.llm import LLM, CacheMiss
        llm = LLM(self.dir, provider="cache")
        with self.assertRaises(CacheMiss):
            llm.call("review", "never asked", "sonnet")
        with open(os.path.join(self.dir, "llm", f"review-{llm.cache_key('asked', 'sonnet')}.json"), "w") as f:
            json.dump({"ok": True}, f)
        self.assertEqual(llm.call("review", "asked", "sonnet"), {"ok": True})
        self.assertEqual(llm.calls, 0)


class ReportTypes(unittest.TestCase):
    def test_every_type_has_a_lead_and_known_modules(self):
        self.assertEqual(sorted(report_types.ORDER), sorted(report_types.TYPES))
        for key, t in report_types.TYPES.items():
            self.assertTrue(t["question"].endswith("?"), key)
            if report_types.is_section_type(key):  # built from sections (engine/sections): no lead, no modules
                self.assertIsNone(t["lead"], key)
                self.assertFalse(t["modules"], key)
                continue
            for m in t["modules"]:
                self.assertIn(m, modules.MODULES, key)
            self.assertIn(t["lead"], list(modules.MODULES) + ["snapshot", "account", "compare"], key)

    def test_focus_is_added_only_for_typed_audits(self):
        base = {"audit": {"name": "A", "projectId": 1}, "coverage": {"matched": 10, "read": 5},
                "filterDescription": [], "period": {"effectiveDays": 30}}
        plain = analyze.scope_text(base)
        self.assertNotIn("Report type", plain)
        typed = analyze.scope_text(dict(base, reportType="paths", typeInputs={"goal": {"name": "Opened a replay"}}))
        self.assertTrue(typed.startswith(plain))
        self.assertIn('"Opened a replay"', typed)

    def test_missing_inputs_stop_the_run(self):
        with self.assertRaises(SystemExit):
            report_types.check_inputs("flow", {})
        report_types.check_inputs("flow", {"steps": [{"label": "a"}]})


class InferType(unittest.TestCase):
    """The same cases as TestInferReportType in ee/backend/pkg/audits/report_types_test.go: an audit made
    before report types existed gets the type the API would have stored."""
    CASES = [
        ("saved segment", "e2242c86-447f-41b8-a328-f389e30025b5", [prop("userId", "is", ["a"])], "segment", None),
        ("no filter", "", [], "health", None),
        ("one page is", "", [prop("urlPath", "is", ["/client/account"])], "page", ["/client/account"]),
        ("page contains", "", [prop("urlPath", "contains", ["/onboarding/"])], "page", ["*/onboarding/*"]),
        ("page starts with", "", [prop("urlPath", "startsWith", ["/spots"])], "page", ["/spots*"]),
        ("page starts with no slash", "", [prop("urlPath", "startsWith", ["checkout"])], "page", ["*checkout*"]),
        ("page value too long", "", [prop("urlPath", "is", ["/" + "a" * 250])], "page", None),
        ("location event with a path", "", [{"name": "LOCATION", "isEvent": True, "operator": "is", "value": [],
                                             "filters": [prop("url_path", "contains", ["/session/"])]}], "page", ["*/session/*"]),
        ("user id", "", [prop("userId", "endsWith", ["@openreplay.com"])], "account", None),
        ("user id and page", "", [prop("userId", "is", ["x"]), prop("urlPath", "is", ["/a"])], "account", None),
        ("referrer", "", [prop("referrer", "contains", ["google"])], "acquisition", None),
        ("utm", "", [prop("utmSource", "is", ["newsletter"])], "acquisition", None),
        ("issue", "", [prop("issue", "is", ["dead_click"])], "reliability", None),
        ("metadata", "", [prop("metadata_1", "is", ["free"])], "segment", None),
        ("page and device", "", [prop("urlPath", "is", ["/a"]), prop("userDeviceType", "is", ["mobile"])], "segment", None),
    ]

    def test_same_rules_as_the_api(self):
        for name, seg, filters, want, pages in self.CASES:
            got, inputs = report_types.infer(seg, {"filters": filters})
            self.assertEqual(got, want, name)
            self.assertEqual(inputs.get("pages"), pages, name)

    def test_record_type_wins_and_page_types_get_scope_pages(self):
        scope = {"filters": [prop("urlPath", "is", ["/client/account"])]}
        self.assertEqual(report_types.resolve("uiux", {}, "", scope), ("uiux", {"pages": ["/client/account"]}))
        self.assertEqual(report_types.resolve("speed", {}, "", scope), ("speed", {}))
        self.assertEqual(report_types.resolve(None, {"pages": ["/x"]}, "", scope), ("page", {"pages": ["/x"]}))

    def test_contains_patterns_match(self):
        import re
        rx = re.compile(modules.page_regex(["*/onboarding/*", "*/done"]))
        self.assertTrue(rx.search("/1234/onboarding/installing"))
        self.assertTrue(rx.search("/1234/onboarding/done"))
        self.assertFalse(rx.search("/1234/sessions"))


class Modules(unittest.TestCase):
    def test_page_patterns(self):
        import re
        rx = re.compile(modules.page_regex(["/:id/session/:id", "/:id/assist*"]))
        self.assertTrue(rx.search("/1234/session/991"))
        self.assertTrue(rx.search("/1234/assist/abc"))
        self.assertFalse(rx.search("/1234/sessions"))
        self.assertFalse(rx.search("/1234/session/991/extra"))

    def test_norm_sql_matches_python_rule(self):
        sql = modules.norm_sql("p")
        self.assertEqual(sql.count("replaceRegexpAll"), 2)
        self.assertIn("'/:id\\\\2'", sql)       # SQL literal '\\2' is the regex back-reference \2
        self.assertEqual(collect.norm_path("/1234/session/9918"), "/:id/session/:id")

    def test_source_groups(self):
        app = {"app.example.com"}
        self.assertEqual(modules.source_group("", None, app), "Direct or unknown")
        self.assertEqual(modules.source_group("app.example.com", None, app), "Same site (new tab or reload)")
        self.assertEqual(modules.source_group("www.google.com", None, app), "Search")
        self.assertEqual(modules.source_group("acme.atlassian.net", None, app), "Tickets and dev tools")
        self.assertEqual(modules.source_group("www.google.com", "newsletter", app), "Campaign (UTM tagged)")

    def test_matcher_binds_values_as_parameters(self):
        params = {}
        cond = modules.matcher({"events": ["it's"], "pages": ["/x/:id"], "clicks": ["Save"]}, params, "g")
        self.assertIn("{ge:Array(String)}", cond)
        self.assertNotIn("it's", cond)
        self.assertEqual(params["ge"], "['it\\'s']")
        self.assertEqual(modules.matcher({}, {}, "z"), "0")

    def test_compare_marks_new_and_gone_failures(self):
        row = lambda: {"id": "1", "issue_types": [], "pages": 2}
        a = {"reliability": {"failures": [{"name": "X", "pct": 2.0, "sessions": 4}], "sessions4xxPct": 1.0}}
        b = {"reliability": {"failures": [{"name": "Y", "pct": 3.0, "sessions": 6}], "sessions4xxPct": 3.5}}
        out = modules.compare("period", "Before", "After", [row()], [row(), row()], a, b)
        status = {f["name"]: f["status"] for f in out["failures"]}
        self.assertEqual(status, {"Y": "new", "X": "gone"})
        four = next(r for r in out["rows"] if r["metric"].startswith("Sessions with a failed request"))
        self.assertEqual(four["delta"], 2.5)


class TestResolveAudit(unittest.TestCase):
    AUDIT_ID = "0b7c4a52-1f3e-4d6a-9b2c-5e8f7a6d4c3b"

    def resolve(self, weekend):
        row = {"audit_id": self.AUDIT_ID, "project_id": 7, "name": "Weekly", "segment_id": None, "segment_name": None,
               "filter_group": None, "period_days": 7, "sample_size": 100, "requested_sample_size": None,
               "created_at": "2026-12-01T10:00:00", "user_name": "Ana", "weekend": weekend}
        args = types.SimpleNamespace(audit_id=self.AUDIT_ID, segment=None, file=None, all_traffic=False, project=None,
                                     period=None, sample=None, name=None, review=None, type="none", inputs=None)
        with mock.patch.object(collect.db, "pg", side_effect=[[row], [], []]) as pg:
            return collect.resolve_audit(args), pg.call_args_list[0][0][0]

    def test_the_creators_weekend_comes_with_the_audit(self):
        audit, sql = self.resolve([5, 6])
        self.assertIn("u.settings->'weekend' AS weekend", sql)
        self.assertEqual(audit["weekend"], [5, 6])
        self.assertIsNone(self.resolve(None)[0]["weekend"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
