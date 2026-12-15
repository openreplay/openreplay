"""Report types: one pipeline, twelve questions.

A type decides three things and nothing else:
  - which SQL modules run (scripts/modules.py), all exact over every matched session;
  - which section leads the report (the `lead` module, read by one AI call);
  - one focus sentence appended to the audit scope that every AI prompt sees.
An audit without a type runs exactly as before (no modules, same prompts, same cache keys).

Inputs some types need come from the audit definition file:
  steps     flow       [{"label": "Install", "match": {"pages": ["/:id/onboarding/installing"]}}, ...]
  features  adoption   [{"name": "Dashboards", "pages": ["/:id/dashboard*"], "events": [], "clicks": []}, ...]
  goal      paths      {"name": "Opened a replay", "events": ["session_opened"], "pages": ["/:id/session/:id"]}
  pages     page, uiux ["/:id/session/:id"]   (pages the interaction and speed modules focus on)
  compare   release    {"splitAt": "2026-10-29"}   (after = split..end, before = the same length before it)
  breakdown adoption, account, segment   {"field": "metadata_1", "label": "Plan"}
  sections  analytics  ["web.numbers", "errors.vitals"]   (a subset of the type's sections; empty = all)
A page pattern uses :id for one path segment and a trailing * for "starts with".
"""

TYPES = {
    "health": {
        "title": "Monthly health check", "question": "What are the biggest problems right now?",
        "lead": "snapshot", "modules": ["traffic", "speed", "reliability", "interaction"],
        "focus": "Monthly health check of the whole product. Rank problems by how many users they reach and how badly, "
                 "across usability, errors and speed, and say what changed during the period.",
    },
    "flow": {
        "title": "Flow", "question": "Where do people drop out of this flow, and why?",
        "lead": "flow", "modules": ["flow", "traffic", "interaction", "reliability"], "needs": ["steps"],
        "focus": "Flow audit of these steps: {steps}. Concentrate on where and why people stop between the steps; "
                 "treat other activity as context.",
    },
    "page": {
        "title": "Page or feature", "question": "Is this page or feature easy to use?",
        "lead": "interaction", "modules": ["interaction", "speed", "reliability"],
        "focus": "Page or feature audit. Concentrate on what people try to do on these pages, which controls confuse "
                 "or fail them, and what they do next.",
    },
    "uiux": {
        "title": "UI/UX review", "question": "Which screens and controls cause trouble?",
        "lead": "interaction", "modules": ["interaction", "speed"],
        "focus": "UI/UX review. Judge screens and controls against usability principles: visible feedback, error "
                 "recovery, clear labels and affordances, consistency and efficiency. Name the screen and the control "
                 "in every problem.",
    },
    "reliability": {
        "title": "Errors and reliability", "question": "Which failures hurt users most, and what did they do next?",
        "lead": "reliability", "modules": ["reliability", "traffic"],
        "focus": "Errors and reliability. Concentrate on failures the user noticed (failed requests, JavaScript errors, "
                 "crashes): what they were doing, what they saw and what they did next. Background failures with no "
                 "visible effect matter less.",
    },
    "speed": {
        "title": "Speed and performance", "question": "Which slow pages cost us users?",
        "lead": "speed", "modules": ["speed", "traffic"],
        "focus": "Speed and performance. Concentrate on waiting: slow page loads, slow responses after an action, heavy "
                 "pages, and what users did while or after waiting.",
    },
    "acquisition": {
        "title": "Acquisition and campaign", "question": "Which sources bring engaged visitors, and where do the others leave?",
        "lead": "traffic", "modules": ["traffic", "speed"],
        "focus": "Acquisition. Concentrate on how visitors arrive and what they do in their first minutes: where they "
                 "land, whether they find a next step, and where they leave.",
    },
    "adoption": {
        "title": "Feature adoption", "question": "Who uses each feature, and who never finds it?",
        "lead": "adoption", "modules": ["adoption", "traffic"],
        "focus": "Feature adoption. Concentrate on whether users find and use the product's features, what they do "
                 "instead, and where trying a feature goes wrong.",
    },
    "paths": {
        "title": "Paths to success", "question": "What do people who succeed do differently from those who leave?",
        "lead": "paths", "modules": ["paths", "traffic", "interaction"], "needs": ["goal"],
        "focus": "Paths to success; the goal is \"{goal}\". Concentrate on what sessions that reach the goal do "
                 "differently from those that do not, and where the others stop.",
    },
    "segment": {
        "title": "Segment", "question": "How is it going for this group compared with everyone else?",
        "lead": "compare", "modules": ["traffic", "speed", "reliability", "adoption"], "compare": "rest",
        "focus": "Segment audit. Concentrate on what is different for this group of users compared with the rest of "
                 "the product.",
    },
    "account": {
        "title": "Customer account", "question": "How is this customer's team doing?",
        "lead": "account", "modules": ["traffic", "adoption", "reliability"],
        "focus": "Customer account review of one customer's team. Concentrate on what the team uses, what blocks them "
                 "and where they may need help.",
    },
    "release": {
        "title": "Release before and after", "question": "Did things get better or worse after the change?",
        "lead": "compare", "modules": ["traffic", "speed", "reliability", "interaction"], "compare": "period",
        "needs": ["compare"],
        "focus": "Release comparison of the period after {split} against the same length of time before it. The "
                 "sessions you see are from after. Concentrate on what changed: new problems, problems that went "
                 "away, and changes in how people use the product.",
    },
}

# Section-based types (engine/sections): the report is a list of sections, `sections` is the preset
# and type_inputs.sections may choose a subset. They have no lead, no modules and no focus line,
# and while all their sections are data sections they run without any AI call.
TYPES["analytics"] = {
    "title": "Analytics report", "question": "How are traffic, product use, errors and frustration doing, and what changed?",
    "lead": None, "modules": [], "focus": "",
    "sections": ["web.numbers", "web.tops", "product.tops", "product.features", "errors.numbers", "errors.tops",
                 "errors.vitals", "adoption.features", "adoption.retention", "ux.numbers", "ux.frustrations",
                 "journeys.issues"],
}

ORDER = ["health", "flow", "page", "uiux", "reliability", "speed", "acquisition", "adoption", "paths", "segment",
         "account", "release", "analytics"]


def is_section_type(key):
    return bool(TYPES.get(key or "", {}).get("sections"))


def get(key):
    if key not in TYPES:
        raise SystemExit(f"unknown report type {key!r}; choose one of: {', '.join(ORDER)}")
    return TYPES[key]


def check_inputs(key, inputs):
    missing = [n for n in TYPES[key].get("needs", []) if not inputs.get(n)]
    if missing:
        raise SystemExit(f"a {TYPES[key]['title']} report needs {', '.join(missing)} in the audit definition file "
                         "(see scripts/report_types.py for the shape)")
    if inputs.get("sections"):  # same rule as ValidateTypeInputs in report_types.go
        if not is_section_type(key):
            raise SystemExit("inputs.sections is only supported for the Analytics report for now")
        from .sections import registry
        registry.check(list(inputs["sections"]))


# ---------------------------------------------------------------- type from the audit record
# The product stores the type on the audit (public.audits.report_type, type_inputs), chosen at
# create time or inferred from the scope by the API (ee/backend/pkg/audits/report_types.go).
# These functions are that inference's twin, for audits made before the column existed and for
# definitions without a type. Same rules, same order; the shared cases are in test_audit.py.

def _snake(name):
    import re
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name or "").lower()


def _kind(f):
    if f.get("isEvent"):
        n = (f.get("name") or "").upper()
        return "page" if n == "LOCATION" else "issue" if n in ("ISSUE", "ERROR", "REQUEST") else "other"
    n = _snake(f.get("name"))
    if n in ("url_path", "location", "path"):
        return "page"
    if n in ("user_id", "user_anonymous_id"):
        return "user"
    if n in ("referrer", "utm_source", "utm_medium", "utm_campaign"):
        return "source"
    if n in ("issue", "issue_type"):
        return "issue"
    return "other"


MAX_INPUT_TEXT = 200   # maxInputText in report_types.go


def _page_patterns(f):
    values, op = f.get("value") or [], f.get("operator")
    if f.get("isEvent") and not values:
        for n in f.get("filters") or []:
            if _snake(n.get("name")) in ("url_path", "path", "location"):
                values, op = n.get("value") or [], n.get("operator")
    out = []
    for v in values:
        v = str(v).strip()
        if not v or len(v) + 2 > MAX_INPUT_TEXT:  # same bound as the API's check on a chosen pattern
            continue
        if op == "contains":
            out.append(f"*{v}*")
        elif op == "startsWith":  # a path starts with "/"; any other prefix becomes "contains"
            out.append(f"{v}*" if v.startswith("/") else f"*{v}*")
        elif op == "endsWith":
            out.append(f"*{v}")
        elif op in ("is", "on", "="):
            out.append(v if v.startswith("/") else f"*{v}*")
    return out


def infer(segment_id, filter_group):
    """The type a scope implies: a saved segment -> segment; no filter -> health; only page filters ->
    page (with those pages); a user id filter -> account; only referrer/UTM -> acquisition; only issue
    filters -> reliability; anything else -> segment."""
    if segment_id:
        return "segment", {}
    filters = (filter_group or {}).get("filters") or []
    if not filters:
        return "health", {}
    kinds = [_kind(f) for f in filters]
    if all(k == "page" for k in kinds):
        pages = [p for f in filters for p in _page_patterns(f)]
        return "page", ({"pages": pages} if 0 < len(pages) <= 20 else {})
    if "user" in kinds:
        return "account", {}
    if all(k == "source" for k in kinds):
        return "acquisition", {}
    if all(k == "issue" for k in kinds):
        return "reliability", {}
    return "segment", {}


def resolve(chosen, inputs, segment_id, filter_group):
    """The record's type, or the inferred one; a page or uiux report without pages gets the scope's."""
    inputs = dict(inputs or {})
    inferred, implied = infer(segment_id, filter_group)
    key = chosen or inferred
    if not inputs.get("pages") and key in ("page", "uiux") and implied.get("pages"):
        inputs["pages"] = implied["pages"]
    return key, inputs


def focus(key, inputs):
    t = TYPES[key]
    if not t["focus"]:
        return ""
    steps = " -> ".join(s.get("label", "?") for s in inputs.get("steps") or [])
    goal = (inputs.get("goal") or {}).get("name", "")
    split = (inputs.get("compare") or {}).get("splitAt", "")
    return f"Report type: {t['title']}. " + t["focus"].format(steps=steps, goal=goal, split=split)
