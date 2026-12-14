"""AI sections: the model stages they need, each run once and shared, over one sample of sessions.

The sample is the evidence the full UX audit reads (engine/collect.py): a uniform random sample of
the sessions in scope with their event timelines, or the vision model's journeys where melonade
has analysed enough of them. The stages are engine/analyze.py's, so the division of labour is the
same: the model names, groups, rates and writes; code counts every size. The summary is written
from the facts of every other chosen section, data and AI, and each number in it is checked
against those facts.

    ai = AI(llm, sample=lambda audit, end_ts: collect.collect(args, audit), model="sonnet")
    report = sections.run(audit, ai=ai)

A report with no AI section never builds an AI object: no sample is read and no model is called.
"""
import re
import time
from collections import Counter

from .. import analyze
from ..analyze import numbers_in
from ..llm import LLMError
from . import journeys, registry

# Share of the AI part of the progress bar each stage fills (review is most of the calls).
STAGE_WEIGHTS = {"steps": 8, "journeys": 12, "summary": 8}
SEVERITIES = ("critical", "major", "minor")
EFFORTS = ("S", "M", "L")
MAX_QUICK_WINS = 5  # one slide: the deck lists them on a single page
# Lists keyed by people (user ids, metadata values) are never sent to the model.
PERSONAL_LISTS = {"users", "usersByTime"}
IDS_IN_PROSE = re.compile(r"\s*\((?:[ftisj]\d+(?:\s*,\s*|\s+and\s+)?)+\)")


class AI:
    """What AI sections need from the caller: a model client (engine/llm.py LLM) and
    `sample(audit, end_ts)`, which collects the session sample for a resolved audit."""

    def __init__(self, llm, sample, model="sonnet", fast_model="haiku"):
        self.llm, self.sample, self.model, self.fast_model = llm, sample, model, fast_model

    def answered(self):
        """Model answers so far, cached ones included (the per-stage count is the difference)."""
        return self.llm.calls + self.llm.cached


class SampleError(RuntimeError):
    """The session sample could not be collected; the message is meant for the reader."""


def collect_sample(ai, audit, end_ts):
    """The `sample` collector. The audit goes in without its type, so collect runs no type modules
    (the data sections already counted everything); a stop that collect expresses as SystemExit
    (no sessions, unsupported source) becomes a failure of the AI sections only."""
    try:
        return ai.sample(dict(audit, type=None, inputs={}), end_ts)
    except SystemExit as e:
        raise SampleError(str(e.code if e.code is not None else "The session sample could not be read.")) from None


def failure_text(e):
    if isinstance(e, SampleError):
        return f"The sessions for this section could not be read: {e} The rest of the report is complete."
    return "This section could not be written. The rest of the report is complete; run the report again to retry."


# ------------------------------------------------------------------ stages

# Each stage takes the sample, the results so far, the stages that failed, the AI client, the
# summary's input (called only by the summary) and `data`, the collector results a stage reads
# (the journeys stage: journeyPeople).

def _steps(ev, out, failed, ai, summary_input, data):
    return analyze.stage_steps(ev, ai.llm, ai.model, ai.fast_model)  # None: too few distinct steps


def _journeys(ev, out, failed, ai, summary_input, data):
    # without journeyPeople (its read failed) the journeys still get their shares, without people or splits
    return journeys.stage(ev, ai.llm, ai.model, ai.fast_model, (data or {}).get("journeyPeople"))


def _summary(ev, out, failed, ai, summary_input, data):
    return write_summary(out, failed, ai, ev, summary_input())


STAGE_FNS = {"steps": _steps, "journeys": _journeys, "summary": _summary}


def run_stages(stages, ev, sample_error, ai, summary_input, hooks=None, log=print, span=(0.3, 0.92), data=None):
    """Run `stages` (registry order). `summary_input()` returns the summary's input (facts, about, keys,
    frictions, issues) and is
    called only when it runs; `data` holds the collector results stages read. A stage whose sample
    or needed stage failed is not run and carries that failure, so only the sections that need it
    fail. Returns (results, errors, calls), calls being the model answers each stage used."""
    out, errors, calls = {}, {}, {}
    total = sum(STAGE_WEIGHTS[s] for s in stages) or 1
    if hasattr(hooks, "ai_span"):  # the worker's bar moves call by call inside a stage, from here on
        hooks.ai_span(*span)
    done = 0
    for name in stages:
        spec = registry.STAGES[name]
        blocked = [n for n in spec["needs"] if n not in out]
        if spec["sample"] and ev is None:
            errors[name] = sample_error or SampleError("No session sample was collected.")
        elif blocked:
            errors[name] = errors[blocked[0]]
        else:
            before, t0 = ai.answered(), time.time()
            try:
                out[name] = STAGE_FNS[name](ev, out, set(errors), ai, summary_input, data)
                log(f"[sections] AI {name}: {ai.answered() - before} answers in {round(time.time() - t0, 1)} s")
            except Exception as e:
                if hooks:
                    hooks.check()  # stopped (cancelled, shutting down): end the run, record nothing
                errors[name] = e
                log(f"[sections] AI {name} failed: {type(e).__name__}: {str(e)[:300]}")
            calls[name] = ai.answered() - before
        done += STAGE_WEIGHTS[name]
        if hooks:
            hooks.set(span[0] + (span[1] - span[0]) * done / total)
            hooks.check()
    return out, errors, calls


# ------------------------------------------------------------------ facts from the report's sections

def fmt_val(v, unit):
    """The value as the report shows it (sections.html val()), so a number the summary quotes is the
    number the reader sees."""
    if v is None:
        return "-"
    if unit == "count":
        return f"{round(v):,}"
    if unit == "ratio":
        return f"{v:.1f}"
    if unit == "duration":
        s = round(v)
        return f"{s // 60} min {s % 60} s" if s >= 60 else f"{s} s"
    if unit == "hours":
        h, m = int(v // 3600), round((v % 3600) / 60)
        return f"{h} h {m} min" if h else f"{m} min"
    if unit == "pct":
        return f"{v:.1f}%"
    if unit == "ms":
        return f"{v / 1000:.{1 if v >= 10000 else 2}f} s" if v >= 1000 else f"{round(v)} ms"
    if unit == "cls":
        return f"{v:.2f}"
    if unit == "sec":
        return f"{v:.1f} s"
    return str(v)


def change_text(value, prev, unit, before):
    """", up 3.2 points from 48.3% in the previous 7 days": rates change in points, the rest in percent,
    with the report's own no-change thresholds."""
    if value is None or prev is None:
        return ""
    if unit == "pct":
        d = value - prev
        if abs(d) < 0.1:
            return f", no change from {fmt_val(prev, unit)} {before}"
        return f", {'up' if d > 0 else 'down'} {abs(d):.1f} points from {fmt_val(prev, unit)} {before}"
    if not prev:
        return f", none {before}"
    d = (value - prev) / prev * 100
    if abs(d) < 0.5:
        return f", no change from {fmt_val(prev, unit)} {before}"
    return f", {'up' if d > 0 else 'down'} {abs(d):.1f}% from {fmt_val(prev, unit)} {before}"


def _clip(text, n=110):
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[:n - 1] + "…"


def _row_label(r):
    label = r.get("label")
    if label is None:
        return "an unlabelled element"
    return _clip(label) + (f", {_clip(r['sub'], 70)}" if r.get("sub") and not r["sub"].startswith("mostly on") else "")


def section_lines(entry, before):
    """Plain sentences carrying one data section's numbers, as the reader sees them."""
    d, block, out = entry.get("data"), entry["block"], []
    if entry.get("error") or not d:
        return out
    if block == "numbers":
        for m in d["metrics"]:
            if m["value"] is None:
                continue
            of = f" {d['of']}" if d.get("of") else ""
            n = f" ({m['sessions']:,} session{'' if m['sessions'] == 1 else 's'})" if m.get("sessions") is not None else ""
            out.append(f"{m['label']}: {fmt_val(m['value'], m['unit'])}{of}{n}{change_text(m['value'], m['prev'], m['unit'], before)}.")
    elif block == "tops":
        for l in d["lists"]:
            if l["key"] in PERSONAL_LISTS or not l["rows"]:
                continue
            key = l.get("barOn") or l["cols"][0][0]
            unit = next(c[2] for c in l["cols"] if c[0] == key)
            items = []
            for r in l["rows"][:3]:
                extra = f", status {r['status']}" if r.get("status") else ""
                share = f", {r['share']}% of all" if r.get("share") is not None else ""
                items.append(f"\"{_row_label(r)}\" ({fmt_val(r[key], unit)} {l['by']}{extra}{share})")
            out.append(f"{entry['groupTitle']}, top {l['title'].lower()} by {l['by']}: " + "; ".join(items) + ".")
            if l.get("facts"):
                out.append(f"{entry['groupTitle']}, {l['title'].lower()}: " + "; ".join(f"{f['value']} {f['label']}" for f in l["facts"]) + ".")
            if l.get("note") and l["key"] in ("referrers",):
                out.append(l["note"])
    elif block == "features":
        if d["mode"] == "segment":
            segs = [c for c in d["columns"] if c["key"] not in ("segment", "all") and not c.get("few")]
            for r in d["rows"][:5]:
                each = "".join(f"; {c['label']} {r['cells'][c['key']]:.1f}%" for c in segs)
                out.append(f"Feature \"{r['name']}\": used in {r['cells']['segment']:.1f}% of the sessions in this report{each}"
                           f" and {r['cells']['all']:.1f}% of all traffic.")
        else:
            for r in d["rows"][:5]:
                out.append(f"Feature \"{r['name']}\": used in {r['sessions']:,} sessions ({r['pct']:.1f}% of sessions).")
    elif block == "frictions":
        if not d["rows"]:
            out.append(d["empty"])
        for r in d["rows"]:
            cats = f" ({', '.join(r['categories'])})" if r["categories"] else ""
            out.append(f"Friction \"{_clip(r['name'], 90)}\"{cats}: {r['impact']} impact; seen in {r['sessions']:,} of the "
                       f"{d['analysed']:,} sessions analysed in this period ({r['share']}%)"
                       f"{', marked critical' if r.get('critical') else ''}. {_clip(r['description'], 160)}")
    elif block == "impactfulIssues":
        if not d["rows"]:
            out.append(d["empty"])
        for r in d["rows"]:
            tags = f" ({', '.join(r['tags'])})" if r["tags"] else ""
            out.append(f"Issue \"{_clip(r['name'], 90)}\"{tags}: {r['impact']} impact; seen in {r['sessions']:,} of the "
                       f"{d['analysed']:,} sessions analysed in this period ({r['share']}%)"
                       f"{', marked critical' if r.get('critical') else ''}. {_clip(r['description'], 160)}")
    elif block == "featureAudit":
        for x in d["items"][:5]:
            out.append(f"Feature \"{_clip(x['label'], 80)}\" ({x['kind']}): used by {x['users']:,} of {d['users']:,} people "
                       f"({x['popularity']:.1f}%), {x['frequency']:.1f}% of all interactions, {x['perUser']:.1f} times per person "
                       "who used it.")
    elif block == "retention":
        a = d.get("active") or {}
        if a.get("people"):
            out.append(f"Return visits: {a['people']:,} unique people had a session in the period; {a['returned']:,} "
                       f"({a['rate']:.1f}%) came back on at least one other day. People by the number of days they had a session on: "
                       + "; ".join(f"{b['label']} {b['people']:,} ({b['pct']:.1f}%)" for b in a["buckets"])
                       + f"; median {a['median']:g} day{'' if a['median'] == 1 else 's'}, average {a['average']:.1f}.")
        f = d["first"]
        parts = []
        for key, name in (("all", "all"), ("desktop", "desktop"), ("mobile", "mobile")):
            x = f.get(key)
            if x and x["users"]:
                parts.append(f"{name} {x['rate']:.1f}% of {x['users']:,}{change_text(x['rate'], x.get('prev'), 'pct', before)}")
        if parts:
            out.append("Share of the people in the period who came back on at least one other day, by the device of their "
                       "first session: " + "; ".join(parts) + ".")
    if block in ("features", "frictions", "impactfulIssues", "retention") and d.get("facts"):
        out.append(f"{entry.get('groupTitle', '')}, {(entry.get('title') or entry['block']).lower()}: "
                   + "; ".join(f"{f['value']} {f['label']}" for f in d["facts"]) + ".")
    if block == "vitals":
        for m in d["metrics"]:
            parts = []
            for dev in ("desktop", "mobile"):
                x = m.get(dev)
                if not x:
                    continue
                parts.append(f"{dev} p75 {fmt_val(x['p75'], m['unit'])}, {x['dist'][0]}% good and {x['dist'][2]}% poor, "
                             f"average {fmt_val(x['avg'], m['unit'])}{change_text(x['avg'], x.get('prev'), m['unit'], before)}")
            if parts:
                out.append(f"{m['abbr']} ({m['name']}): " + "; ".join(parts) + ".")
    return out


def report_facts(entries, R, meta, ev):
    """The facts the summary may cite: scope and period, every chosen data section's numbers, and
    how the AI sample was read. Ids f1, f2, ..."""
    p, cmp = meta["period"], meta["compare"]
    before = f"in the {cmp['label']}" if cmp["available"] else ""
    lines = []
    tot = (R.r.get(("summary", "cur")) or {}).get("total") or {}
    if tot.get("sessions"):
        lines.append(f"The report covers {p['start']} to {p['end']} ({p.get('label') or str(p['days']) + ' days'}), {meta['scopeText']}: "
                     f"{tot['sessions']:,} sessions from {tot['users']:,} identified users.")
    if p.get("gaps"):
        lines.append(f"No sessions were recorded on {', '.join(p['gaps'])}. Totals are short by those days. "
                     "Rates are hardly affected.")
    if not cmp["available"]:
        lines.append("There is no comparison with an earlier period: the earlier sessions are no longer stored.")
    for e in entries:
        lines += section_lines(e, before)
    if ev:
        c, mode = ev["coverage"], analyze.mode(ev)
        if mode == "events":
            lines.append(f"The estimated sections read the recorded events of a random sample of {c['read']} of the {c['matched']:,} "
                         "sessions in this report. Their shares are estimates from that sample.")
        else:
            lines.append(f"The estimated sections read {c['read']} analysed sessions, of the {c['matched']:,} "
                         "in this report. Shares are estimates corrected for sampling.")
    lines = list(dict.fromkeys(lines))  # a number two sections show (crashes) is one fact
    return [{"id": f"f{i + 1}", "text": t} for i, t in enumerate(lines)]


# ------------------------------------------------------------------ summary

# The insight sentences the summary writes: key -> (the section whose slides it goes before, what
# that slide shows). "summary" goes before the executive summary.
INSIGHTS = {
    "summary": (None, "the whole report; shown before the executive summary"),
    "frustrations": ("ux.frustrations", "the encountered frustrations list"),
    "quickwins": ("ux.quickwins", "your recommendations (the quick wins), smallest effort first"),
    "groups": ("journeys.popular", "how the journeys differ between groups of sessions"),
    "actions": ("journeys.actions", "the common actions people take"),
    "issues": ("journeys.issues", "the most impactful issues list"),
}
TONES = ("good", "bad", "neutral")
HIGHLIGHT_LISTS = {"frustrations": "ux.frustrations", "issues": "journeys.issues"}


def summary_prose(d):
    yield "headline", d.get("headline") or ""
    yield "summary", d.get("summary") or ""
    for i, f in enumerate(d.get("findings") or []):
        yield f"finding {i + 1}", f"{f.get('title') or ''} {f.get('detail') or ''}"
    for i, p in enumerate(d.get("points") or []):
        if isinstance(p, dict):
            yield f"point {i + 1}", f"{p.get('figure') or ''} {p.get('lead') or ''} {p.get('text') or ''}"
    for k, x in (d.get("insights") or {}).items() if isinstance(d.get("insights"), dict) else []:
        if isinstance(x, dict):
            yield f"insight {k}", f"{x.get('text') or ''} {x.get('basis') or ''}"
    for i, r in enumerate(d.get("recommendations") or []):
        yield f"recommendation {i + 1}", f"{r.get('title') or ''} {r.get('do') or ''} {r.get('why') or ''}"
    for i, q in enumerate(d.get("questions") or []):
        yield f"question {i + 1}", q if isinstance(q, str) else ""


def unverified_numbers(d, allowed):
    """Numbers in the prose that appear nowhere in the evidence ("step 2" and other small counts pass)."""
    return [{"field": field, "number": f"{n:g}"} for field, text in summary_prose(d) for n in sorted(numbers_in(text))
            if not (n <= 10 and n == int(n)) and n not in allowed]


def issue_lines(d, noun):
    """The rows of a frustrations or issues list as the reader sees them, numbered for highlights."""
    if not d or not d.get("rows"):
        return []
    return [f"{i + 1} | {_clip(r['name'], 90)} | {r['impact']} impact, seen in {r['share']}% of the {d['analysed']:,} "
            f"sessions analysed{', marked critical' if r.get('critical') else ''} | {_clip(r['description'], 160)}"
            for i, r in enumerate(d["rows"])]


def insight_keys(inp, out, actions):
    """The insights to ask for: the summary's, and one per chosen slide that has something to say."""
    keys, chosen = ["summary"], set(inp["keys"])
    if "ux.frustrations" in chosen and (inp.get("frictions") or {}).get("rows"):
        keys.append("frustrations")
    if "ux.quickwins" in chosen:
        keys.append("quickwins")
    jr = out.get("journeys") or {}
    if "journeys.popular" in chosen and jr.get("journeys") and any(
            c["kind"] == "segment" and not c.get("few") for c in jr.get("columns") or []):
        keys.append("groups")
    if "journeys.actions" in chosen and actions:
        keys.append("actions")
    if "journeys.issues" in chosen and (inp.get("issues") or {}).get("rows"):
        keys.append("issues")
    return keys


def report_words(s):
    """The report says "in this report", never "in scope" (12-01 call), whatever the model wrote."""
    return re.sub(r"\b(?:in|of) scope\b", lambda m: m.group(0).split()[0] + " this report", s)


def _clean_insight(x):
    text = report_words(" ".join(str(x.get("text") or "").split()))
    em = [report_words(e.strip()) for e in x.get("em") or [] if isinstance(e, str) and e.strip() and len(e) <= 60]
    em = [e for e in em if e in text][:3]
    return {"text": text, "em": em, "basis": report_words(" ".join(str(x.get("basis") or "").split()))}


def _clean_highlight(h, n):
    if not isinstance(h, dict):
        return None
    rows = sorted({r for r in h.get("rows") or [] if isinstance(r, int) and 1 <= r <= n})
    says = " ".join(str(h.get("says") or "").split()).rstrip(".")
    return {"rows": rows, "says": says} if len(rows) >= 2 and says and len(says) <= 80 else None


def write_summary(out, failed, ai, ev, inp):
    """The summary stage: headline, findings, the executive summary's points, one insight per chosen
    slide, highlights in the issue lists and the recommendations Quick wins lists, from the facts and
    the AI stages that ran (failed: the stages that were planned but did not complete). inp: facts,
    about (the report in words), keys (the chosen sections), frictions and issues (their data)."""
    facts, about = inp["facts"], inp["about"]
    jr = out.get("journeys")
    actions = []
    if out.get("steps") and ev:
        actions = journeys.actions_section(out, ev, None)["actions"]

    def block(stage, lines, none, chosen=True):
        if stage in failed:
            return "(not available: this step did not complete)"
        if not chosen or stage not in out:
            return "(not part of this report)"
        return "\n".join(lines) or none

    want = insight_keys(inp, out, actions)
    blocks = {
        "facts": "\n".join(f"{f['id']}: {f['text']}" for f in facts),
        "journeys": block("journeys", journeys.summary_lines(jr) if jr else [], "(no journey could be named)"),
        "actions": block("steps", [f"{a['label']} | {a['pct']}% of sessions (margin {a['margin']} points)" for a in actions],
                         "(too few steps to name common actions)", "journeys.actions" in inp["keys"]),
        "frustrations": "\n".join(issue_lines(inp.get("frictions"), "frustration")) or "(not part of this report)",
        "issues": "\n".join(issue_lines(inp.get("issues"), "issue")) or "(not part of this report)",
        "insight_keys": "\n".join(f"  - \"{k}\": {INSIGHTS[k][1]}" for k in want),
    }
    allowed = set()
    for k, v in list(blocks.items()) + [("about", about)]:
        if k != "insight_keys":
            allowed |= numbers_in(v)
    fact_text = {f["id"]: f["text"] for f in facts}
    sizes = {"frustrations": len((inp.get("frictions") or {}).get("rows") or []), "issues": len((inp.get("issues") or {}).get("rows") or [])}

    def shape(d):
        for k in ("headline", "summary", "findings", "recommendations", "points", "insights"):
            if k not in d:
                raise ValueError(f"missing {k}")
        if not isinstance(d["findings"], list) or not 2 <= len(d["findings"]) <= 7:
            raise ValueError("return 3 to 6 findings")
        for f in d["findings"]:
            if f.get("severity") not in SEVERITIES:
                raise ValueError("finding severity must be critical, major or minor")
            if not f.get("title"):
                raise ValueError("every finding needs a title")
            f["facts"] = [r for r in f.get("facts") or [] if r in fact_text]
        if not isinstance(d["points"], list) or not 3 <= len(d["points"]) <= 6:
            raise ValueError("return 4 to 6 points")
        for p in d["points"]:
            if not isinstance(p, dict) or not str(p.get("figure") or "").strip() or not str(p.get("lead") or "").strip():
                raise ValueError("every point needs a figure and a lead")
            if p.get("tone") not in TONES:
                raise ValueError("a point's tone must be good, bad or neutral")
        if not isinstance(d["insights"], dict):
            raise ValueError("insights must be an object keyed by the keys listed")
        missing = [k for k in want if not str((d["insights"].get(k) or {}).get("text") or "").strip()]
        if missing:
            raise ValueError("write the insight for: " + ", ".join(missing))
        if not isinstance(d["recommendations"], list):
            raise ValueError("recommendations must be an array")
        # the model's order is its priority: keep the first ones, before the number check, so a
        # recommendation that is dropped anyway never sends the answer back
        d["recommendations"] = [r for r in d["recommendations"] if isinstance(r, dict) and r.get("title")][:MAX_QUICK_WINS]

    def strict(d):
        shape(d)
        leaked = [field for field, text in summary_prose(d) if IDS_IN_PROSE.search(text)]
        if leaked:
            raise ValueError("ids like (f3) appear in the text of: " + ", ".join(leaked[:8]) +
                             ". Remove them from sentences; ids belong only in the facts arrays.")
        bad = unverified_numbers(d, allowed)
        if bad:
            raise ValueError("these numbers are not in the evidence: " + ", ".join(f"{b['number']} ({b['field']})" for b in bad[:12]) +
                             ". Use a figure exactly as written in the evidence, or say it in words.")

    prompt = ai.llm.prompt("sections_summary", audit=about, **blocks)
    try:
        d = ai.llm.call("sections_summary", prompt, ai.model, strict, retries=2)
    except LLMError:
        analyze.log("summary: number check still failing after retries; keeping the answer and flagging it")
        d = ai.llm.call("sections_summary_unchecked", prompt, ai.model, shape, retries=1)

    findings = [{"severity": f["severity"], "title": f["title"].strip(), "detail": (f.get("detail") or "").strip(),
                 "facts": [fact_text[r] for r in f["facts"]]} for f in d["findings"]]
    recs = [{"title": (r.get("title") or "").strip(), "do": (r.get("do") or "").strip(), "why": (r.get("why") or "").strip(),
             "effort": r.get("effort") if r.get("effort") in EFFORTS else None,
             "findings": [n for n in r.get("findings") or [] if isinstance(n, int) and 1 <= n <= len(findings)]}
            for r in d["recommendations"][:MAX_QUICK_WINS] if r.get("title")]
    points = [{"figure": str(p["figure"]).strip(), "tone": p["tone"], "lead": " ".join(str(p["lead"]).split()),
               "text": " ".join(str(p.get("text") or "").split())} for p in d["points"][:6]]
    insights = {k: _clean_insight(d["insights"][k]) for k in want if isinstance(d["insights"].get(k), dict)}
    highlights = {}
    for k, n in sizes.items():
        h = _clean_highlight((d.get("highlights") or {}).get(k), n) if n else None
        if h:
            highlights[k] = h
    return {"headline": (d.get("headline") or "").strip(), "body": (d.get("summary") or "").strip(), "findings": findings,
            "points": points, "insights": insights, "highlights": highlights,
            "recommendations": recs, "questions": [q.strip() for q in d.get("questions") or [] if isinstance(q, str)][:4],
            "unverified": unverified_numbers(d, allowed), "factCount": len(facts)}


def apply(built, res, frictions):
    """After the stages: the summary's insights and highlights onto the sections that show them, and
    each issue's journeys (the journeys its sessions went under) onto the issue rows."""
    s = res.get("summary")
    if s:
        for key, (sec, _) in INSIGHTS.items():
            e = built.get(sec) if sec else None
            if e and e.get("data") is not None and key in s["insights"]:
                e["groupsInsight" if key == "groups" else "insight"] = s["insights"][key]
        for key, sec in HIGHLIGHT_LISTS.items():
            e, h = built.get(sec), s["highlights"].get(key)
            if not (e and e.get("data") and h):
                continue
            rows = e["data"]["rows"]
            for n in h["rows"]:
                rows[n - 1]["hl"] = True
            e["data"]["highlight"] = h
            f = {"value": f"{len(h['rows'])} of {len(rows)}" if key == "frustrations" else f"{len(h['rows'])}", "label": h["says"]}
            e["data"]["facts"].insert(0 if key == "frustrations" else 1, f)
    jr = res.get("journeys") or {}
    filed = jr.get("filed") or {}
    if filed and frictions:
        names = {j["id"]: j["name"] for j in jr.get("journeys") or []}
        sids = {r["id"]: r.get("sessionIds") or [] for r in frictions.get("issues") or []}
        for sec in HIGHLIGHT_LISTS.values():
            e = built.get(sec)
            for row in (e or {}).get("data", {}).get("rows", []) if e and e.get("data") else []:
                c = Counter(names[filed[x]] for x in sids.get(row.get("id"), []) if filed.get(x) in names)
                row["journeys"] = [n for n, _ in c.most_common(2)]


# ------------------------------------------------------------------ sections

def _sample_info(ev):
    c = ev["coverage"]
    return {"mode": analyze.mode(ev), "matched": c["matched"], "read": c["read"], "reviewed": c["reviewed"]}


def quickwins_section(out, ev):
    """The summary stage's recommendations, smallest effort first (the model's order within an effort)."""
    s = out["summary"]
    rank = {e: i for i, e in enumerate(EFFORTS)}
    recs = sorted(s["recommendations"][:MAX_QUICK_WINS], key=lambda r: rank.get(r["effort"], len(EFFORTS)))
    items = [{"title": r["title"], "do": r["do"], "effort": r["effort"]} for r in recs]
    c = Counter(r["effort"] for r in items)
    facts = [{"value": f"{len(items)}", "label": "quick wins, smallest effort first"}] if items else []
    for e, label in (("S", "small: a copy or config change"), ("M", "medium: one feature area each"), ("L", "large: cross-team work")):
        if c[e]:
            facts.append({"value": f"{c[e]}", "label": label})
    return {"items": items, "facts": facts[:4], "unverified": s["unverified"]}


BUILDERS = {
    "journeys.overview": lambda out, ev: journeys.overview_section(out, ev, _sample_info(ev)),
    "journeys.popular": lambda out, ev: journeys.popular_section(out, ev, _sample_info(ev)),
    "journeys.actions": lambda out, ev: journeys.actions_section(out, ev, _sample_info(ev)),
    "ux.quickwins": quickwins_section,
}


def section(key, out, errors, calls, ev, log=print):
    """One AI section's entry: its data, or the failure of the first stage it needs."""
    s = registry.SECTIONS[key]
    stages = registry.stages_for([key])
    entry = {"key": key, "group": s["group"], "kind": "ai", "block": s["block"], "title": s["title"], "compare": s["compare"],
             "collectors": s["collectors"], "stages": stages, "aiCalls": sum(calls.get(x, 0) for x in stages), "data": None}
    failed = [errors[x] for x in stages if x in errors]
    if failed:
        entry["error"] = failure_text(failed[0])
        return entry
    try:
        entry["data"] = BUILDERS[key](out, ev)
    except Exception as e:
        log(f"[sections] building {key} failed: {type(e).__name__}: {str(e)[:300]}")
        entry["error"] = "This section could not be built. The rest of the report is complete."
    return entry