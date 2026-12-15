"""The report sections and the planner that decides what to collect for them.

A section declares its group, its kind (data: counted exactly; ai: written by a model), the
collectors it reads, the AI stages it needs, whether it compares with an earlier period, and the
rendering block that draws it (engine/assets/sections.html). The planner turns the chosen sections
into work:
  - collector runs: each collector runs once per window and its result is shared by every section
    that reads it; the earlier window is read only for collectors that a comparing section needs,
    and only when the data floor covers it;
  - AI stages: each stage runs once, after the stages it needs, and its result is shared (session
    review feeds the themes and, through them, the summary); the session sample is collected only
    when a chosen stage reads it. A report with no AI section has no stage, no sample and no model.

The keys are mirrored by the API (ee/backend/pkg/audits/report_types.go, ReportSections); the
shared cases are in tests/audits/test_sections.py and report_types_test.go.
"""

GROUPS = [  # key, title, subtitle; display order
    ("web", "Web analytics", "Traffic and who it comes from"),
    ("usage", "Product usage", "What people use"),
    ("errors", "Errors and performance", "Failures and speed"),
    ("retention", "Features and retention", "Which features people use and who comes back"),
    ("ux", "UX and frustrations", "Signs of struggle"),
    ("journeys", "Issues and journeys", "What people come to do and what gets in their way"),
]

SECTIONS = {
    "web.numbers": {"group": "web", "title": "Numbers", "kind": "data", "block": "numbers", "compare": True,
                    "collectors": ["summary", "pageViews"]},
    "web.tops": {"group": "web", "title": "Tops", "kind": "data", "block": "tops", "compare": False,
                 "collectors": ["dims", "pages"]},
    "product.tops": {"group": "usage", "title": "Tops", "kind": "data", "block": "tops", "compare": False,
                     "collectors": ["dims", "clicks", "events"]},
    "product.features": {"group": "usage", "title": "Features", "kind": "data", "block": "features", "compare": False,
                         "collectors": ["features"]},
    "errors.numbers": {"group": "errors", "title": "Numbers", "kind": "data", "block": "numbers", "compare": True,
                       "collectors": ["failures", "summary"]},
    "errors.tops": {"group": "errors", "title": "Tops", "kind": "data", "block": "tops", "compare": False,
                    "collectors": ["failureTops", "slowRequests", "pages", "errorMeta", "failures"]},
    "errors.vitals": {"group": "errors", "title": "Web Vitals", "kind": "data", "block": "vitals", "compare": True,
                      "collectors": ["vitals"]},
    "adoption.features": {"group": "retention", "title": "Feature audit", "kind": "data", "block": "featureAudit",
                          "compare": False, "collectors": ["featureUsage"]},
    "adoption.retention": {"group": "retention", "title": "Retention", "kind": "data", "block": "retention", "compare": True,
                           "collectors": ["retention"]},
    "ux.numbers": {"group": "ux", "title": "Numbers", "kind": "data", "block": "numbers", "compare": True,
                   "collectors": ["summary"]},
    "ux.frustrations": {"group": "ux", "title": "Encountered frustrations", "kind": "data", "block": "frictions",
                        "compare": False, "collectors": ["frictions"]},
    # Quick wins are the summary stage's recommendations, sorted by effort: one call shared with the
    # summary, and no session sample (the stage reads only the report's numbers and the frictions).
    "ux.quickwins": {"group": "ux", "title": "Quick wins", "kind": "ai", "block": "quickwins", "compare": False,
                     "collectors": ["summary", "frictions"], "stages": ["summary"]},
    # Journeys are named by a model from the journeys Melonade's vision model wrote and sized by code
    # (one `journeys` stage shared by the overview and the list); common actions are the `steps`
    # stage's canonical steps; the impactful issues are Melonade's, counted like the frictions.
    "journeys.overview": {"group": "journeys", "title": "Overview", "kind": "ai", "block": "journeyOverview", "compare": False,
                          "collectors": ["journeyPeople"], "stages": ["journeys"]},
    "journeys.popular": {"group": "journeys", "title": "Popular journeys", "kind": "ai", "block": "popularJourneys",
                         "compare": False, "collectors": ["journeyPeople"], "stages": ["journeys"]},
    "journeys.actions": {"group": "journeys", "title": "Common actions", "kind": "ai", "block": "commonActions", "compare": False,
                         "collectors": [], "stages": ["steps"]},
    "journeys.issues": {"group": "journeys", "title": "Most impactful issues", "kind": "data", "block": "impactfulIssues",
                        "compare": False, "collectors": ["frictions"]},
}
ORDER = list(SECTIONS)

MELONADE_SECTIONS = ("ux.frustrations", "journeys.overview", "journeys.popular", "journeys.actions", "journeys.issues")

# AI stages: the stages each one needs first, the stages whose results it reads when they run
# anyway, and whether it reads the session sample. Listed in an order where every stage comes after
# what it needs or reads. The summary stage writes the recommendations Quick wins lists; it reads the
# report's numbers and, when that stage ran, the journeys.
STAGES = {
    "steps": {"needs": [], "uses": [], "sample": True},       # step names -> canonical steps (engine/analyze.py)
    "journeys": {"needs": [], "uses": [], "sample": True},    # Melonade's journey summaries -> named journeys, sized
    "summary": {"needs": [], "uses": ["journeys", "steps"], "sample": False},
}
STAGE_ORDER = list(STAGES)

# Sections that need a window of at least this many days; shorter windows (the last 24 hours) leave them out.
MIN_DAYS = {"adoption.retention": 2}

# Collectors whose earlier-window result a comparing section reads (tops are never compared).
COMPARABLE = {"summary", "pageViews", "failures", "vitals", "retention"}


def check(keys):
    """Section keys from an audit's inputs: known, no repeats, in display order."""
    unknown = [k for k in keys if k not in SECTIONS]
    if unknown:
        raise SystemExit(f"unknown report section {unknown[0]!r}; choose from: {', '.join(ORDER)}")
    if len(set(keys)) != len(keys):
        raise SystemExit("a report section is listed twice")
    return [k for k in ORDER if k in keys]


def is_data_only(keys):
    return all(SECTIONS[k]["kind"] == "data" for k in keys)


def stages_for(keys):
    """The AI stages these sections need, with what those need, in run order."""
    want = set()

    def add(stage):
        if stage not in want:
            want.add(stage)
            for n in STAGES[stage]["needs"]:
                add(n)
    for k in keys:
        for stage in SECTIONS[k].get("stages", []):
            add(stage)
    return [s for s in STAGE_ORDER if s in want]


def run_stages_for(keys):
    """The stages a report runs: those its sections need, and the summary whenever any stage runs,
    since it writes the executive summary and the insight slides. A section fails only with the
    stages it needs (stages_for), so a failed summary costs no other section."""
    want = set(stages_for(keys))
    if want:
        want.add("summary")
    return [s for s in STAGE_ORDER if s in want]


def needs_sample(keys):
    return any(STAGES[s]["sample"] for s in stages_for(keys))


def plan(keys, compare_ok):
    """[(collector, window)] to run for these sections; `coverage` (missing days) and `summary` (the
    report's totals) always run, and `sample` (the sessions the AI reads) only when a chosen AI stage
    reads it."""
    jobs = {("coverage", "cur"), ("summary", "cur")}
    if needs_sample(keys):
        jobs.add(("sample", "cur"))
    for k in keys:
        s = SECTIONS[k]
        for c in s["collectors"]:
            jobs.add((c, "cur"))
            if compare_ok and s["compare"] and c in COMPARABLE:
                jobs.add((c, "prev"))
    if compare_ok and any(SECTIONS[k]["compare"] for k in keys):
        jobs.add(("coverage", "prev"))
    return sorted(jobs)
