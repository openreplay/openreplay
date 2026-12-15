"""Side by side: the reports several models wrote from the same evidence.

audits/local.py --models calls write() after the runs; it can also be run on finished
run folders (each with report.json and outcome.json):

    python -m audits.compare <out-dir> <run-dir> [<run-dir> ...]

compare.md   the numbers (health, scorecard, counts, number check, AI calls, rejected
             answers, tokens, time) in one table, then each model's headline, findings,
             recommendations and problem themes.
compare.html every report in one page; the switcher at the top names the model.
"""
import copy
import json
import os
import re
import sys

from .engine import render

SEVERITIES = ("critical", "major", "minor")


def _load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def load_run(run_dir, label=None):
    outcome = _load(os.path.join(run_dir, "outcome.json")) or {}
    report = _load(os.path.join(run_dir, "report.json")) if outcome.get("status", "ready") == "ready" else None
    return {"label": label or outcome.get("label") or os.path.basename(run_dir.rstrip("/")),
            "dir": run_dir, "outcome": outcome, "report": report}


def _n(xs):
    return len(xs or [])


def _cell(v):
    return "–" if v in (None, "") else str(v).replace("|", "\\|").replace("\n", " ")


def _k(n):
    return "–" if not n else (f"{n / 1000:.1f}k" if n >= 1000 else str(n))


def metrics(run):
    """[(name, value)] for the table; every run gets the same names in the same order."""
    r, o = run["report"] or {}, run["outcome"]
    ai = (r.get("method") or {}).get("ai") or {}
    check = (r.get("method") or {}).get("numberCheck") or {}
    findings = (r.get("summary") or {}).get("findings") or []
    sev = {s: sum(1 for f in findings if f.get("severity") == s) for s in SEVERITIES}
    rejected = sum((st or {}).get("rejected", 0) for st in (ai.get("byStage") or {}).values())
    rows = [
        ("Outcome", o.get("status") or ("ready" if r else "–")),
        ("Models (review / mapping)", f"{ai.get('reviewModel') or o.get('model') or '–'} / "
                                      f"{ai.get('mappingModel') or o.get('fastModel') or '–'}"),
        ("Health", r.get("health")),
    ]
    rows += [(f"Scorecard: {s.get('label') or s.get('key')}", s.get("score")) for s in r.get("scorecard") or []]
    rows += [
        ("Findings (critical / major / minor)", f"{_n(findings)} ({sev['critical']} / {sev['major']} / {sev['minor']})"
         if r else None),
        ("Recommendations", _n(r.get("recommendations")) if r else None),
        ("Wins", _n(r.get("wins")) if r else None),
        ("Problem themes", _n(r.get("themes")) if r else None),
        ("Strengths", _n(r.get("strengths")) if r else None),
        ("Jobs", _n(r.get("jobs")) if r else None),
        ("Issue families", _n(r.get("issueFamilies")) if r else None),
        ("Funnel steps", ", ".join(str(_n(f.get("steps"))) for f in r.get("funnels") or []) if r else None),
        ("Open questions", _n(r.get("questions")) if r else None),
        ("Unverified numbers (number check)", _n(check.get("unverified")) if r else None),
        ("AI calls (from cache)", f"{ai.get('calls', 0)} ({ai.get('fromCache', 0)})" if ai else None),
        ("Answers rejected and asked again", rejected if ai else None),
        ("Tokens in / out (thinking)", f"{_k(ai.get('tokensIn'))} / {_k(ai.get('tokensOut'))} "
                                       f"({_k(ai.get('tokensThinking'))})" if ai else None),
        ("Time in AI calls (sum)", f"{round(ai['callSeconds'])}s" if ai.get("callSeconds") else None),
        ("Wall time", f"{round(o['seconds'])}s" if o.get("seconds") else None),
    ]
    if o.get("error"):
        rows.append(("Error", o["error"]))
    return rows


def markdown(runs, title=""):
    names = []
    table = {}
    for run in runs:
        for name, value in metrics(run):
            if name not in table:
                names.append(name)
                table[name] = {}
            table[name][run["label"]] = value
    out = [f"# Model comparison{': ' + title if title else ''}", ""]
    ev_note = runs[0]["outcome"].get("auditId")
    if ev_note:
        out += [f"Audit `{ev_note}` (project {runs[0]['outcome'].get('projectId')}). Every model got the same "
                "evidence (one collect); the differences below come from the models only.", ""]
    out.append("| | " + " | ".join(_cell(r["label"]) for r in runs) + " |")
    out.append("|---|" + "---|" * len(runs))
    for name in names:
        out.append(f"| {_cell(name)} | " + " | ".join(_cell(table[name].get(r["label"])) for r in runs) + " |")

    def section(heading, pick):
        out.extend(["", f"## {heading}", ""])
        for run in runs:
            items = pick(run["report"] or {})
            out.append(f"**{run['label']}**")
            out.append("")
            if isinstance(items, str):
                out.append(items or "–")
            else:
                out.extend(f"{i}. {x}" for i, x in enumerate(items, 1)) if items else out.append("–")
            out.append("")

    section("Headline", lambda r: (r.get("summary") or {}).get("headline") or "")
    section("Summary", lambda r: (r.get("summary") or {}).get("body") or "")
    section("Findings", lambda r: [f"[{f.get('severity', '?')}] {f.get('title', '')}"
                                   for f in (r.get("summary") or {}).get("findings") or []])
    section("Recommendations", lambda r: [f"{x.get('title', '')}" + (f" (effort: {x['effort']})" if x.get("effort") else "")
                                          for x in r.get("recommendations") or []])
    section("Problem themes", lambda r: [f"{t.get('title', '')}" + (f" (~{t['estPct']}%)" if t.get("estPct") is not None else "")
                                         for t in r.get("themes") or []])
    section("Issue families", lambda r: [f"[{x.get('severity', '?')}] {x.get('title', '')}" for x in r.get("issueFamilies") or []])
    section("Unverified numbers", lambda r: [f"{u.get('field', '')}: {u.get('number', u.get('value', ''))} "
                                             f"{u.get('text', '')}".strip()
                                             for u in ((r.get("method") or {}).get("numberCheck") or {}).get("unverified") or []])
    out.append("Files: " + ", ".join(f"`{os.path.basename(r['dir'].rstrip('/'))}/report.html`" for r in runs) +
               "; all reports in one page: `compare.html`.")
    return "\n".join(out) + "\n"


def labelled(report, label, i):
    """A copy whose switcher entry names the model; the page keys reports by type, so each
    copy gets its own key."""
    r = copy.deepcopy(report)
    meta = r.setdefault("meta", {})
    meta["auditName"] = f"{meta.get('auditName') or meta.get('title') or 'Audit'} · {label}"
    if r.get("reportType"):
        r["reportType"]["title"] = f"{r['reportType'].get('title', '')} · {label}"
        r["reportType"]["key"] = f"{r['reportType'].get('key', 'report')}-{re.sub(r'[^A-Za-z0-9]+', '-', label).strip('-').lower() or i}"
    return r


def write(out_dir, runs):
    """`runs`: [(variant or label, run_dir, outcome)] from local.run, or [(label, run_dir)]."""
    loaded = []
    for item in runs:
        label = getattr(item[0], "label", item[0])
        loaded.append(load_run(item[1], label))
    first = next((r["report"] for r in loaded if r["report"]), None)
    title = ((first or {}).get("meta") or {}).get("auditName") or ""
    md = markdown(loaded, title)
    with open(os.path.join(out_dir, "compare.md"), "w") as f:
        f.write(md)
    ready = [labelled(r["report"], r["label"], i) for i, r in enumerate(loaded) if r["report"]]
    if ready:
        with open(os.path.join(out_dir, "compare.html"), "w") as f:
            f.write(render.render_many(ready, title=f"{title or 'Audit'}: model comparison"))
    return md


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: python -m audits.compare <out-dir> <run-dir> [<run-dir> ...]")
    print(write(sys.argv[1], [(None, d) for d in sys.argv[2:]]))
