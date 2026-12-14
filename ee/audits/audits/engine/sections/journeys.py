"""The `journeys` AI stage and the Issues and journeys group's AI sections.

Melonade's vision model writes a one-line summary of every session it watches
(finetuning.user_journey_data.journey_summary), and the session sample (engine/collect.py, journeys
mode) carries those sessions with a weight each. The stage:

1. define: the model names 2 to 8 journeys, the things people come to do, from the summaries;
2. map: a fast model files every session under one journey, or "other";
3. count: a journey's share of visits is the weighted share of the sessions filed under it. The
   weights undo the batch sampler's over-picking of rare session clusters (the correction
   finetuning.issue_impact uses), so the share stands for every session in scope. People, outcomes
   (Melonade's journey labels: workflow_completed; drop_off or page_bounce) and the split by the
   largest shared segments and metadata values come from the journeyPeople collector;
4. write: the model writes the overview and a short paragraph per journey from those numbers, and
   every number it writes must be one of them (sent back, then flagged).

Metadata values and session ids never reach the model; shared segment names do.

Common actions are the `steps` stage's canonical steps of kind "action" (engine/analyze.py
stage_steps; navigation steps are left out of the list), counted here against every session read so
the share stands for all sessions, not only those with steps.
"""
import math
import random
import re
import zlib
from collections import Counter, defaultdict

from .. import analyze
from ..analyze import numbers_in
from ..collect import MIN_JOURNEYS
from ..llm import LLMError

MAX_JOURNEYS = 8
TOP_JOURNEYS = 5
TOP_ACTIONS = 10
BACK_AND_FORTH_RUN = 4    # steps in a row alternating between two (A, B, A, B) that make a back-and-forth
MIN_BACK_AND_FORTH = 3    # sessions read a back-and-forth needs to be a fact
DEFINE_READ = 300        # summaries listed for the define call
MAP_CHUNK = 60           # sessions per map call
SUMMARY_CLIP = 200
JOURNEY_CLIP = 160       # characters of the vision model's journey text sent with each summary when mapping
MIN_GROUP = 30           # sessions read a segment or metadata value needs to get a column
FEW_GROUP = 50           # ... below this many its column is flagged "few" and the model is not told about it
NOTABLE_POINTS = 10      # a segment's share of a journey worth mentioning differs from the overall one by this much
MIN_GROUP_PEOPLE = 3     # ... and people, so a column never stands for one person
META_COLUMNS = 3         # metadata value columns at most
META_MAX_VALUES = 12     # a metadata key with more values than this in the sessions read is an identifier, not a group
META_MIN_SET = 0.3       # ... and one set on fewer of them than this says little
COMPLETED = {"workflow_completed"}
DROPPED = {"drop_off", "page_bounce"}
OUTCOMES = ("completed", "partly", "dropped")
RANK = {"completed": 2, "partly": 1, "dropped": 0}
MIN_LABELLED = 0.1       # outcomes are shown when at least this share of sessions carries one of their labels
ID = re.compile(r"^[a-z][a-z0-9_]{1,40}$")
IDS_IN_PROSE = re.compile(r"\bj\d+\b")


def _clip(text, n):
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1] + "…"


def _n_eff(weights):
    sw = sum(weights)
    return sw * sw / sum(x * x for x in weights) if weights else 0


def _margin(p, neff):
    """95% margin, in points, of a weighted share p (0..1) over an effective sample of neff."""
    return round(100 * 1.96 * math.sqrt(max(p * (1 - p), 1e-9) / neff)) if neff else None


def _read(ev):
    """The sessions the stage reads: those Melonade described, in journeys mode only (in events
    mode the sample is tracker sessions and only a few carry a summary)."""
    sessions = [s for s in ev["sessions"] if (s.get("summary") or "").strip()]
    if analyze.mode(ev) != "journeys" or len(sessions) < MIN_JOURNEYS:
        n = ev["coverage"].get("analysedInScope", len(sessions))
        if n < MIN_JOURNEYS:
            return [], (f"Only {n:,} of the {ev['coverage']['matched']:,} sessions in this report were analysed in this period, "
                        f"fewer than the {MIN_JOURNEYS} needed to name the journeys people take.")
        return [], "Too few of the sessions in this report were analysed in this period to name the journeys people take."
    return sessions, ""


# ------------------------------------------------------------------ define and map

def define(ev, llm, model, sessions):
    counts = Counter(_clip(s["summary"], SUMMARY_CLIP) for s in sessions)
    names = sorted(counts, key=lambda k: (-counts[k], k))
    if len(names) > DEFINE_READ:  # repeated summaries first, then a fixed random draw of the rest
        head = [n for n in names if counts[n] > 1][:DEFINE_READ // 2]
        rest = names[len(head):]
        random.Random(zlib.crc32(str(ev["audit"].get("id", "")).encode())).shuffle(rest)
        names = head + rest[:DEFINE_READ - len(head)]
    listing = "\n".join(f"- {n}" + (f" ({counts[n]} sessions)" if counts[n] > 1 else "") for n in names)

    def check(d):
        js = d["journeys"]
        if not isinstance(js, list) or not 2 <= len(js) <= MAX_JOURNEYS:
            raise ValueError(f"return 2 to {MAX_JOURNEYS} journeys")
        ids = [j.get("id") for j in js]
        if len(set(ids)) != len(ids):
            raise ValueError("journey ids must be unique")
        for j in js:
            if not ID.match(str(j.get("id") or "")) or j["id"] == "other":
                raise ValueError(f"bad journey id {j.get('id')!r}: short snake_case, and not 'other'")
            if not (j.get("name") or "").strip() or len(j["name"]) > 90:
                raise ValueError(f"journey {j['id']} needs a name of at most 90 characters")

    return llm.call("journeys_define", llm.prompt("journeys_define", scope=analyze.scope_text(ev), summaries=listing,
                                                  max_journeys=str(MAX_JOURNEYS)), model, check)["journeys"]


def assign(llm, fast_model, defined, sessions):
    """session id -> journey id or "other"."""
    ids = {j["id"] for j in defined}
    catalogue = "\n".join(f"- {j['id']}: {j['name'].strip()}" + (f" ({j['means'].strip()})" if j.get("means") else "")
                          for j in defined)
    order = sorted(sessions, key=lambda s: s["id"])
    chunks = [order[i:i + MAP_CHUNK] for i in range(0, len(order), MAP_CHUNK)]

    def check(n):
        def fn(d):
            if not isinstance(d, dict):
                raise ValueError("return one object keyed by the session's number")
            missing = [i for i in range(1, n + 1) if str(i) not in d]
            if len(missing) > max(2, n // 20):
                raise ValueError(f"{len(missing)} numbers have no journey id, for example {missing[:5]}")
            bad = [v for v in d.values() if v != "other" and v not in ids]
            if bad:
                raise ValueError(f"unknown journey ids: {bad[:5]}")
        return fn

    prompts = [llm.prompt("journeys_map", journeys=catalogue, count=str(len(c)),
                          sessions="\n".join(f"{i + 1}. {_clip(s['summary'], SUMMARY_CLIP)} | {_clip(s.get('journey'), JOURNEY_CLIP)}"
                                             for i, s in enumerate(c))) for c in chunks]
    analyze.log(f"journeys: {len(defined)} journeys, {len(sessions)} sessions to file ({len(chunks)} calls)")
    mapped = llm.map("journeys_map", prompts, fast_model, [check(len(c)) for c in chunks])
    return {s["id"]: (m.get(str(i + 1)) if m.get(str(i + 1)) in ids else "other")
            for c, m in zip(chunks, mapped) for i, s in enumerate(c)}


# ------------------------------------------------------------------ counting

def _outcome(s):
    labels = set(s.get("labels") or [])
    return "completed" if labels & COMPLETED else "dropped" if labels & DROPPED else "partly"


def _columns(sessions, people, who):
    """All, then the largest shared segments and the commonest metadata values with enough sessions
    and people among the sessions read. Each column: its key, kind, name and members."""
    ppl = (people or {}).get("sessions") or {}
    cols = [{"key": "all", "kind": "all", "name": "All", "members": sessions}]

    def enough(ss):
        return len(ss) >= MIN_GROUP and len({who(s) or s["id"] for s in ss}) >= MIN_GROUP_PEOPLE

    for g in (people or {}).get("segments") or []:
        ss = [s for s in sessions if g["key"] in (ppl.get(s["id"]) or {}).get("segments", [])]
        # a segment the audit chose is a column whenever any of its sessions was read (marked few)
        if ss if g.get("chosen") else enough(ss):
            cols.append({"key": g["key"], "kind": "segment", "name": g["name"], "members": ss})
    cands = []
    for key, label in ((people or {}).get("metaKeys") or {}).items():
        vals = defaultdict(list)
        for s in sessions:
            v = ((ppl.get(s["id"]) or {}).get("meta") or {}).get(key)
            if v:
                vals[v].append(s)
        if not vals or len(vals) > META_MAX_VALUES or sum(map(len, vals.values())) < META_MIN_SET * len(sessions):
            continue
        cands += [{"key": f"{key}={v}", "kind": "meta", "name": v, "metaKey": label, "members": ss}
                  for v, ss in vals.items() if enough(ss)]
    cands.sort(key=lambda c: (-len(c["members"]), c["key"]))
    return cols + cands[:META_COLUMNS]


def count(ev, defined, jof, sessions, people):
    ppl = (people or {}).get("sessions") or {}

    def who(s):
        return (ppl.get(s["id"]) or {}).get("person")

    matched = ev["coverage"]["matched"]
    weights = [s["w"] for s in sessions]
    total_w, neff = sum(weights), _n_eff(weights)
    persons = {who(s) for s in sessions} - {None}
    labelled = sum(1 for s in sessions if set(s.get("labels") or []) & (COMPLETED | DROPPED)) / len(sessions)
    groups = defaultdict(list)
    for s in sessions:
        groups[jof.get(s["id"], "other")].append(s)
    out = []
    for j in defined:
        ss = groups.get(j["id"])
        if not ss:
            continue
        p = sum(s["w"] for s in ss) / total_w
        best = {}
        for s in ss:  # a person's best outcome in this journey; a session without a person counts alone
            key, o = who(s) or f"session:{s['id']}", _outcome(s)
            if key not in best or RANK[o] > RANK[best[key]]:
                best[key] = o
        oc = Counter(best.values())
        jp = {who(s) for s in ss} - {None}
        out.append({"id": j["id"], "name": j["name"].strip(), "means": (j.get("means") or "").strip(),
                    "sessions": len(ss), "share": p, "visitsPct": round(100 * p), "margin": _margin(p, neff),
                    "estSessions": round(p * matched),
                    "users": len(jp) if persons else None, "usersPct": round(100 * len(jp) / len(persons)) if persons else None,
                    "outcomes": {o: round(100 * oc[o] / len(best)) for o in OUTCOMES} if labelled >= MIN_LABELLED else None,
                    "outcomeOf": len(best), "outcomeBy": "people" if persons else "sessions",
                    "examples": [_clip(s["summary"], 140) for s in sorted(ss, key=lambda s: (-s["w"], s["id"]))[:3]]})
    out.sort(key=lambda j: (-j["share"], j["name"]))
    cols = _columns(sessions, people, who)
    cells = {}
    for j in out:
        ids = {s["id"] for s in groups[j["id"]]}
        cells[j["id"]] = [round(100 * sum(s["w"] for s in c["members"] if s["id"] in ids) / sum(s["w"] for s in c["members"]))
                          for c in cols]
    other = groups.get("other") or []
    return {"journeys": out, "cells": cells,
            "columns": [dict({k: v for k, v in c.items() if k != "members"}, sessions=len(c["members"]),
                             few=len(c["members"]) < FEW_GROUP) for c in cols],
            "other": {"sessions": len(other), "visitsPct": round(100 * sum(s["w"] for s in other) / total_w)},
            "people": len(persons) or None, "read": len(sessions), "matched": matched,
            "outcomes": labelled >= MIN_LABELLED}


# ------------------------------------------------------------------ writing

def _share(v):
    return "under 1%" if v == 0 else f"{v}%"


def notable_segments(j, columns, cells):
    """The shared segments where this journey takes a clearly different share of the visits than
    overall, as sentences with the direction and both numbers: the comparison is made here, not
    by the model. Segments with few sessions read are left out."""
    out = []
    for c, v in zip(columns, cells):
        if c["kind"] != "segment" or c["sessions"] < FEW_GROUP:
            continue
        d = v - j["visitsPct"]
        if abs(d) >= NOTABLE_POINTS:
            out.append(f"{'more' if d > 0 else 'less'} common in the \"{c['name']}\" segment: {_share(v)} of its visits "
                       f"against {_share(j['visitsPct'])} overall")
    return out


def journey_line(jid, j, columns, cells):
    parts = [f"{jid} | {j['name']} | {_share(j['visitsPct'])} of visits (margin {j['margin']} points), about "
             f"{j['estSessions']:,} sessions"]
    if j["usersPct"] is not None:
        parts.append(f"{_share(j['usersPct'])} of users ({j['users']:,} people)")
    if j["outcomes"]:
        o = j["outcomes"]
        parts.append(f"{o['completed']}% completed, {o['partly']}% partly, {o['dropped']}% dropped off (of the "
                     f"{j['outcomeOf']:,} {j['outcomeBy']} who took it)")
    segs = notable_segments(j, columns, cells)
    parts.append("; ".join(segs) if segs else "no segment differs clearly")
    if j["means"]:
        parts.append(f"means: {j['means']}")
    parts.append("examples: " + "; ".join(f"\"{e}\"" for e in j["examples"]))
    return " | ".join(parts)


def write(ev, llm, model, counted):
    top = counted["journeys"][:TOP_JOURNEYS]
    jids = [f"j{i + 1}" for i in range(len(top))]
    lines = [journey_line(jid, j, counted["columns"], counted["cells"][j["id"]]) for jid, j in zip(jids, top)]
    rest = counted["journeys"][TOP_JOURNEYS:]
    if rest:
        lines.append(f"Smaller journeys: {', '.join(j['name'] + ' ' + _share(j['visitsPct']) for j in rest)} of visits.")
    if counted["other"]["sessions"]:
        lines.append(f"Unclassified: {_share(counted['other']['visitsPct'])} of visits matched no named journey.")
    read = (f"Read: {counted['read']:,} analysed sessions, of the {counted['matched']:,} in this report"
            + (f", from {counted['people']:,} people" if counted["people"] else "") + ".")
    facts = "\n".join(lines + [read])
    allowed = numbers_in(facts) | numbers_in(analyze.scope_text(ev))

    def prose(d):
        yield "overview", d.get("overview") or ""
        for jid in jids:
            yield jid, (d.get("journeys") or {}).get(jid) or ""

    def unverified(d):
        return [{"field": f, "number": f"{n:g}"} for f, t in prose(d) for n in sorted(numbers_in(t))
                if not (n <= 10 and n == int(n)) and n not in allowed]

    def shape(d):
        if not (d.get("overview") or "").strip():
            raise ValueError("write the overview")
        missing = [jid for jid in jids if not ((d.get("journeys") or {}).get(jid) or "").strip()]
        if missing:
            raise ValueError(f"write a paragraph for every journey; missing: {', '.join(missing)}")

    def strict(d):
        shape(d)
        leaked = [f for f, t in prose(d) if IDS_IN_PROSE.search(t)]
        if leaked:
            raise ValueError("ids like j1 appear in the text of: " + ", ".join(leaked) + ". Name the journey instead.")
        bad = unverified(d)
        if bad:
            raise ValueError("these numbers are not in the journeys above: " + ", ".join(f"{b['number']} ({b['field']})" for b in bad[:12])
                             + ". Use a figure exactly as written there, or say it in words.")

    prompt = llm.prompt("journeys_write", scope=analyze.scope_text(ev), journeys=facts)
    try:
        d = llm.call("journeys_write", prompt, model, strict, retries=2)
    except LLMError:
        analyze.log("journeys: number check still failing after retries; keeping the answer and flagging it")
        d = llm.call("journeys_write_unchecked", prompt, model, shape, retries=1)
    for jid, j in zip(jids, top):
        j["text"] = " ".join(d["journeys"][jid].split())
    return " ".join(d["overview"].split()), unverified(d)


def stage(ev, llm, model, fast_model, people=None):
    sessions, note = _read(ev)
    if not sessions:
        return {"journeys": [], "cells": {}, "columns": [], "other": {"sessions": 0, "visitsPct": 0}, "people": None,
                "read": 0, "matched": ev["coverage"]["matched"], "outcomes": False, "overview": "", "unverified": [], "note": note}
    defined = define(ev, llm, model, sessions)
    jof = assign(llm, fast_model, defined, sessions)
    counted = count(ev, defined, jof, sessions, people)
    if not counted["journeys"]:
        return dict(counted, overview="", unverified=[],
                    note="No session read could be filed under a named journey.")
    overview, unverified = write(ev, llm, model, counted)
    # filed: which journey each session read went under ("other": none), for the journey tags of issues
    return dict(counted, overview=overview, unverified=unverified, note="", filed=jof)


# ------------------------------------------------------------------ sections

def _slim(j):
    return {k: j[k] for k in ("name", "means", "text", "sessions", "visitsPct", "margin", "estSessions", "users", "usersPct",
                              "outcomes", "outcomeOf", "outcomeBy") if k in j}


def overview_section(out, ev, sample):
    r = out["journeys"]
    top = r["journeys"][0] if r["journeys"] else None
    return {"text": r["overview"], "top": _slim(top) if top else None, "count": len(r["journeys"]), "people": r["people"],
            "read": r["read"], "matched": r["matched"], "unverified": r["unverified"], "note": r["note"], "sample": sample}


def lc(s):
    """A name read inside a sentence: "Browse the list" -> "browse the list"; an acronym stays."""
    s = (s or "").strip()
    return s if len(s) > 1 and s[1].isupper() else s[:1].lower() + s[1:]


def popular_facts(top, count, rest):
    facts = []
    if top:
        facts.append({"value": _share(top[0]["visitsPct"]), "label": f"of visits {lc(top[0]['name'])}"})
    if len(top) >= 2:
        facts.append({"value": _share(top[1]["visitsPct"]), "label": lc(top[1]["name"])})
    if top:
        facts.append({"value": f"{count}", "label": "journeys named by AI"})
        facts.append({"value": _share(rest), "label": "of visits in smaller journeys or none"})
    return facts


def group_facts(top, columns):
    """The four clearest differences between a group and all sessions: a group's share of its own
    visits for one journey, with groups flagged few left out."""
    diffs = []
    for j in top:
        for i, c in enumerate(columns):
            if c["kind"] == "all" or c.get("few"):
                continue
            diffs.append((abs(j["cells"][i] - j["cells"][0]), j["cells"][i], c["name"], j["name"]))
    diffs.sort(key=lambda x: (-x[0], x[2], x[3]))
    return [{"value": _share(v), "label": f"of {name} visits: {lc(jname)}"} for d, v, name, jname in diffs[:4] if d > 0]


def popular_section(out, ev, sample):
    r = out["journeys"]
    top = [dict(_slim(j), cells=r["cells"][j["id"]]) for j in r["journeys"][:TOP_JOURNEYS]]
    rest = max(0, 100 - sum(j["visitsPct"] for j in top)) if top else 0
    return {"journeys": top, "restPct": rest, "more": len(r["journeys"]) - len(top), "columns": r["columns"],
            "people": r["people"], "read": r["read"], "matched": r["matched"], "outcomes": r["outcomes"],
            "unverified": r["unverified"], "note": r["note"], "sample": sample,
            "facts": popular_facts(top, len(r["journeys"]), rest),
            "groupFacts": group_facts(top, r["columns"]) if len(r["columns"]) > 1 else []}


def _back_and_forth(seq, run=BACK_AND_FORTH_RUN):
    """The pairs of steps a session alternates between `run` times in a row (A, B, A, B: it went
    from one to the other, came back and went again), each as (first, second) in the order it took
    them the first time."""
    found = {}
    for i in range(len(seq) - run + 1):
        a, b = seq[i], seq[i + 1]
        if a != b and all(seq[i + j] == (a if j % 2 == 0 else b) for j in range(run)):
            found.setdefault(tuple(sorted((a, b))), (a, b))
    return found.values()


def actions_section(out, ev, sample):
    """The 10 actions (canonical steps of kind "action") reached in the largest weighted share of
    the sessions read. Navigation (going to a page, a list or an item, going back) is left out of the
    list: it reaches nearly every session, follows from the actions (whoever opens an item goes back
    to the list) and the pages and feature sections already count it exactly. Shares are over every
    session read (one with no step counts as reaching none), weighted like the journeys, so they
    stand for all sessions in scope; the estimate of sessions applies them to them. Facts: the two
    commonest actions and the commonest back-and-forth between two steps (navigation included: going
    back and forth between an item and its list is how "back" says something)."""
    st = out.get("steps")
    if not st:
        return {"actions": [], "read": 0, "matched": ev["coverage"]["matched"], "sample": sample,
                "note": "Too few distinct steps in the sessions read to name the common actions."}
    w = {s["id"]: s["w"] for s in ev["sessions"]}
    total = sum(w.values()) or 1
    neff = _n_eff(list(w.values()))
    defined = st.get("defined") or []
    means = {d["id"]: (d.get("means") or "").strip() for d in defined}
    nav = {d["id"] for d in defined if d.get("kind") == "navigation"}
    reach, n = defaultdict(float), Counter()
    bounce, bounce_n, order = defaultdict(float), Counter(), defaultdict(Counter)
    for sid, seq in st["seqs"].items():
        ids_in = [x for _, x in seq]
        for step in set(ids_in):
            reach[step] += w.get(sid, 0.0)
            n[step] += 1
        for a, b in _back_and_forth(ids_in):
            key = tuple(sorted((a, b)))
            bounce[key] += w.get(sid, 0.0)
            bounce_n[key] += 1
            order[key][(a, b)] += 1
    matched = ev["coverage"]["matched"]

    def row(k):
        return {"label": st["label"][k], "means": means.get(k, ""), "sessions": n[k],
                "pct": round(100 * reach[k] / total), "margin": _margin(reach[k] / total, neff),
                "estSessions": round(reach[k] / total * matched)}

    by_reach = sorted(reach, key=lambda k: (-reach[k], st["label"][k]))
    actions = [row(k) for k in by_reach if k not in nav][:TOP_ACTIONS]
    navigation = [{"label": st["label"][k], "pct": round(100 * reach[k] / total)} for k in by_reach if k in nav]
    back = None
    pairs = [k for k in bounce if bounce_n[k] >= MIN_BACK_AND_FORTH]
    if pairs:
        k = max(pairs, key=lambda p: (bounce[p], p))
        a, b = order[k].most_common(1)[0][0]
        back = {"from": st["label"][a], "to": st["label"][b], "sessions": bounce_n[k],
                "pct": round(100 * bounce[k] / total), "margin": _margin(bounce[k] / total, neff)}
    facts = [{"value": _share(a["pct"]), "label": f"of sessions {lc(a['label'])}" if i == 0 else lc(a["label"])}
             for i, a in enumerate(actions[:2])]
    if back and back["pct"]:
        facts.append({"value": _share(back["pct"]), "label": f"of sessions go back and forth: {lc(back['from'])} ⇄ {lc(back['to'])}"})
    if facts:
        facts.append({"value": f"{len(w):,}", "label": f"sessions read, of {matched:,}"})
    note = "" if actions else "Every step noted in the sessions read was navigation; no action to list."
    return {"actions": actions, "navigation": navigation, "backAndForth": back, "read": len(w), "withSteps": st["sessionsWithSteps"], "matched": matched,
            "mode": analyze.mode(ev), "note": note, "sample": sample, "facts": facts}


def summary_lines(r):
    """The journeys for the summary prompt (name | size | outcomes | share of each group's visits).
    Only shared segments, and not those flagged few: metadata values never reach the model."""
    out = []
    cols = r.get("columns") or []
    for j in r["journeys"][:TOP_JOURNEYS]:
        users = f", {_share(j['usersPct'])} of users" if j["usersPct"] is not None else ""
        o = j["outcomes"]
        oc = f"{o['completed']}% completed, {o['partly']}% partly, {o['dropped']}% dropped off" if o else "outcomes not labelled"
        cells = (r.get("cells") or {}).get(j["id"]) or []
        groups = "; ".join(f"{c['name']} {_share(v)}" for c, v in zip(cols, cells) if c["kind"] == "segment" and not c.get("few"))
        out.append(f"{j['name']} | est. {_share(j['visitsPct'])} of visits{users} | {oc}"
                   + (f" | share of each group's visits: all sessions {_share(cells[0])}; {groups}" if groups and cells else ""))
    return out