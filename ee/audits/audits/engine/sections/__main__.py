"""Local run of a section-based report, read-only, writing files only:

    python -m audits.engine.sections --project 1234 --days 7,30 --out /tmp/analytics
    python -m audits.engine.sections --project 1234 --segment <uuid> --days 7 --sections web.numbers,errors.vitals --out DIR
    python -m audits.engine.sections --project 1234 --days 7 --sections web.numbers,ai.summary,ai.issues --out DIR

Writes report-<days>d.json per period and report.html with all of them (a switcher at the top).
AI sections (ai.*) read a session sample and call the model (--provider, --model); answers are
cached in DIR/llm, so a rerun with the same sample costs nothing. Without AI sections no model
client is made. Production goes through the worker (an audit with report_type analytics); this is
the same code.
"""
import argparse
import calendar
import json
import os
import time

from .. import collect, db, render
from ..llm import LLM
from . import ai as ai_sections
from . import registry, run, sections_for


def main():
    p = argparse.ArgumentParser(prog="python -m audits.engine.sections")
    p.add_argument("--project", type=int, required=True)
    p.add_argument("--segment", help="a saved segment's UUID; default full traffic")
    p.add_argument("--days", default="7", help="period length in days; several, comma separated, give one report each")
    p.add_argument("--sections", help="comma separated section keys; default the analytics preset")
    p.add_argument("--end", help="YYYY-MM-DD: the day after the last day of the period (default today, UTC)")
    p.add_argument("--out", required=True)
    p.add_argument("--db", choices=db.MODES, default="tunnel")
    p.add_argument("--provider", default="auto", help="AI sections only: auto | bedrock | gemini | claude-cli | cache")
    p.add_argument("--model", default="sonnet", help="AI sections only: review, themes and summary model")
    p.add_argument("--fast-model", default="haiku", help="AI sections only: step-mapping model")
    p.add_argument("--review", type=int, help="AI sections only: sessions reviewed in depth (default by sample size)")
    p.add_argument("--app-url", default="https://app.openreplay.com", help="replay links in AI sections")
    a = p.parse_args()
    db.configure(a.db)
    os.makedirs(a.out, exist_ok=True)
    end = calendar.timegm(time.strptime(a.end, "%Y-%m-%d")) if a.end else None
    inputs = json.dumps({"sections": a.sections.split(",")}) if a.sections else None
    reports = []
    for days in [int(d) for d in a.days.split(",")]:
        args = argparse.Namespace(audit_id=None, segment=a.segment, project=a.project, file=None, all_traffic=not a.segment,
                                  period=days, sample=None, name=None, review=a.review, type="analytics", inputs=inputs,
                                  source="auto", no_melonade=False, app_url=a.app_url, end_ts=None)
        audit = collect.resolve_audit(args)
        ai = None
        if registry.stages_for(sections_for(audit)):
            def sample(scoped, end_ts, args=args):
                args.end_ts = end_ts
                return collect.collect(args, audit=scoped)
            ai = ai_sections.AI(LLM(a.out, provider=a.provider), sample, model=a.model, fast_model=a.fast_model)
        r = run(audit, end_ts=end, ai=ai)
        reports.append(r)
        with open(os.path.join(a.out, f"report-{days}d.json"), "w") as f:
            json.dump(r, f, indent=1, ensure_ascii=False, default=str)
    with open(os.path.join(a.out, "report.html"), "w") as f:
        f.write(render.render_many(reports))
    print(f"[sections] wrote {a.out}/report.html ({len(reports)} report{'s' if len(reports) > 1 else ''})")


if __name__ == "__main__":
    main()
