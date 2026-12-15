"""The local runner (audits/local.py) and the model comparison (audits/compare.py).

No database, no AI calls: production reads, collect and analyze are replaced, and every
path that could write to production (the Postgres Store, a Postgres connection, SMTP)
fails the test if it is reached.
Run from ee/audits: python -m unittest discover -s tests -t .
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from audits import local, worker  # noqa: E402
from audits.engine import db  # noqa: E402

AID = "760da154-1519-44e5-a07e-61c811319fb1"
AUDIT = {"audit_id": AID, "project_id": 1234, "user_id": 7, "name": "Checkout", "segment_name": None,
         "sample_size": 500, "requested_sample_size": 500, "notify": True, "attempts": 1, "report_type": "page",
         "status": "ready"}
WHO = {"email": "creator@example.com", "name": "Creator", "project_name": "Shop"}


def fake_report(model, health):
    return {"schemaVersion": 3, "health": health, "reportType": {"key": "page", "title": "Page or feature report"},
            "meta": {"title": "Checkout", "auditName": "Checkout"},
            "summary": {"headline": f"{model} headline", "body": "",
                        "findings": [{"severity": "critical", "title": f"{model}: pay button does nothing"},
                                     {"severity": "minor", "title": "Slow search"}]},
            "scorecard": [{"key": "task", "label": "Task success", "score": health, "note": ""}],
            "recommendations": [{"title": "Fix the pay button"}], "themes": [{"id": "t1"}], "strengths": [],
            "issueFamilies": [], "wins": [], "funnels": [],
            "method": {"ai": {"calls": 30, "fromCache": 0, "tokensIn": 1000, "tokensOut": 200, "tokensThinking": 50,
                              "callSeconds": 90.0, "reviewModel": model, "mappingModel": model,
                              "byStage": {"review": {"calls": 20, "rejected": 1, "seconds": 60.0}}},
                       "numberCheck": {"allowedNumbers": 40, "unverified": [{"field": "summary"}]}},
            "artifacts": {"pdf": False, "slides": False}}


def no_production(*_a, **_k):
    raise AssertionError("the local runner touched production writes")


class LocalRunner(unittest.TestCase):
    def setUp(self):
        self.out = tempfile.mkdtemp(prefix="audit-local-test-")
        self.settings = worker.Settings(pdf=False, heartbeat_s=0.05)
        self.calls = []
        self.guards = [mock.patch("audits.store.Store.__init__", side_effect=no_production),
                       mock.patch.object(db, "pg_connect", side_effect=no_production),
                       mock.patch.object(db, "pg", side_effect=no_production),
                       mock.patch.object(db, "ch", side_effect=no_production)]
        for g in self.guards:
            g.start()

    def tearDown(self):
        for g in self.guards:
            g.stop()
        shutil.rmtree(self.out, ignore_errors=True)

    def fake_analyze(self, ev, out_dir, model, fast_model, workers, provider, region, hooks):
        self.calls.append((model, fast_model, provider, ev["sessions"], out_dir))
        ev["sessions"].append("changed by this run")     # each run must get its own copy
        for _ in range(3):
            hooks.after("review")
        return fake_report(model, 70 if "gemini" in model else 60)

    def run_local(self, models=None, collect=None):
        collect = collect or mock.Mock(return_value={"sessions": ["s1", "s2"], "audit": {}})
        with mock.patch("audits.engine.collect.collect", collect), \
                mock.patch.object(worker.analyze, "analyze", side_effect=self.fake_analyze):
            return local.run(AID, self.out, models=models, settings=self.settings, audit=AUDIT, recipient=WHO), collect

    def test_one_model_writes_every_output_into_the_folder(self):
        results, _ = self.run_local()
        (v, outcome, store, _), = results
        self.assertEqual(outcome, "ready")
        for name in ("report.json", "report.html", "evidence.json", "email.html", "email.txt", "outcome.json"):
            self.assertTrue(os.path.exists(os.path.join(self.out, name)), name)
        o = json.load(open(os.path.join(self.out, "outcome.json")))
        self.assertEqual((o["status"], o["health"], o["model"], o["provider"]), ("ready", 60, "sonnet", "bedrock"))
        self.assertEqual(o["email"], {"subject": o["email"]["subject"], "to": "creator@example.com",
                                      "file": "email.html", "text": "email.txt", "sent": False})
        self.assertEqual(o["htmlKey"], f"audits/1234/{AID}/report.html")
        self.assertEqual(json.load(open(os.path.join(self.out, "report.json")))["health"], 60)

    def test_an_audit_in_any_status_can_be_rerun_locally(self):
        store = local.LocalStore(AUDIT, WHO, self.out)
        self.assertEqual(store.claim(AID)["attempts"], 2)
        self.assertIsNone(store.claim("00000000-0000-0000-0000-000000000000"))
        self.assertTrue(store.heartbeat(1234, AID, 10))
        self.assertTrue(store.fail(1234, AID, "boom"))
        self.assertFalse(store.heartbeat(1234, AID, 20), "a failed run reads as cancelled")
        self.assertFalse(store.finish(1234, AID, {"health": 1}))

    def test_a_failed_run_is_recorded_not_raised(self):
        results, _ = self.run_local(collect=mock.Mock(side_effect=SystemExit("The audit matches no sessions.")))
        (_, outcome, store, _), = results
        self.assertEqual(outcome, "failed")
        o = json.load(open(os.path.join(self.out, "outcome.json")))
        self.assertEqual((o["status"], o["error"]), ("failed", "The audit matches no sessions."))
        self.assertFalse(os.path.exists(os.path.join(self.out, "email.html")), "a failed audit emails nobody")

    def test_the_audit_is_read_with_a_select_and_missing_columns_default(self):
        row = {k: v for k, v in AUDIT.items() if k not in ("attempts", "report_type", "notify")}
        with mock.patch.object(db, "pg", return_value=[{"r": dict(row, notify=False)}]) as pg:
            a = local.read_audit(AID)
        sql = pg.call_args[0][0]
        self.assertTrue(sql.lstrip().upper().startswith("SELECT"))
        self.assertEqual((a["attempts"], a["report_type"], a["notify"]), (0, None, True))

    def test_two_models_share_one_collect_and_are_compared(self):
        results, collect = self.run_local(models="sonnet,gemini-4-hydrogen")
        self.assertEqual(collect.call_count, 1)
        self.assertEqual([o for _, o, _, _ in results], ["ready", "ready"])
        self.assertEqual(sorted((m, f, p) for m, f, p, _, _ in self.calls),
                         [("gemini-4-hydrogen", "gemini-4-hydrogen", "gemini"), ("sonnet", "haiku", "bedrock")])
        self.assertTrue(all(ev == ["s1", "s2", "changed by this run"] for _, _, _, ev, _ in self.calls),
                        "every model starts from the same, unshared evidence")
        self.assertEqual({os.path.basename(d) for *_, d in self.calls}, {"sonnet", "gemini-4-hydrogen"})
        for d in ("sonnet", "gemini-4-hydrogen"):
            self.assertEqual(json.load(open(os.path.join(self.out, d, "outcome.json")))["status"], "ready")
        md = open(os.path.join(self.out, "compare.md")).read()
        self.assertIn("| | sonnet | gemini-4-hydrogen |", md)
        self.assertIn("| Health | 60 | 70 |", md)
        self.assertIn("| Answers rejected and asked again | 1 | 1 |", md)
        self.assertIn("1. [critical] gemini-4-hydrogen: pay button does nothing", md)
        page = open(os.path.join(self.out, "compare.html")).read()
        self.assertIn("page-sonnet", page)
        self.assertIn("page-gemini-4-hydrogen", page)
        self.assertIn("Checkout · gemini-4-hydrogen", page)

    def test_a_failed_model_still_appears_in_the_comparison(self):
        from audits import compare
        ok, bad = os.path.join(self.out, "a"), os.path.join(self.out, "b")
        for d in (ok, bad):
            os.makedirs(d)
        local.write_json(os.path.join(ok, "report.json"), fake_report("sonnet", 60))
        local.write_json(os.path.join(ok, "outcome.json"), {"status": "ready", "label": "sonnet"})
        local.write_json(os.path.join(bad, "outcome.json"), {"status": "failed", "label": "gemini",
                                                             "error": "The AI step did not complete."})
        md = compare.write(self.out, [("sonnet", ok), ("gemini", bad)])
        self.assertIn("| Outcome | ready | failed |", md)
        self.assertIn("| Error | – | The AI step did not complete. |", md)

    def test_a_stale_clickhouse_is_reported(self):
        import time as _t
        with mock.patch.object(db, "ch", return_value=[{"t": str(int(_t.time()) - 30 * 86400)}]), \
                mock.patch.object(db, "ch_target", return_value=("http://10.0.0.1:8123/", "reader", "pw", None)), \
                mock.patch.object(db, "mode", return_value="direct"), \
                self.assertLogs("audits.local", "WARNING") as logs:
            local.check_servers(1234)
        self.assertIn("stale", logs.output[-1])
        self.assertNotIn("pw", " ".join(logs.output))

    def test_models(self):
        base = worker.Settings()
        self.assertEqual([(v.model, v.fast_model) for v in local.parse_models("sonnet, gemini-4-hydrogen", base)],
                         [("sonnet", "haiku"), ("gemini-4-hydrogen", "gemini-4-hydrogen")])
        v, = local.parse_models("gemini-4-hydrogen/gemini-3.8-flash", base)
        self.assertEqual((v.model, v.fast_model, v.slug), ("gemini-4-hydrogen", "gemini-3.8-flash",
                                                           "gemini-4-hydrogen+gemini-3.8-flash"))
        self.assertEqual([(v.model, v.fast_model) for v in local.parse_models(None, base)], [("sonnet", "haiku")])
        with self.assertRaises(SystemExit):
            local.parse_models("sonnet,sonnet", base)


if __name__ == "__main__":
    unittest.main()
