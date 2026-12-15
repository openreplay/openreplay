"""Stage 3: the AI stages, and the maths that sizes what the model finds.

Division of labour, on purpose:
  - the model names, groups, rates and writes;
  - this file counts. Theme sizes, funnel steps, scores and shares are all
    computed here from the model's per-session answers, never taken from a
    number the model wrote.
The last step checks every number in the model's prose against the evidence.
"""
import math
import random
import re
import statistics
import time
import zlib
from collections import Counter

from . import report_types
from .llm import LLM, LLMError

DIMENSIONS = [("feedback", "Feedback"), ("errorRecovery", "Error recovery"), ("clarity", "Clarity"),
              ("consistency", "Consistency"), ("efficiency", "Efficiency"), ("trust", "Trust")]
OUTCOMES = ("achieved", "partial", "abandoned", "unclear")
KINDS = ("blocker", "friction", "confusion", "workaround", "slow", "delight")
MIN_RATED = 5          # a dimension needs this many rated sessions to get a score
REVIEW_BATCH = 8
MAP_CHUNK = 80


def log(msg):
    print(f"[analyze] {msg}", flush=True)


def pct(n, d):
    return round(100.0 * n / d, 1) if d else 0.0


def mmss(sec):
    sec = max(0, int(sec))
    return f"{sec // 60:02d}:{sec % 60:02d}"


# The journey texts are the original prompt sentences, so journey-mode prompts (and their cached
# answers) are unchanged; tracker mode gets its own description of the evidence.
REVIEW_EVIDENCE = {
    "journeys": "Each session was watched by a vision model, which wrote the narrative, the labels, the timed steps and any "
                "detected issues. You judge the experience from that evidence.",
    "events": "Each session comes with a timeline of tracked events: pages opened, clicks (with the button or link text when "
              "it has one), typing, failed requests, JavaScript errors, rage and dead clicks, and product events. Some "
              "sessions also have a narrative and labels written by a vision model that watched the replay. The timeline "
              "shows what the user did and what failed, not what was on screen: infer the user's goal from the pages and "
              "clicks, and do not describe screen content the evidence does not mention. Many failed requests and JavaScript "
              "errors happen in the background without the user noticing: count one against the experience only when the "
              "timeline shows the user was affected (they repeated the action, went back, stopped, or the next step did not "
              "happen). A timeline never shows success messages, so a missing confirmation is not a failure: when the user "
              "moved on to the next step, treat the step as done, and use \"unclear\" when the goal cannot be told. You judge "
              "the experience from that evidence.",
}
STEP_NAMES_SOURCE = {
    "journeys": "These are step names that a vision model wrote while watching user sessions of one product. The same action "
                "appears under many spellings (\"open session replay\", \"view session replay\", \"open second session replay\").",
    "events": "These are step names built from tracked events in user sessions of one product: \"Open <page path>\" for a "
              "page view (ids in the path are replaced by :id), \"Click '<text>'\" for a click and \"Type in '<field>'\" "
              "for typing. The same action appears under several names (\"Click 'Save'\" and \"Click 'Save changes'\", or "
              "two paths for one page).",
}


def mode(ev):
    return (ev.get("source") or {}).get("mode", "journeys")


def scope_text(ev):
    a, c = ev["audit"], ev["coverage"]
    flt = "; ".join(ev["filterDescription"]) or "all traffic"
    seg = f" (segment: {a['segmentName']})" if a.get("segmentName") else ""
    text = (f"\"{a['name']}\"{seg}, project {a['projectId']}. Sessions matching: {flt}. "
            f"Last {round(ev['period']['effectiveDays'])} days; {c['matched']} sessions matched, {c['read']} read.")
    if ev.get("reportType"):  # untyped audits keep the exact text above, so their cached answers stay valid
        text += " " + report_types.focus(ev["reportType"], ev.get("typeInputs") or {})
    return text


# ------------------------------------------------------------------ module facts

def dur(s):
    if s is None:
        return "unknown"
    return f"{round(s)} s" if s < 90 else f"{round(s / 60)} min"


def module_lines(ev, name):
    """Plain sentences carrying a module's numbers. They feed the facts (so synthesis can cite them and the
    number check accepts them) and the lead call."""
    m = (ev.get("modules") or {}).get(name) or {}
    if name == "compare":
        m = ev.get("compare") or {}
    if not m or m.get("error"):
        return []
    out = []
    if name == "traffic":
        out.append(f"{m['identifiedUsers']} identified users; {m['returningUsers']} of them ({m['returningPct']}%) had 2 or more "
                   f"sessions in the period; median {m['sessionsPerUserMedian']} sessions per user.")
        out.append(f"{m['onePagePct']}% of matched sessions viewed one page only; median session length {dur(m['medianDurationSec'])}.")
        for s in m["sources"][:6]:
            ex = f" (for example {', '.join(s['examples'])})" if s.get("examples") else ""
            out.append(f"Traffic source \"{s['source']}\"{ex}: {s['sessions']} sessions ({s['pct']}%), {s['onePagePct']}% viewed "
                       f"one page only, median length {dur(s['medianDurationSec'])}, {s['errorPct']}% hit an error.")
        if m["utmSessions"]:
            for x in m["campaigns"][:5]:
                out.append(f"Campaign {x['source']} / {x['medium'] or '-'} / {x['campaign'] or '-'}: {x['sessions']} sessions, "
                           f"{x['onePagePct']}% viewed one page only.")
        else:
            out.append("No matched session carries UTM campaign tags, so campaigns cannot be told apart.")
        for e in m["entryPages"][:5]:
            out.append(f"Entry page {e['page']}: {e['sessions']} sessions ({e['pct']}%), {e['onePagePct']}% left without "
                       f"opening another page, median length {dur(e['medianDurationSec'])}.")
        out.append("Most common last pages: " + ", ".join(f"{x['page']} ({x['sessions']} sessions)" for x in m["exitPages"][:4]) + ".")
    elif name == "speed":
        o = m["overall"]
        if o.get("lcp"):
            out.append(f"{m['loads']} page loads with timing data in {m['sessionsWithTimings']} sessions. Largest Contentful Paint "
                       f"(LCP): median {o['lcp']['median']} ms, p75 {o['lcp']['p75']} ms, {o['lcp']['poorPct']}% of loads poor "
                       f"(over 4000 ms).")
        for k, label, unit in (("fcp", "First Contentful Paint", "ms"), ("ttfb", "Time to first byte", "ms"),
                               ("inp", "Interaction to Next Paint (INP)", "ms"), ("cls", "Layout shift (CLS)", "")):
            if o.get(k):
                out.append(f"{label}: median {o[k]['median']}{(' ' + unit) if unit else ''}, p75 {o[k]['p75']}"
                           f"{(' ' + unit) if unit else ''}, {o[k]['poorPct']}% poor.")
        for p in m["pages"][:6]:
            l = p.get("lcp") or {}
            out.append(f"Page {p['page']}: {p['loads']} loads, {p['slowLoads']} slow ({p['slowPct']}%)" +
                       (f"; LCP median {l['median']} ms, p75 {l['p75']} ms" if l else "") +
                       (f"; TTFB median {p['ttfb']['median']} ms" if p.get("ttfb") else "") +
                       (f"; INP median {p['inp']['median']} ms" if p.get("inp") else "") + ".")
        la = m["leftAfterLoad"]
        if la["poor"]["loads"]:
            out.append(f"After a page load with poor LCP the session ended within {m['leaveWindowSec']} s in {la['poor']['leftPct']}% "
                       f"of {la['poor']['loads']} loads; after a load with good LCP, in {la['good']['leftPct']}% of {la['good']['loads']}.")
        for d in m["byDevice"][:3]:
            out.append(f"Device {d['device']}: median LCP {d['lcpMedian']} ms, {d['lcpPoorPct']}% of {d['loads']} loads poor.")
        for h in m["heavyPages"][:4]:
            out.append(f"Page {h['page']} in {h['sessions']} sessions: average CPU {h['avgCpuPct']}%, average {h['avgFps']} frames "
                       f"per second (lowest average {h['minFps']}), up to {h['maxHeapMb']} MB of JavaScript memory.")
        out.append(f"High-CPU warnings in {m['cpuIssueSessions']} sessions ({m['cpuIssuePct']}%); high-memory warnings in "
                   f"{m['memoryIssueSessions']} ({m['memoryIssuePct']}%).")
    elif name == "interaction":
        where = f" on {', '.join(m['focusPages'])}" if m.get("focusPages") else ""
        out.append(f"{m['clicks']} clicks{where} in {m['clickSessions']} sessions; median hesitation before a click {m['hesitationMedianMs']} "
                   f"ms; {m['unlabelledClickPct']}% of clicks were on elements without text. Dead clicks in {m['deadClickSessions']} "
                   f"sessions, rage clicks in {m['rageClickSessions']}.")
        for x in m["problemControls"][:8]:
            out.append(f"Control \"{x['label']}\" on {x['page']}: clicked in {x['sessions']} sessions; dead clicks in "
                       f"{x['deadSessions']} and rage clicks in {x['rageSessions']}" +
                       (f" ({x['problemPct']}% of the sessions that clicked it)." if x["problemPct"] is not None else "."))
        for x in m["slowControls"][:5]:
            out.append(f"Control \"{x['label']}\" on {x['page']}: median hesitation {x['hesitationMs']} ms (p75 {x['hesitationP75Ms']} "
                       f"ms) over {x['sessions']} sessions.")
        for f in m["fields"][:5]:
            out.append(f"Field \"{f['label']}\": typed in {f['sessions']} sessions; in {f['leftAfterSessions']} ({f['leftAfterPct']}%) "
                       f"it was the last thing typed before the session ended within {m['leaveWindowSec']} s.")
        for t in m["thrashing"][:3]:
            out.append(f"Mouse thrashing on {t['page']} in {t['sessions']} sessions.")
    elif name == "reliability":
        out.append(f"{m['affectedSessions']} of {m['sessions']} matched sessions ({m['affectedPct']}%) had at least one failure: "
                   f"failed request (4xx) in {m['sessions4xxPct']}%, server error (5xx) in {m['sessions5xxPct']}%, JavaScript error "
                   f"in {m['jsErrorPct']}%, crash in {m['crashPct']}%; {m['distinctFailures']} distinct failures.")
        for f in m["failures"][:10]:
            out.append(f"{f['name']}: {f['sessions']} sessions ({f['pct']}%), {f['users']} users, {f['events']} times; repeated in "
                       f"{f['repeatPct']}% of those sessions; the session ended within {m['leaveWindowSec']} s after the first one in "
                       f"{f['leftWithinPct']}%.")
        if m.get("leaveBaselinePct") is not None:
            out.append(f"Baseline: a session without failures ends within {m['leaveWindowSec']} s of a random moment in "
                       f"{m['leaveBaselinePct']}% of cases.")
    elif name == "adoption":
        out.append(f"{m['identifiedUsers']} identified users in scope; features come from the {m['featuresFrom']}.")
        for f in m["features"]:
            by = ""
            if f.get("byGroup"):
                by = f"; share of users by {m['breakdown'].lower()}: " + ", ".join(f"{g} {v}%" for g, v in f["byGroup"].items())
            out.append(f"Feature \"{f['name']}\": used by {f['users']} users ({f['usersPct']}%) in {f['sessions']} sessions "
                       f"({f['sessionsPct']}%); {f['repeatPct']}% of its users used it in 2 or more sessions; first use a median "
                       f"{dur(f['medianFirstUseSec'])} into the session{by}.")
        out.append(f"{m['usersWithNoneOfThese']} identified users ({m['usersWithNonePct']}%) used none of these features.")
    elif name == "paths":
        out.append(f"Goal \"{m['goal']}\": reached in {m['reached']} of {m['sessions']} sessions ({m['reachedPct']}%), a median "
                   f"{dur(m['medianSecToGoal'])} into the session.")
        for s in m["doBeforeGoal"][:6]:
            out.append(f"\"{s['step']}\" before the goal: {s['reachedBeforeGoalPct']}% of sessions that reached it, against "
                       f"{s['notReachedPct']}% of sessions that never did.")
        for s in m["moreCommonWithout"][:4]:
            out.append(f"\"{s['step']}\": {s['notReachedPct']}% of sessions that never reached the goal, against "
                       f"{s['reachedBeforeGoalPct']}% of successful sessions before the goal.")
        for s in m["lastStepWithoutGoal"][:5]:
            out.append(f"Last step in sessions without the goal: \"{s['step']}\" in {s['sessions']} ({s['pct']}%).")
        for e in m["byEntry"][:5]:
            out.append(f"Sessions entering on {e['page']}: {e['sessions']}, {e['reachedPct']}% reached the goal.")
        for d in m["byDevice"][:3]:
            out.append(f"Device {d['device']}: {d['sessions']} sessions, {d['reachedPct']}% reached the goal.")
    elif name == "flow":
        out.append(f"Flow \"{m['name']}\": {m['started']} sessions did the first step and {m['finished']} ({m['finishedPct']}%) "
                   f"reached the last one, in order.")
        for j, s in enumerate(m["steps"]):
            t = f"Flow step {j + 1}, \"{s['label']}\": {s['sessions']} sessions ({s['pctOfFirst']}% of those who started)"
            if j + 1 < len(m["steps"]):
                t += f"; {s['dropSessions']} ({s['dropPct']}%) did not reach the next step"
                if s.get("medianSecToNext") is not None:
                    t += f"; median {dur(s['medianSecToNext'])} to the next step"
                if s["lastPagesOfLeavers"]:
                    t += "; those who stopped last saw " + ", ".join(f"{p['page']} ({p['sessions']})" for p in s["lastPagesOfLeavers"])
            out.append(t + ".")
        for d in m["byDevice"][:3]:
            out.append(f"Device {d['device']}: {d['started']} started the flow, {d['finishedPct']}% finished it.")
    elif name == "compare":
        a, b = m["labelA"], m["labelB"]
        for r in m["rows"]:
            u = r["unit"]
            fmt = (lambda v: f"{v}%") if u == "%" else (lambda v: dur(v)) if u == "s" else (lambda v: f"{v} ms") if u == "ms" else str
            out.append(f"{r['metric']}: {a} {fmt(r['a'])}, {b} {fmt(r['b'])}.")
        for f in m["failures"][:10]:
            status = {"new": "seen only in the second group", "gone": "not seen in the second group", "both": "seen in both"}[f["status"]]
            out.append(f"{f['name']}: {f['aPct']}% of sessions {a}, {f['bPct']}% {b} ({status}).")
        for f in m["features"][:12]:
            out.append(f"Feature \"{f['name']}\" used by {f['aPct']}% of users {a} and {f['bPct']}% {b}.")
    return out


def lead_lines(ev):
    t = report_types.TYPES[ev["reportType"]]
    lead = t["lead"]
    if lead == "snapshot":
        return (module_lines(ev, "traffic")[:3] + module_lines(ev, "reliability")[:5] + module_lines(ev, "speed")[:4] +
                module_lines(ev, "interaction")[:5])
    if lead == "account":
        return module_lines(ev, "traffic")[:3] + module_lines(ev, "adoption") + module_lines(ev, "reliability")[:5]
    return module_lines(ev, lead)


def stage_lead(ev, llm, model, problems):
    lines = lead_lines(ev)
    if not lines:
        return None
    t = report_types.TYPES[ev["reportType"]]
    tables = "\n".join(f"- {l}" for l in lines)
    themes = "\n".join(f"- {p['title']}: {p['sessions']} of {p['reviewed']} sessions reviewed, est. {p['estPct']}%"
                       for p in problems[:6]) or "- (none)"
    allowed = numbers_in(tables) | numbers_in(themes) | numbers_in(scope_text(ev))

    def prose(d):
        yield "title", d.get("title", "")
        yield "note", d.get("note", "")
        for i, c in enumerate(d.get("callouts") or []):
            yield f"callout {i + 1}", (c.get("title") or "") + " " + (c.get("detail") or "")

    def bad_numbers(d):
        return [{"field": f, "number": f"{n:g}"} for f, text in prose(d) for n in sorted(numbers_in(text))
                if not (n <= 10 and n == int(n)) and n not in allowed]

    def shape(d):
        if not d.get("title") or not d.get("note") or not isinstance(d.get("callouts"), list):
            raise ValueError("title, note and callouts are required")

    def strict(d):
        shape(d)
        bad = bad_numbers(d)
        if bad:
            raise ValueError("these numbers are not in the measurements: " + ", ".join(f"{b['number']} ({b['field']})" for b in bad[:10]) +
                             ". Use a figure exactly as written, or say it in words.")

    prompt = llm.prompt("lead", type_title=t["title"], question=t["question"], audit=scope_text(ev), tables=tables, themes=themes)
    try:
        d = llm.call("lead", prompt, model, strict, retries=2)
    except LLMError:
        log("lead: number check still failing after retries; keeping the answer and flagging it")
        d = llm.call("lead_unchecked", prompt, model, shape, retries=1)
    return {"title": d["title"].strip(), "note": d["note"].strip(),
            "callouts": [{"title": (c.get("title") or "").strip(), "detail": (c.get("detail") or "").strip()} for c in d["callouts"][:3]],
            "unverified": bad_numbers(d), "lines": lines}


# ------------------------------------------------------------------ steps

def stage_steps(ev, llm, model, fast_model):
    raw = ev["steps"]
    names = Counter()
    for seq in raw.values():
        for n in {s[1].lower() for s in seq}:
            names[n] += 1
    if len(names) < 5:
        return None
    ordered = [n for n, _ in sorted(names.items(), key=lambda kv: (-kv[1], kv[0]))]
    if mode(ev) == "events":  # page and click names are many; a name seen once cannot shape a funnel
        ordered = [n for n in ordered if names[n] >= 2] or ordered[:160]
    head, tail = ordered[:160], ordered[160:]
    rng = random.Random(zlib.crc32(ev["audit"]["id"].encode()))
    sample = head + (rng.sample(tail, 60) if len(tail) > 60 else tail)
    listing = "\n".join(f"- {n} ({names[n]})" for n in sample)

    def check_define(d):
        ids = [s["id"] for s in d["steps"]]
        if not 3 <= len(ids) <= 30 or len(set(ids)) != len(ids):
            raise ValueError("need 3 to 30 steps with unique ids")
        for s in d["steps"]:
            if not re.match(r"^[a-z][a-z0-9_]{1,40}$", s["id"]) or not s.get("label"):
                raise ValueError(f"bad step {s}")
            if s.get("kind") not in (None, "action", "navigation"):
                raise ValueError(f"step {s['id']}: kind is \"action\" or \"navigation\", not {s['kind']!r}")

    defined = llm.call("steps_define", llm.prompt("steps_define", names_source=STEP_NAMES_SOURCE[mode(ev)],
                                                  scope=scope_text(ev), names=listing, max_steps="28"),
                       model, check_define)["steps"]
    for s in defined:  # an answer without kinds treats every step as an action, as before
        s["kind"] = s.get("kind") or "action"
    ids = {s["id"] for s in defined}
    catalogue = "\n".join(f"- {s['id']}: {s['label']} ({s.get('means', '')})" for s in defined)
    chunks = [ordered[i:i + MAP_CHUNK] for i in range(0, len(ordered), MAP_CHUNK)]

    def check_map(n):
        def check(d):
            if not isinstance(d, dict):
                raise ValueError("return one object keyed by the name's number")
            missing = [i for i in range(1, n + 1) if str(i) not in d]
            if len(missing) > max(2, n // 20):
                raise ValueError(f"{len(missing)} numbers have no step id, for example {missing[:5]}")
            bad = [v for v in d.values() if v != "other" and v not in ids]
            if bad:
                raise ValueError(f"unknown step ids: {bad[:5]}")
        return check

    prompts = [llm.prompt("steps_map", steps=catalogue, count=str(len(c)),
                          names="\n".join(f"{i + 1}. {n}" for i, n in enumerate(c))) for c in chunks]
    log(f"steps: {len(ordered)} distinct names -> {len(defined)} canonical steps ({len(chunks)} mapping calls)")
    mapped = llm.map("steps_map", prompts, fast_model, [check_map(len(c)) for c in chunks])
    mapping = {n: ms.get(str(i + 1), "other") for c, ms in zip(chunks, mapped) for i, n in enumerate(c)}

    seqs = {}
    for sid, seq in raw.items():
        out = []
        for t, name in seq:
            step = mapping.get(name.lower(), "other")
            if step != "other" and (not out or out[-1][1] != step):
                out.append((t, step))
        if out:
            seqs[sid] = out
    w = {s["id"]: s["w"] for s in ev["sessions"]}
    total_w = sum(w[sid] for sid in seqs) or 1
    reach = Counter()
    trans, loops = Counter(), Counter()
    for sid, seq in seqs.items():
        ids_in = [s for _, s in seq]
        for step in set(ids_in):
            reach[step] += 1
        for pair in set(zip(ids_in, ids_in[1:])):
            trans[pair] += 1
        seen = set()
        for a, b, c in zip(ids_in, ids_in[1:], ids_in[2:]):
            if a == c and a != b:
                seen.add(tuple(sorted((a, b))))
        for pair in seen:
            loops[pair] += 1
    label = {s["id"]: s["label"] for s in defined}
    top = [{"id": k, "label": label[k], "sessions": n,
            "pct": round(100 * sum(w[sid] for sid, seq in seqs.items() if any(s == k for _, s in seq)) / total_w, 1)}
           for k, n in sorted(reach.items(), key=lambda kv: (-kv[1], kv[0]))]
    return {"defined": defined, "label": label, "seqs": seqs, "sessionsWithSteps": len(seqs), "topSteps": top,
            "transitions": [{"from": a, "to": b, "sessions": n}
                            for (a, b), n in sorted(trans.items(), key=lambda kv: (-kv[1], kv[0]))[:30]],
            "loops": [{"a": label[a], "b": label[b], "sessions": n, "pct": pct(n, len(seqs))}
                      for (a, b), n in sorted(loops.items(), key=lambda kv: (-kv[1], kv[0]))[:6] if n >= 3],
            "distinctRawNames": len(ordered), "unmappedPct": pct(sum(1 for m in mapping.values() if m == "other"), len(mapping))}


def compute_funnel(funnel, st, weights):
    steps, seqs = funnel["steps"], st["seqs"]
    reached = [[] for _ in steps]
    gaps = [[] for _ in steps]
    for sid, seq in seqs.items():
        pos, prev_t = 0, None
        for j, want in enumerate(steps):
            hit = next((k for k in range(pos, len(seq)) if seq[k][1] == want), None)
            if hit is None:
                break
            reached[j].append(sid)
            if prev_t is not None:
                gaps[j - 1].append(seq[hit][0] - prev_t)
            prev_t, pos = seq[hit][0], hit + 1
    base = len(reached[0])
    out = []
    for j, sid_list in enumerate(reached):
        n = len(sid_list)
        nxt = len(reached[j + 1]) if j + 1 < len(steps) else None
        out.append({"id": steps[j], "label": st["label"][steps[j]], "sessions": n, "pctOfFirst": pct(n, base),
                    "dropSessions": (n - nxt) if nxt is not None else 0,
                    "dropPct": pct(n - nxt, n) if nxt is not None else 0.0,
                    "medianSecToNext": round(statistics.median(gaps[j])) if gaps[j] else None})
    return {"name": funnel["name"], "why": funnel.get("why", ""), "steps": out,
            "sessionsWithSteps": st["sessionsWithSteps"]}


def stage_funnels(ev, llm, model, st, jobs):
    if not st or len(st["topSteps"]) < 3:
        return []
    ids = {s["id"] for s in st["defined"]}
    steps = "\n".join(f"- {s['id']} | {s['label']} | {s['pct']}% | {s['sessions']} sessions" for s in st["topSteps"])
    trans = "\n".join(f"- {t['from']} -> {t['to']} ({t['sessions']})" for t in st["transitions"][:25])
    goals = "\n".join(f"- {j['label']} ({j['sessions']})" for j in jobs) or "- (none)"

    def check(d):
        fs = d["funnels"]
        if len(fs) > 2:
            raise ValueError("return at most 2 funnels")
        for f in fs:
            if not 3 <= len(f["steps"]) <= 6 or len(set(f["steps"])) != len(f["steps"]):
                raise ValueError(f"funnel {f.get('name')!r} has {len(f['steps'])} steps ({len(set(f['steps']))} distinct); "
                                 "each funnel needs 3 to 6 distinct steps. Drop a funnel you cannot make that long.")
            bad = [s for s in f["steps"] if s not in ids]
            if bad:
                raise ValueError(f"unknown step ids {bad}")

    try:
        res = llm.call("funnels", llm.prompt("funnels", scope=scope_text(ev), steps=steps, transitions=trans, goals=goals),
                       model, check)
    except LLMError as e:  # a funnel is optional: the report says no flow was found rather than failing
        log(f"funnels: no valid answer ({e}); the report goes on without a funnel")
        return []
    w = {s["id"]: s["w"] for s in ev["sessions"]}
    out = [compute_funnel(f, st, w) for f in res["funnels"]]
    for i, f in enumerate(out):
        f["id"] = f"f{i + 1}"
    return out


# ------------------------------------------------------------------ review

def timeline_line(e):
    v, x, n = e.get("v", ""), e.get("x", ""), e.get("n", 1)
    k = e["k"]
    if k == "page":
        text = f"opened {v}" + (f' ("{x}")' if x else "")
    elif k == "click":
        text = f'clicked "{v}"' if v else "clicked an unlabelled element"
    elif k == "input":
        text = f'typed in "{v}"' if v else "typed in a field"
    elif k == "request":
        text = f"request {v} failed with {x}"
    elif k == "error":
        text = f"JavaScript error: {v}"
    elif k == "issue":
        label = v.replace("_", " ")
        text = f"{label} on \"{x}\"" if x and v in ("click_rage", "dead_click") else f"{label}" + (f" ({x})" if x else "")
    else:
        text = f"product event {v}"
    return f"{mmss(e['t'])} {text}" + (f" ×{n}" if n > 1 else "")


def events_block(n, s, head=70, tail=30):
    tl = s.get("timeline") or []
    lines = [f"### Session {n}",
             f"Length: {max(1, round(s['durationSec'] / 60))} min · Pages: {s.get('pages', '?')} · Device: {s.get('device') or '?'} · "
             f"Tracker issues: {', '.join(t for t in s.get('trackerIssues', []) if t != 'custom') or 'none'}"]
    if s.get("journey"):
        lines += [f"Labels: {', '.join(s['labels']) or 'none'}", f"Summary: {s['summary']}", f"Narrative: {s['journey']}"]
    shown = tl if len(tl) <= head + tail else tl[:head] + [None] + tl[-tail:]
    lines.append("Timeline (time from session start):")
    lines += [f"... {len(tl) - head - tail} more events ..." if e is None else timeline_line(e) for e in shown]
    return "\n".join(lines)


def session_block(n, s, raw_steps):
    if "timeline" in s:
        return events_block(n, s)
    lines = [f"### Session {n}", f"Length: {max(1, round(s['durationSec'] / 60))} min · Labels: {', '.join(s['labels']) or 'none'}",
             f"Summary: {s['summary']}", f"Narrative: {s['journey']}"]
    if s["issues"]:
        lines.append("Detected issues: " + "; ".join(f"{i['name']} at {i['at']} ({i['description']})" for i in s["issues"]))
    seq = raw_steps.get(s["id"]) or []
    if seq:
        t0 = min(s["ts"], seq[0][0])
        lines.append("Steps: " + "; ".join(f"{mmss(t - t0)} {name}" for t, name in seq[:45]))
    return "\n".join(lines)


def stage_review(ev, llm, model):
    reviewed = [s for s in ev["sessions"] if s["review"]]
    batches = [reviewed[i:i + REVIEW_BATCH] for i in range(0, len(reviewed), REVIEW_BATCH)]
    prompts, validators, offset = [], [], 0
    for b in batches:
        nums = list(range(offset + 1, offset + len(b) + 1))
        offset += len(b)
        prompts.append(llm.prompt("review", evidence=REVIEW_EVIDENCE[mode(ev)], scope=scope_text(ev),
                                  sessions="\n\n".join(session_block(n, s, ev["steps"]) for n, s in zip(nums, b))))

        def check(d, nums=nums):
            if not isinstance(d, list) or [x.get("i") for x in d] != nums:
                raise ValueError(f"return exactly one object per session, with i = {nums}")
            for x in d:
                if x.get("outcome") not in OUTCOMES:
                    raise ValueError(f"session {x.get('i')}: outcome must be one of {OUTCOMES}")
                if not isinstance(x.get("ratings"), dict) or not isinstance(x.get("moments"), list):
                    raise ValueError(f"session {x.get('i')}: ratings object and moments array are required")
                for m in x["moments"]:
                    if m.get("kind") not in KINDS or not m.get("what"):
                        raise ValueError(f"session {x.get('i')}: bad moment {m}")
        validators.append(check)
    log(f"review: {len(reviewed)} sessions in {len(batches)} calls")
    answers = [x for batch in llm.map("review", prompts, model, validators) for x in batch]
    out = []
    for s, a in zip(reviewed, answers):
        ratings = {}
        for key, _ in DIMENSIONS:
            v = a["ratings"].get(key)
            ratings[key] = int(v) if isinstance(v, (int, float)) and 1 <= v <= 5 else None
        moments = []
        for j, m in enumerate(a["moments"][:4]):
            sev = m.get("severity")
            moments.append({"id": f"s{a['i']}.m{j + 1}", "kind": m["kind"], "what": m["what"].strip(),
                            "where": (m.get("where") or "").strip(), "at": m.get("at") if re.match(r"^\d{1,3}:\d{2}$", str(m.get("at"))) else None,
                            "severity": int(sev) if sev in (1, 2, 3) else 1})
        out.append({"n": a["i"], "sessionId": s["id"], "rw": s["reviewWeight"] or 0.0, "goal": (a.get("goal") or "").strip(),
                    "area": (a.get("area") or "").strip(), "outcome": a["outcome"], "ratings": ratings, "moments": moments,
                    "summary": s["summary"], "ts": s["ts"]})
    return out


def scorecard(reviews):
    rows, scores = [], []
    for key, label in DIMENSIONS:
        rated = [(r["ratings"][key], r["rw"]) for r in reviews if r["ratings"][key] is not None]
        dist = [sum(1 for v, _ in rated if v == k) for k in range(1, 6)]
        row = {"key": key, "label": label, "rated": len(rated), "distribution": dist, "score": None, "lowPct": None, "note": ""}
        sw = sum(w for _, w in rated)
        if len(rated) >= MIN_RATED and sw:
            mean = sum(v * w for v, w in rated) / sw
            row["score"] = round((mean - 1) / 4 * 100)
            row["lowPct"] = round(100 * sum(w for v, w in rated if v <= 2) / sw, 1)
            scores.append(row["score"])
        rows.append(row)
    health = round(sum(scores) / len(scores)) if len(scores) >= 3 else None
    return rows, health


# ------------------------------------------------------------------ themes

def stage_themes(ev, llm, model, reviews):
    moments = [(r, m) for r in reviews for m in r["moments"]]
    if not moments:
        return [], [], []
    mlines = "\n".join(f"{m['id']} | {m['kind']} | {m['severity']} | {m['where']} | {m['what']}" for _, m in moments)
    glines = "\n".join(f"{r['n']} | {r['goal']} | {r['outcome']}" for r in reviews)
    known = {m["id"] for _, m in moments}

    def check(d):
        if not isinstance(d.get("themes"), list) or not isinstance(d.get("jobs"), list):
            raise ValueError("themes and jobs arrays are required")
        for t in d["themes"]:
            if t.get("kind") not in ("problem", "strength") or not t.get("title"):
                raise ValueError(f"bad theme {t.get('id')}")
            t["momentIds"] = [i for i in t.get("momentIds", []) if i in known]

    res = llm.call("themes", llm.prompt("themes", scope=scope_text(ev), moments=mlines, goals=glines,
                                        max_problems="9", max_strengths="3", max_jobs="7"), model, check)
    by_m = {m["id"]: (r, m) for r, m in moments}
    total_rw = sum(r["rw"] for r in reviews) or 1
    neff = total_rw ** 2 / (sum(r["rw"] ** 2 for r in reviews) or 1)
    overall_abandoned = pct(sum(1 for r in reviews if r["outcome"] == "abandoned"), len(reviews))
    themes = []
    for t in res["themes"]:
        pairs = [by_m[i] for i in t["momentIds"]]
        sess = {r["sessionId"]: r for r, _ in pairs}
        if not sess or (len(sess) < 2 and not any(m["severity"] == 3 for _, m in pairs)):
            continue
        p = sum(r["rw"] for r in sess.values()) / total_rw
        ev_m = sorted(pairs, key=lambda rm: (-rm[1]["severity"], rm[1]["at"] is None, -rm[0]["ts"]))[:4]
        themes.append({
            "kind": t["kind"], "title": t["title"].strip(), "description": (t.get("description") or "").strip(),
            "area": (t.get("area") or "").strip(), "sessions": len(sess), "reviewed": len(reviews),
            "estPct": round(100 * p, 1), "margin": round(100 * 1.96 * math.sqrt(max(p * (1 - p), 1e-9) / neff), 1),
            "abandonedSessions": sum(1 for r in sess.values() if r["outcome"] == "abandoned"),
            "abandonedPct": pct(sum(1 for r in sess.values() if r["outcome"] == "abandoned"), len(sess)),
            "overallAbandonedPct": overall_abandoned,
            "blockers": sum(1 for _, m in pairs if m["severity"] == 3),
            "avgSeverity": round(sum(m["severity"] for _, m in pairs) / len(pairs), 1),
            "evidence": [{"sessionId": r["sessionId"], "at": m["at"], "note": m["what"], "kind": m["kind"]} for r, m in ev_m],
        })
    problems = sorted([t for t in themes if t["kind"] == "problem"], key=lambda t: -(t["estPct"] * t["avgSeverity"]))
    strengths = sorted([t for t in themes if t["kind"] == "strength"], key=lambda t: -t["estPct"])
    for i, t in enumerate(problems):
        t["id"] = f"t{i + 1}"
    for i, t in enumerate(strengths):
        t["id"] = f"s{i + 1}"

    by_n = {r["n"]: r for r in reviews}
    taken, jobs = set(), []
    for j in res["jobs"]:
        ns = [n for n in j.get("sessions", []) if n in by_n and n not in taken]
        taken.update(ns)
        if ns:
            jobs.append({"label": j.get("label", "Other").strip(), "ns": ns})
    rest = [n for n in by_n if n not in taken]
    if rest:
        other = next((j for j in jobs if j["label"].lower() == "other"), None)
        if other:
            other["ns"] += rest
        else:
            jobs.append({"label": "Other", "ns": rest})
    out_jobs = []
    for j in jobs:
        rs = [by_n[n] for n in j["ns"]]
        out_jobs.append({"label": j["label"], "sessions": len(rs),
                         "estPct": round(100 * sum(r["rw"] for r in rs) / total_rw, 1),
                         **{o: sum(1 for r in rs if r["outcome"] == o) for o in OUTCOMES}})
    out_jobs.sort(key=lambda j: (j["label"].lower() == "other", -j["sessions"]))
    return problems, strengths, out_jobs


# ------------------------------------------------------------------ issue families

def stage_issues(ev, llm, model):
    issues = ev["issues"]
    if not issues:
        return []
    names = [i["name"] for i in issues]
    lines = "\n".join(f"{i['name']} | {i['sessions']} | {i['description'][:260]}" for i in issues)

    def check(d):
        if not isinstance(d.get("families"), list) or not d["families"]:
            raise ValueError("families array is required")
        for f in d["families"]:
            if not f.get("title"):
                raise ValueError("every family needs a title")

    res = llm.call("issues", llm.prompt("issues", scope=scope_text(ev), issues=lines), model, check)
    by_name = {i["name"]: i for i in issues}
    taken, fams = set(), []
    for f in res["families"]:
        mine = [n for n in f.get("issueNames", []) if n in by_name and n not in taken]
        taken.update(mine)
        if mine:
            fams.append((f, mine))
    for n in names:
        if n not in taken:
            fams.append(({"title": n.replace("_", " ").capitalize(), "userImpact": by_name[n]["description"],
                          "likelyCause": "Unknown from this evidence", "ownerArea": "", "blocksTask": False}, [n]))
    total_w = sum(s["w"] for s in ev["sessions"]) or 1
    out = []
    for f, mine in fams:
        ss = [s for s in ev["sessions"] if any(i["name"] in mine for i in s["issues"])]
        dropped = sum(1 for s in ss if "drop_off" in s["labels"]) if mode(ev) == "journeys" else None
        p = round(100 * sum(s["w"] for s in ss) / total_w, 1)
        blocks = bool(f.get("blocksTask"))
        impacts = [by_name[n]["projectImpactPct"] for n in mine if by_name[n]["projectImpactPct"] is not None]
        firsts = [by_name[n]["firstSeen"] for n in mine if by_name[n]["firstSeen"]]
        ex = [dict(e, issue=n) for n in mine for e in by_name[n]["examples"]][:4]
        out.append({
            "title": f["title"].strip(), "issueNames": mine, "userImpact": (f.get("userImpact") or "").strip(),
            "likelyCause": (f.get("likelyCause") or "").strip(), "ownerArea": (f.get("ownerArea") or "").strip(),
            "blocksTask": blocks, "sessions": len(ss), "pct": p, "droppedSessions": dropped,
            "dropPct": pct(dropped, len(ss)) if dropped is not None else None,
            # stated in references/report-schema.md: blocking and seen 3+ times is critical; blocking twice, or
            # non-blocking but in 5%+ of sessions, is major; a single sighting is always minor
            "severity": "critical" if blocks and len(ss) >= 3 else "major" if (blocks and len(ss) >= 2) or p >= 5 else "minor",
            "isNewInPeriod": all(by_name[n]["isNewInPeriod"] for n in mine),
            "firstSeen": min(int(x) for x in firsts) if firsts else None,
            "projectImpactUpToPct": round(sum(impacts), 2) if impacts else None,
            "evidence": [{"sessionId": e["sessionId"], "at": e["at"], "note": e["description"], "kind": "issue"} for e in ex],
        })
    out.sort(key=lambda f: ({"critical": 0, "major": 1, "minor": 2}[f["severity"]], -f["sessions"]))
    for i, f in enumerate(out):
        f["id"] = f"i{i + 1}"
    return out


# ------------------------------------------------------------------ facts and synthesis

ISSUE_TYPE_LABELS = {"dead_click": "dead clicks", "click_rage": "rage clicks", "bad_request": "failed requests",
                     "js_exception": "JavaScript errors", "app_crash": "crashes", "cpu": "high CPU", "memory": "high memory",
                     "slow_resource": "slow resources", "slow_page_load": "slow page loads", "missing_resource": "missing resources",
                     "excessive_scrolling": "excessive scrolling", "mouse_thrashing": "mouse thrashing", "crash": "crashes"}


def build_facts(ev, score_rows, health, reviews, st):
    c, pop, proj = ev["coverage"], ev["population"], ev["project"]
    facts = []

    def add(text):
        facts.append({"id": f"f{len(facts) + 1}", "text": text})

    days = round(ev["period"]["effectiveDays"])
    add(f"{c['matched']} sessions matched the audit in the last {days} days. That is {c['trafficPct']}% of the project's "
        f"{c['projectSessions']} sessions.")
    if mode(ev) == "journeys":
        add(f"{c['analysedInScope']} matched sessions ({c['analysedPct']}%) were analysed by the vision model; {c['read']} were read "
            f"for this audit and {c['reviewed']} were reviewed in depth.")
    else:
        add(f"{c['analysedInScope']} matched sessions ({c['analysedPct']}%) were analysed by the vision model, so this audit reads "
            f"tracker data: a random sample of {c['read']} matched sessions, {c['reviewed']} of them reviewed in depth from their "
            f"event timelines ({c.get('reviewedWithJourney', 0)} of those also had a vision-model narrative).")
    if ev["period"]["clamped"]:
        add(ev["period"]["note"])
    if health is not None:
        add(f"Health is {health} out of 100, the average of the rated scorecard dimensions.")
    for r in score_rows:
        if r["score"] is None:
            add(f"{r['label']} was not rated: only {r['rated']} reviewed sessions gave evidence for it.")
        else:
            add(f"{r['label']} scores {r['score']} out of 100 from {r['rated']} rated sessions; an estimated {r['lowPct']}% of "
                f"them rated 2 or lower out of 5.")
    total_rw = sum(r["rw"] for r in reviews) or 1
    shares = {o: round(100 * sum(r["rw"] for r in reviews if r["outcome"] == o) / total_rw, 1) for o in OUTCOMES}
    add(f"Among reviewed sessions the user's goal was achieved in an estimated {shares['achieved']}%, partly achieved in "
        f"{shares['partial']}%, abandoned in {shares['abandoned']}% and unclear in {shares['unclear']}%.")
    for s in ev["signals"]:
        if s.get("exact"):
            t = (f"{s['label']}: {s['pct']}% of the {s['of']} matched sessions ({s['n']}), counted on every session; "
                 f"first half of the period {s['firstHalfPct']}%, second half {s['secondHalfPct']}%")
        else:
            t = (f"{s['label']}: est. {s['pct']}% of sessions (margin {s['margin']} points, {s['n']} of {c['read']} read); "
                 f"first half of the period {s['firstHalfPct']}%, second half {s['secondHalfPct']}%")
        if s.get("projectPct") is not None:
            t += f"; whole project {s['projectPct']}%"
        add(t + ".")
    add(f"Median session length is {round(pop['medianDurationSec'] / 60)} minutes with a median of {pop['medianPages']:g} pages"
        + (f"; whole project {round(proj['medianDurationSec'] / 60)} minutes and {proj['medianPages']:g} pages." if proj else "."))
    for k, v in list(pop["issueTypes"].items())[:6]:
        if k == "custom":
            continue
        t = f"Tracker-detected {ISSUE_TYPE_LABELS.get(k, k.replace('_', ' '))} occur in {v['pct']}% of matched sessions ({v['sessions']})"
        if proj and k in proj["issueTypes"]:
            t += f"; whole project {proj['issueTypes'][k]['pct']}%"
        add(t + ".")
    dev = pop["device"]
    add("Devices: " + ", ".join(f"{k} {v['pct']}% ({v['sessions']} sessions)" for k, v in dev.items()) + ".")
    h = ev["populationHalves"]
    add(f"Matched sessions in the first half of the period: {h['first'].get('sessions', 0)}; in the second half: "
        f"{h['second'].get('sessions', 0)}.")
    if st:
        for l in st["loops"][:3]:
            add(f"{l['sessions']} of {st['sessionsWithSteps']} sessions go back and forth between \"{l['a']}\" and \"{l['b']}\".")
    if mode(ev) == "journeys":
        add(f"Estimates are corrected for how sessions were sampled; the effective sample size is {c['effectiveSample']}.")
    else:
        add(f"The {c['read']} sessions read are a uniform random sample of the matched sessions, so they need no weighting. "
            "Tracker signal rates are counted on every matched session; shares from the review are estimates.")
    for name in list(ev.get("modules") or {}) + (["compare"] if ev.get("compare") else []):
        for line in module_lines(ev, name):  # exact measurements over every matched session
            add(line)
    return facts, shares


def flow_funnel(ev):
    """The flow a user set in the audit definition, in the shape the synthesis and report expect."""
    m = (ev.get("modules") or {}).get("flow")
    if not m or m.get("error") or not m.get("steps"):
        return None
    return {"id": "f1", "name": m["name"], "why": "Steps set in the audit definition, counted on every matched session.",
            "sessionsWithSteps": m["started"],
            "steps": [{"id": f"s{j + 1}", "label": s["label"], "sessions": s["sessions"], "pctOfFirst": s["pctOfFirst"],
                       "dropSessions": s["dropSessions"], "dropPct": s["dropPct"], "medianSecToNext": s["medianSecToNext"]}
                      for j, s in enumerate(m["steps"])]}


NUM = re.compile(r"(?<![A-Za-z#:@.\d])(\d+(?:[.,]\d+)?)(?![\d:])")


def numbers_in(text):
    out = set()
    for m in NUM.finditer(text.replace(",", "")):
        out.add(float(m.group(1)))
    return out


def prose_fields(syn):
    yield "headline", syn.get("headline", "")
    yield "summary", syn.get("summary", "")
    for i, f in enumerate(syn.get("findings", [])):
        yield f"finding {i + 1}", f.get("title", "") + " " + f.get("detail", "")
    for i, f in enumerate(syn.get("wins", [])):
        yield f"win {i + 1}", f.get("title", "") + " " + f.get("detail", "")
    for k, v in (syn.get("scorecardNotes") or {}).items():
        yield f"scorecard note {k}", v or ""
    for i, r in enumerate(syn.get("recommendations", [])):
        yield f"recommendation {i + 1}", " ".join([r.get("title", ""), r.get("why", ""), r.get("expected", "")])
    yield "journey note", (syn.get("journeyNote") or "") + " " + (syn.get("journeyCallout") or "")


def unverified_numbers(syn, allowed):
    bad = []
    for field, text in prose_fields(syn):
        for n in sorted(numbers_in(text)):
            if n <= 10 and n == int(n):   # "step 2", "3 of the 4 themes"
                continue
            if n not in allowed:
                bad.append({"field": field, "number": f"{n:g}"})
    return bad


def stage_synthesis(ev, llm, model, facts, problems, strengths, families, funnels, jobs):
    def theme_line(t):
        ex = " / ".join(f"\"{e['note']}\"" for e in t["evidence"][:2])
        return (f"{t['id']} | {t['title']} | {t['sessions']} of {t['reviewed']} sessions reviewed, est. {t['estPct']}% of matched "
                f"sessions (margin {t['margin']}); {t['abandonedSessions']} of those {t['sessions']} were abandoned "
                f"({t['abandonedPct']}% against {t['overallAbandonedPct']}% of all reviewed) | {t['description']} | e.g. {ex}")

    def family_line(f):
        new = "new in this period; " if f["isNewInPeriod"] else ""
        drop = (f"{f['droppedSessions']} of them dropped off ({f['dropPct']}% against {ev['dropBaselinePct']}% overall); "
                if f["droppedSessions"] is not None else "")
        return (f"{f['id']} | {f['title']} | {f['sessions']} sessions read, est. {f['pct']}% of matched sessions; "
                f"{drop}{new}"
                f"{'blocks the task' if f['blocksTask'] else 'user can continue'} | {f['userImpact']} | {f['likelyCause']}")

    def funnel_line(f):
        steps = " -> ".join(f"{s['label']} ({s['sessions']})" for s in f["steps"])
        losses = "; ".join(f"{s['dropPct']}% lost after \"{s['label']}\"" for s in f["steps"][:-1])
        return f"{f['id']} | {f['name']} | {steps} | {losses} | out of {f['sessionsWithSteps']} sessions with step data"

    def job_line(j):
        return (f"{j['label']} | {j['sessions']} sessions reviewed, est. {j['estPct']}% | achieved {j['achieved']}, partial "
                f"{j['partial']}, abandoned {j['abandoned']}, unclear {j['unclear']}")

    blocks = {
        "facts": "\n".join(f"{f['id']}: {f['text']}" for f in facts),
        "themes": "\n".join(theme_line(t) for t in problems) or "(none found)",
        "strengths": "\n".join(theme_line(t) for t in strengths) or "(none found)",
        "families": "\n".join(family_line(f) for f in families) or "(no issues detected in these sessions)",
        "funnels": "\n".join(funnel_line(f) for f in funnels) or "(no step data)",
        "jobs": "\n".join(job_line(j) for j in jobs) or "(none)",
    }
    allowed = set()
    for v in blocks.values():
        allowed |= numbers_in(v)
    known_refs = {t["id"] for t in problems} | {t["id"] for t in strengths} | {f["id"] for f in families} | {f["id"] for f in funnels}
    known_facts = {f["id"] for f in facts}
    prompt = llm.prompt("synthesis", audit=scope_text(ev), **blocks)

    def shape(d):
        for k in ("headline", "summary", "findings", "recommendations", "scorecardNotes"):
            if k not in d:
                raise ValueError(f"missing {k}")
        if not 3 <= len(d["findings"]) <= 8:
            raise ValueError("return 4 to 7 findings")
        for f in d["findings"]:
            if f.get("severity") not in ("critical", "major", "minor"):
                raise ValueError("finding severity must be critical, major or minor")
            f["refs"] = [r for r in f.get("refs", []) if r in known_refs]
            f["facts"] = [r for r in f.get("facts", []) if r in known_facts]
            if not f["refs"] and not f["facts"]:
                raise ValueError(f"finding '{f.get('title')}' cites no theme, issue family, funnel or fact that exists")

    ids_in_prose = re.compile(r"\s*\((?:[ftis]\d+(?:\s*,\s*|\s+and\s+)?)+\)")

    def strict(d):
        shape(d)
        leaked = [field for field, text in prose_fields(d) if ids_in_prose.search(text)]
        if leaked:
            raise ValueError("ids like (f3) or (t2) appear in the text of: " + ", ".join(leaked[:8]) +
                             ". Remove them from sentences; ids belong only in the refs and facts arrays.")
        bad = unverified_numbers(d, allowed)
        if bad:
            raise ValueError("these numbers are not in the evidence: " +
                             ", ".join(f"{b['number']} ({b['field']})" for b in bad[:12]) +
                             ". Use a figure exactly as written in the evidence, or say it in words.")

    try:
        syn = llm.call("synthesis", prompt, model, strict, retries=2)
    except LLMError:
        log("synthesis: number check still failing after retries; keeping the answer and flagging it")
        syn = llm.call("synthesis_unchecked", prompt, model, shape, retries=1)
    return syn, unverified_numbers(syn, allowed), len(allowed)


# ------------------------------------------------------------------ assemble

def limits(ev, score_rows, st, reviews):
    c = ev["coverage"]
    out = []
    if ev["period"]["clamped"]:
        out.append(ev["period"]["note"])
    if mode(ev) == "events":
        src = ev["source"]
        why = ("Melonade data was switched off for this run." if src.get("melonadeIgnored") else
               f"Only {c['analysedInScope']} matched sessions ({c['analysedPct']}%) were analysed by the vision model, fewer than "
               f"{src.get('minJourneys', 40)}." if src.get("requested") == "auto" else "Tracker data was chosen for this run.")
        out.append(why + " The audit reads tracker data instead: pages, clicks, typing, failed requests, errors and tracker "
                   "issues. It does not see what was on screen, so goals and outcomes are inferred from what users opened and clicked.")
        out.append(f"Tracker signal rates are counted on all {c['matched']} matched sessions. Scorecard, themes and outcomes come from "
                   f"{c['reviewed']} sessions of a uniform random sample and are estimates.")
        out.append("Drop-off and completed workflows need the vision model's labels, so they are not reported as rates; the "
                   "review outcome (achieved, partial, abandoned) stands in for them.")
        out.append("Scores from tracker data are not comparable with scores from vision-model journeys. Timelines show every "
                   "ignored click and failed request but not the screen; on the same pages, tracker-based health came out 12 to "
                   "20 points lower. Compare audits that used the same source.")
    else:
        out.append(f"{c['analysedPct']}% of matched sessions were analysed by the vision model. Rates are estimates from those "
                   f"{c['read']} sessions, corrected for sampling, and each carries a margin.")
    if c["trafficInUnanalysedClustersPct"] >= 3:
        out.append(f"{c['trafficInUnanalysedClustersPct']}% of matched sessions belong to behaviour clusters with no analysed "
                   "session, so nothing here speaks for them.")
    out.append(f"Scorecard, themes and jobs come from {len(reviews)} sessions reviewed in depth. A theme seen in 2 or 3 sessions is "
               "a lead to check in the replays, not a measured rate.")
    unrated = [r["label"] for r in score_rows if r["score"] is None]
    if unrated:
        out.append("Not scored for lack of evidence: " + ", ".join(unrated) + ".")
    small = [k for k, v in ev["population"]["device"].items() if v["sessions"] < 30]
    if small:
        out.append("Too few sessions to report separately: " + ", ".join(small) + ".")
    if st:
        if mode(ev) == "journeys":
            out.append(f"Funnels use step names written by the vision model ({st['distinctRawNames']} spellings merged into "
                       f"{len(st['defined'])} steps by an AI call; {st['unmappedPct']}% of spellings were not user actions and were left out).")
        else:
            out.append(f"Funnels use steps built from page views and click texts ({st['distinctRawNames']} names merged into "
                       f"{len(st['defined'])} steps by an AI call; names seen in only one session and {st['unmappedPct']}% of the rest "
                       "were left out).")
    out.append("Issue likely causes are hypotheses from issue descriptions, not from code or logs.")
    return out


def analyze(ev, out_dir, model="sonnet", fast_model="haiku", workers=4, provider="auto", llm=None, **llm_options):
    """`llm` lets a caller (the prompt lab) pass its own client; otherwise one is made from
    `llm_options` (region, prompts_dir, templates, inference) with the cache in `out_dir`."""
    llm = llm or LLM(out_dir, workers, provider, **llm_options)
    log(f"AI provider: {llm.provider} ({llm.model_id(model)} for review and synthesis, {llm.model_id(fast_model)} for step mapping)")
    a, c = ev["audit"], ev["coverage"]
    st = stage_steps(ev, llm, model, fast_model)
    reviews = stage_review(ev, llm, model)
    score_rows, health = scorecard(reviews)
    problems, strengths, jobs = stage_themes(ev, llm, model, reviews)
    log(f"themes: {len(problems)} problems, {len(strengths)} strengths, {len(jobs)} jobs")
    user_flow = flow_funnel(ev)
    funnels = [user_flow] if user_flow else stage_funnels(ev, llm, model, st, jobs)
    families = stage_issues(ev, llm, model)
    log(f"funnels: {len(funnels)}, issue families: {len(families)}")
    facts, outcome_shares = build_facts(ev, score_rows, health, reviews, st)
    lead = stage_lead(ev, llm, model, problems) if ev.get("reportType") else None
    if lead:
        log(f"lead: \"{lead['title']}\", {len(lead['unverified'])} unverified numbers")
    syn, unverified, n_allowed = stage_synthesis(ev, llm, model, facts, problems, strengths, families, funnels, jobs)
    log(f"synthesis: {len(syn['findings'])} findings, {len(syn['recommendations'])} recommendations, "
        f"{len(unverified)} unverified numbers")

    ref_evidence = {t["id"]: t["evidence"] for t in problems + strengths}
    ref_evidence.update({f["id"]: f["evidence"] for f in families})
    ref_title = {t["id"]: t["title"] for t in problems + strengths}
    ref_title.update({f["id"]: f["title"] for f in families})
    ref_title.update({f["id"]: f["name"] for f in funnels})

    def with_evidence(items):
        out = []
        for f in items:
            evi, seen = [], set()
            for r in f.get("refs", []):
                for e in ref_evidence.get(r, [])[:2]:
                    if e["sessionId"] not in seen and len(evi) < 4:
                        seen.add(e["sessionId"])
                        evi.append(e)
            out.append({**f, "refTitles": [ref_title[r] for r in f.get("refs", []) if r in ref_title], "evidence": evi})
        return out

    notes = syn.get("scorecardNotes") or {}
    for r in score_rows:
        r["note"] = notes.get(r["key"], "")
    main = funnels[0] if funnels else None
    usage = llm.usage()
    title = a.get("segmentName") or a["name"]
    rt = report_types.TYPES.get(ev.get("reportType") or "")
    return {
        "schemaVersion": 3 if rt else 2,
        "health": health,
        "reportType": {"key": ev["reportType"], "title": rt["title"], "question": rt["question"], "lead": rt["lead"],
                       "inputs": ev.get("typeInputs") or {}, "source": a.get("typeSource") or ""} if rt else None,
        "lead": {k: v for k, v in lead.items() if k != "lines"} if lead else None,
        "modules": ev.get("modules") or {},
        "compare": ev.get("compare"),
        "meta": {
            "title": title, "auditName": a["name"],
            "subtitle": (rt["title"] if rt else "UX audit") + " · " + time.strftime("%B %Y", time.gmtime(ev["period"]["end"])),
            "segmentName": a.get("segmentName", ""), "periodLabel": f"Last {round(ev['period']['effectiveDays'])} days",
            "sampleSize": c["read"], "matchedSessions": c["matched"], "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "auditId": a["id"], "projectId": a["projectId"], "source": a["source"], "createdBy": a.get("createdBy", ""),
            "filterDescription": ev["filterDescription"], "period": ev["period"], "appUrl": ev["appUrl"],
            "reviewed": c["reviewed"], "analysed": c["analysedInScope"], "trafficPct": c["trafficPct"],
            "projectSessions": c["projectSessions"], "effectiveSample": c["effectiveSample"],
        },
        "summary": {"headline": syn["headline"], "body": syn["summary"], "findings": with_evidence(syn["findings"])},
        "scorecard": score_rows,
        "journey": {
            "steps": [{"label": s["label"], "sessions": s["sessions"], "dropSessions": s["dropSessions"], "dropPct": s["dropPct"]}
                      for s in main["steps"]] if main else [],
            "note": syn.get("journeyNote", ""), "callout": syn.get("journeyCallout", ""),
        },
        "artifacts": {"pdf": False, "slides": False, "html": False},
        # ---- everything below is new in schema version 2
        "wins": with_evidence(syn.get("wins", [])),
        "recommendations": syn["recommendations"],
        "questions": syn.get("questions", []),
        "outcomes": outcome_shares,
        "signals": ev["signals"],
        "weekly": ev["weekly"],
        "weeklySeries": ev.get("weeklySeries"),
        "population": ev["population"],
        "project": ev["project"],
        "themes": problems, "strengths": strengths, "jobs": jobs,
        "funnels": funnels,
        "topSteps": st["topSteps"][:12] if st else [],
        "loops": st["loops"] if st else [],
        "issueFamilies": families,
        "issues": ev["issues"],
        "facts": facts,
        "method": {
            "coverage": c, "limits": limits(ev, score_rows, st, reviews), "source": ev.get("source") or {"mode": "journeys"},
            "ai": {**usage, "reviewModel": llm.model_id(model), "mappingModel": llm.model_id(fast_model)},
            "numberCheck": {"allowedNumbers": n_allowed, "unverified": unverified + [dict(u, field="lead " + u["field"])
                                                                                      for u in (lead or {}).get("unverified", [])]},
            "healthFormula": "Average of the rated scorecard dimensions. Each dimension is the weighted mean of 1 to 5 ratings "
                             "across reviewed sessions, rescaled to 0 to 100.",
        },
    }
