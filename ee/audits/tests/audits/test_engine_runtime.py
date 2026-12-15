"""The pieces the audits worker relies on: review depth, the direct database
backend's query translation, and the AI client's progress/cancel hooks.

Run from ee/audits: python -m unittest discover -s tests -t .   (no database, no AI calls)
"""
import os
import sys
import tempfile
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from audits.engine import collect, db  # noqa: E402
from audits.engine.llm import LLM  # noqa: E402


class ReviewDepth(unittest.TestCase):
    def test_grows_with_the_sample_size(self):
        self.assertEqual([collect.review_depth(n) for n in (500, 1000, 2000, 5000, 10000)], [60, 90, 120, 150, 150])

    def test_in_between_sizes_take_the_next_tier(self):
        self.assertEqual(collect.review_depth(100), 60)
        self.assertEqual(collect.review_depth(501), 90)
        self.assertEqual(collect.review_depth(2001), 150)


class DirectPostgres(unittest.TestCase):
    def test_psql_variables_become_named_parameters(self):
        q = db.psycopg_query("SELECT 1 FROM t WHERE id = :'id'::uuid AND pid = :'pid'::int AND x::text = 'a'")
        self.assertEqual(q, "SELECT 1 FROM t WHERE id = %(id)s::uuid AND pid = %(pid)s::int AND x::text = 'a'")

    def test_percent_signs_are_escaped(self):
        self.assertEqual(db.psycopg_query("SELECT 1 WHERE name LIKE '%x%' AND id = :'id'"),
                         "SELECT 1 WHERE name LIKE '%%x%%' AND id = %(id)s")

    def test_the_wrapper_returns_one_json_value(self):
        wrapped = db.psycopg_query(db._wrap("SELECT a FROM t WHERE id = :'id';"))
        self.assertEqual(wrapped, "SELECT coalesce(json_agg(t), '[]'::json)::jsonb FROM (SELECT a FROM t WHERE id = %(id)s) t")

    def test_unsafe_values_are_refused_before_any_connection(self):
        with self.assertRaises(db.DBError):
            db.pg("SELECT :'x'", {"x": "1'; DROP TABLE x; --"})

    def test_the_mode_is_checked(self):
        before = db.mode()
        with self.assertRaises(ValueError):
            db.configure("production")
        self.assertEqual(db.mode(), before)

    def test_connections_pass_no_startup_options(self):
        # Production Postgres is behind RDS Proxy, which refuses startup options: the
        # statement timeout is set with SET once connected.
        import psycopg2
        conn = unittest.mock.MagicMock()
        cur = conn.cursor.return_value.__enter__.return_value
        with unittest.mock.patch.object(psycopg2, "connect", return_value=conn) as connect:
            self.assertIs(db.pg_connect(statement_timeout_s=30), conn)
        self.assertNotIn("options", connect.call_args.kwargs)
        cur.execute.assert_called_once_with("SET statement_timeout = %s", (30000,))
        conn.commit.assert_called_once()

    def test_direct_mode_reads_melonade_settings(self):
        before = db.mode()
        saved = {k: os.environ.get(k) for k in ("ch_host", "ch_port_http", "ch_user", "ch_password", "CLICKHOUSE_USE_TLS")}
        os.environ.update(ch_host="ch.internal", ch_port_http="8123", ch_user="reader", ch_password="pw", CLICKHOUSE_USE_TLS="false")
        try:
            db.configure("direct")
            base, user, password, ctx = db.ch_target()
            self.assertEqual((base, user, password, ctx), ("http://ch.internal:8123/", "reader", "pw", None))
        finally:
            db.configure(before)
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


class Stop(Exception):
    pass


class Hooks:
    def __init__(self, stop_at=None):
        self.events, self.stop_at = [], stop_at

    def planned(self, stage, n):
        self.events.append(("planned", stage, n))

    def before(self, stage):
        if self.stop_at == stage:
            raise Stop(stage)
        self.events.append(("before", stage))

    def after(self, stage):
        self.events.append(("after", stage))


class LLMHooks(unittest.TestCase):
    def llm(self, hooks):
        d = tempfile.mkdtemp()
        llm = LLM(d, workers=2, provider="cache", hooks=hooks)
        for stage in ("review", "themes"):
            for p in ("a", "b"):
                path = os.path.join(llm.cache_dir, f"{stage}-{llm.cache_key(p, 'sonnet')}.json")
                with open(path, "w") as f:
                    f.write('{"ok": true}')
        return llm

    def test_hooks_see_every_call(self):
        h = Hooks()
        llm = self.llm(h)
        self.assertEqual(llm.map("review", ["a", "b"], "sonnet"), [{"ok": True}, {"ok": True}])
        llm.call("themes", "a", "sonnet")
        self.assertEqual(h.events[0], ("planned", "review", 2))
        self.assertEqual(sum(1 for e in h.events if e == ("after", "review")), 2)
        self.assertEqual(h.events[-2:], [("before", "themes"), ("after", "themes")])

    def test_raising_in_before_stops_the_call(self):
        h = Hooks(stop_at="themes")
        llm = self.llm(h)
        with self.assertRaises(Stop):
            llm.call("themes", "a", "sonnet")
        self.assertNotIn(("after", "themes"), h.events)

    def test_no_hooks_is_the_default(self):
        llm = self.llm(None)
        self.assertEqual(llm.call("themes", "b", "sonnet"), {"ok": True})


if __name__ == "__main__":
    unittest.main()


class ReviewFixes(unittest.TestCase):
    """Fixes from the 2026-11-16 code review."""

    def test_placeholder_text_inside_data_is_passed_through(self):
        from audits.engine.llm import LLMError, fill
        out = fill("Clicks: {{names}} / {{scope}}", {"names": "click 'Hello {{name}}'", "scope": "{{names}}"})
        self.assertEqual(out, "Clicks: click 'Hello {{name}}' / {{names}}")
        with self.assertRaises(LLMError):
            fill("{{names}} {{missing}}", {"names": "x"})

    def test_fill_output_is_unchanged_for_ordinary_values(self):
        from audits.engine.llm import fill
        self.assertEqual(fill("a {{x}} b {{y}} {{x}}", {"x": "1", "y": [1, 2]}), "a 1 b [1, 2] 1")

    def test_on_operators_compile_like_the_search_api(self):
        from audits.engine.filters import compile_filter_group
        for op in ("on", "notOn", "onAny"):
            g = {"filters": [{"name": "CLICK", "isEvent": True, "operator": op, "value": ["Save"], "filters": []},
                             {"name": "urlPath", "isEvent": False, "operator": op, "value": ["/checkout"]}]}
            compile_filter_group(g)  # used to raise UnsupportedFilter

    def test_string_parameters_are_escaped_once_and_arrays_are_not(self):
        from audits.engine import modules
        self.assertEqual(db.ch_param("^/search\\?q"), "^/search\\\\?q")
        self.assertEqual(db.ch_param("a\tb\nc"), "a\\tb\\nc")
        arr = modules.sql_list(["a\\b", "it's"])
        self.assertEqual(db.ch_param(arr), "['a\\\\b','it\\'s']")
        self.assertEqual(db.ch_param(42), "42")

    def test_one_failing_module_does_not_fail_the_audit(self):
        from audits.engine import modules

        def broken(ctx):
            raise ValueError("Invalid IPv6 URL")
        logs = []
        with unittest.mock.patch.dict(modules.MODULES, {"traffic": broken}):
            out = modules.run(["traffic"], ctx=None, log=logs.append)
        self.assertEqual(out["traffic"], {"error": "the data for it could not be read"})
        self.assertIn("Invalid IPv6 URL", logs[0])

    def test_a_wrong_json_shape_is_retried_not_fatal(self):
        llm = LLM(tempfile.mkdtemp(), provider="cache")
        llm.cache_only = False
        answers = iter(['["not", "an", "object"]', '{"title": "ok"}'])
        llm._invoke = lambda prompt, model: (next(answers), 0.0)
        self.assertEqual(llm.call("themes", "p", "sonnet", validate=lambda d: d.get("title")), {"title": "ok"})

    def test_no_scratch_dir_unless_the_cli_is_used(self):
        self.assertIsNone(LLM(tempfile.mkdtemp(), provider="cache").cwd)

    def test_report_data_cannot_break_out_of_the_page(self):
        from audits.engine import render
        evil = '<img src=x onerror=alert(1)></script><!--<script>'
        page = render.render({"meta": {"title": evil, "auditName": "A"}, "topSteps": [{"label": evil}]})
        data = page.split("const REPORTS = ", 1)[1].split(";\n", 1)[0]
        self.assertNotIn("<", data)
        self.assertNotIn(">", data)
        self.assertIn("tip.innerHTML = tipHtml(html)", page)
        self.assertIn("const tipHtml = s => esc(s).replace(/&lt;(\\/?b|br)&gt;/g, '<$1>');", page)


try:
    from google.genai import errors as genai_errors
except ImportError:  # the engine works without google-genai; only these tests need it
    genai_errors = None


class FakeGemini:
    """Stands in for google-genai's client: answers in order; an exception in the list is raised."""

    def __init__(self, answers):
        self.answers, self.requests = list(answers), []
        self.models = self

    def generate_content(self, model, contents, config):
        self.requests.append((model, contents, config))
        a = self.answers.pop(0)
        if isinstance(a, Exception):
            raise a
        text, finish = a if isinstance(a, tuple) else (a, "STOP")
        usage = unittest.mock.Mock(prompt_token_count=100, candidates_token_count=20, thoughts_token_count=50)
        cand = unittest.mock.Mock(finish_reason=unittest.mock.Mock(**{"name": finish}))
        return unittest.mock.Mock(text=text, usage_metadata=usage, candidates=[cand])


@unittest.skipIf(genai_errors is None, "google-genai is not installed")
class GeminiProvider(unittest.TestCase):
    def llm(self, answers, provider="gemini"):
        llm = LLM(tempfile.mkdtemp(), provider=provider)
        llm._gemini = FakeGemini(answers)
        return llm

    def test_gemini_models_go_to_vertex_in_json_mode(self):
        llm = self.llm(['{"title": "ok"}'])
        self.assertEqual(llm.provider, "gemini")
        self.assertIsNone(llm.bedrock)
        self.assertEqual(llm.call("themes", "the prompt", "gemini-4-hydrogen"), {"title": "ok"})
        model, contents, cfg = llm._gemini.requests[0]
        self.assertEqual((model, contents), ("gemini-4-hydrogen", "the prompt"))
        self.assertEqual(cfg.system_instruction, llm.system)
        self.assertEqual(cfg.response_mime_type, "application/json")

    def test_usage_counts_thinking_as_output(self):
        llm = self.llm(['{"a": 1}'])
        llm.call("themes", "p", "gemini-4-hydrogen")
        u = llm.usage()
        self.assertEqual((u["tokensIn"], u["tokensOut"], u["tokensThinking"]), (100, 70, 50))
        self.assertEqual(u["byStage"]["themes"]["tokensOut"], 70)
        self.assertEqual(u["byStage"]["themes"]["model"], "gemini-4-hydrogen")

    def test_rate_limits_and_server_errors_are_retried(self):
        busy = genai_errors.ServerError(503, {"error": {"message": "overloaded", "status": "UNAVAILABLE"}})
        limited = genai_errors.ClientError(429, {"error": {"message": "quota", "status": "RESOURCE_EXHAUSTED"}})
        llm = self.llm([busy, limited, '{"a": 1}'])
        with unittest.mock.patch("audits.engine.llm.time.sleep") as sleep:
            self.assertEqual(llm.call("themes", "p", "gemini-4-hydrogen"), {"a": 1})
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(llm.usage()["calls"], 1)

    def test_a_bad_request_is_not_retried(self):
        from audits.engine.llm import LLMError
        bad = genai_errors.ClientError(400, {"error": {"message": "bad", "status": "INVALID_ARGUMENT"}})
        llm = self.llm([bad, '{"a": 1}'])
        with self.assertRaises(LLMError):
            llm.call("themes", "p", "gemini-4-hydrogen")

    def test_an_empty_or_cut_off_answer(self):
        from audits.engine.llm import LLMError
        llm = self.llm(["", '{"a": 1}'])
        self.assertEqual(llm.call("themes", "p", "gemini-4-hydrogen"), {"a": 1})
        self.assertEqual(llm.usage()["byStage"]["themes"]["rejected"], 1)
        with self.assertRaises(LLMError):
            self.llm([('{"a": ', "MAX_TOKENS")]).call("themes", "p", "gemini-4-hydrogen")

    def test_a_claude_alias_needs_bedrock(self):
        from audits.engine.llm import LLMError
        with self.assertRaises(LLMError):
            self.llm(['{"a": 1}']).call("themes", "p", "sonnet")

    def test_each_model_has_its_own_cache_key(self):
        llm = self.llm([])
        self.assertNotEqual(llm.cache_key("p", "gemini-4-hydrogen"), llm.cache_key("p", "gemini-3.8-flash"))

    def test_the_worker_needs_no_aws_session_for_gemini_only(self):
        from audits.worker import Settings, Worker
        from audits.outputs import Outputs

        def provider(model, fast):
            return Worker(None, Settings(model=model, fast_model=fast), outputs=Outputs(pdf=False)).provider()
        self.assertEqual(provider("gemini-4-hydrogen", "gemini-4-hydrogen"), "gemini")
        self.assertEqual(provider("gemini-4-hydrogen", "haiku"), "bedrock")
        self.assertEqual(provider("sonnet", "haiku"), "bedrock")


class EngineWithoutGoogle(unittest.TestCase):
    def test_the_engine_imports_without_google_genai(self):
        import subprocess
        code = ("import sys; sys.modules['google'] = None\n"
                "from audits.engine import llm\n"
                "l = llm.LLM(sys.argv[1], provider='gemini')\n"
                "try:\n    l.gemini()\nexcept llm.LLMError as e:\n    print('LLMError', e)\n")
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        out = subprocess.run([sys.executable, "-c", code, tempfile.mkdtemp()], cwd=root, capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("google-genai is not installed", out.stdout)
