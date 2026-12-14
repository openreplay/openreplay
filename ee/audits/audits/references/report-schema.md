# report.json

`schemaVersion` is 2. The first block is the Go `audits.Report` (version 1) unchanged, so the
existing report page and `public.audits.report` can take it. Everything after is new.

## Version 1 fields (same meaning as `ee/backend/pkg/audits/report.go`)

| Field | Content |
|---|---|
| `health` | 0 to 100, or null when fewer than three dimensions could be rated |
| `meta` | `title`, `subtitle`, `segmentName`, `periodLabel`, `sampleSize` (sessions read), `matchedSessions`, `generatedAt`; plus `auditId`, `projectId`, `source`, `filterDescription`, `period`, `reviewed`, `analysed`, `trafficPct`, `effectiveSample`, `appUrl` |
| `summary` | `headline`, `body`, `findings[]` with `severity`, `title`, `detail`; plus `refs`, `refTitles`, `facts`, `evidence[]` |
| `scorecard[]` | `key`, `label`, `score`, `note`; plus `rated`, `distribution` (count of ratings 1 to 5), `lowPct` |
| `journey` | `steps[]` (`label`, `sessions`, `dropSessions`, `dropPct`) of the main funnel, `note`, `callout` |
| `artifacts` | `pdf`, `slides` (both false; nothing renders them yet) |

## Version 2 fields

| Field | Content | Produced by |
|---|---|---|
| `outcomes` | Estimated % of sessions where the goal was achieved, partly achieved, abandoned, unclear | AI rating, code aggregation |
| `jobs[]` | What users came to do: `label`, `sessions`, `estPct`, outcome counts | AI grouping, code counts |
| `themes[]`, `strengths[]` | `title`, `description`, `area`, `sessions`, `reviewed`, `estPct`, `margin`, `abandonedSessions`, `blockers`, `evidence[]` | AI grouping, code sizes |
| `signals[]` | Behaviour labels: `pct` (weighted), `margin`, `naivePct`, `n`, `firstHalfPct`, `secondHalfPct`, `projectPct` | SQL |
| `weekly[]` | Per week: sessions read and four signal rates | SQL |
| `funnels[]` | `name`, `why`, `steps[]` with `sessions`, `pctOfFirst`, `dropSessions`, `dropPct`, `medianSecToNext` | AI picks the steps, code counts |
| `topSteps[]`, `loops[]` | Most common canonical steps; pairs users go back and forth between | code |
| `issueFamilies[]` | `title`, `issueNames`, `userImpact`, `likelyCause`, `blocksTask`, `severity`, `sessions`, `pct`, `droppedSessions`, `isNewInPeriod`, `firstSeen`, `evidence[]` | AI grouping, code sizes and severity |
| `issues[]` | Per issue name, before grouping | SQL |
| `population`, `project` | Measured on every matched session, and on the whole project | SQL |
| `recommendations[]` | `title`, `why`, `expected`, `effort` (S, M, L), `findings`, `ticket` | AI |
| `wins[]`, `questions[]` | What works; what the evidence cannot answer | AI |
| `facts[]` | The statements the synthesis was allowed to quote | code |
| `method` | `coverage`, `limits[]`, `ai` (provider, models, calls, tokens), `numberCheck`, `healthFormula` | code |

## Rules the numbers follow

- **Health** is the average of the rated scorecard dimensions. A dimension is the weighted mean
  of 1 to 5 ratings over reviewed sessions, rescaled to 0 to 100. It needs 5 rated sessions.
- **Colour thresholds** (75+ healthy, 50 to 74 needs attention, below 50 at risk) live in the
  renderer, not in the JSON, as in the Go code.
- **Finding severity** is the model's call from the definitions in `report.go`: critical blocks
  the task, major is significant friction, minor is recoverable with effort.
- **Issue family severity** is a rule: blocking and seen in 3 or more sessions is critical;
  blocking in 2, or non-blocking in 5% or more of sessions, is major; otherwise minor.
- **Evidence** is `{sessionId, at, note}`. `at` is `mm:ss` in the session or null. The renderer
  links to `appUrl/projectId/session/sessionId?jumpto=<ms>`.
- **Number check.** Every number in the synthesis text must appear in the evidence it was
  given. The synthesis is retried with the offending numbers named; whatever survives is
  listed in `method.numberCheck.unverified` and shown on the report.

## Evidence source (added with tracker mode)

- `method.source`: `{mode: "journeys"|"events", requested, melonadeIgnored, journeySessionsInScope,
  journeyCoveragePct, minJourneys, reason}`. Reports made before this field existed are journeys.
- `weeklySeries`: `[{key, label}]` naming the lines of the weekly chart; journeys use drop_off,
  workflow_completed, error_encountered; tracker mode uses error_encountered, frustration, page_bounce.
- `signals[].exact` and `signals[].of`: true when the rate is counted on every matched session
  (tracker mode), with `of` the denominator; `margin` is then 0.
- `issueFamilies[].droppedSessions` and `dropPct` are null in tracker mode (drop-off needs melonade labels).
- `method.coverage.readWithJourney` / `reviewedWithJourney`: sessions that also had a melonade journey.


## Report types (schema version 3)

A typed audit (a `report_type` on the audit record, or `--type` in the skill) adds these fields; untyped reports keep version 2 and have
`reportType: null`, `lead: null`, `modules: {}`.

- `reportType`: `{key, title, question, lead, inputs}`. `lead` names the section that opens the
  report: a module name, or `snapshot` (health), `account`, `compare` (segment, release).
- `lead`: `{title, note, callouts[{title, detail}], unverified}` written by `engine/prompts/lead.md` from
  the lead module's fact lines; number-checked like the synthesis (`unverified` also appears in
  `method.numberCheck.unverified` with field names starting with "lead").
- `modules`: exact measurements over every matched session (`engine/modules.py`), each either the
  module's JSON or `{error}`:
  - `traffic`: identified and returning users, one-page share, sources (referrer groups, UTM
    campaigns), entry and exit pages.
  - `speed`: LCP, FCP, TTFB, INP, CLS (median, p75, good and poor shares against Google's
    thresholds) overall and per page; share of sessions that ended within 30 s after a load, by LCP
    class; per-device LCP; CPU, frame rate and memory per page from PERFORMANCE events.
  - `interaction`: clicks and median hesitation; controls with dead and rage clicks (share of the
    sessions that clicked them); controls with long hesitation; form fields that were the last thing
    typed before leaving; mouse thrashing. With `pages` set, everything is limited to those pages.
  - `reliability`: failed requests (method, path with ids replaced, status), JavaScript errors
    (ResizeObserver noise dropped) and crashes, by sessions, users, repeats and the share of sessions
    that ended within 60 s after the first occurrence, against a baseline for failure-free sessions.
  - `adoption`: per feature (events, pages or clicks), users, sessions, users who came back to it,
    time to first use, and share by a breakdown field (`metadata_N`, country, device type).
  - `paths`: goal rate and time; steps done before the goal by successful sessions against sessions
    that never reached it; last steps without the goal; goal rate by entry page and device.
  - `flow`: the user's steps counted in order on every matched session, losses per step with the
    last page leavers saw, median time between steps, finish rate by device.
- `compare` (segment: rest of the project; release: same length of time before `splitAt`):
  `{kind, labelA, labelB, rows[{metric, a, b, unit, better, delta}], failures[{name, aPct, bPct,
  status: new|gone|both}], features[{name, aPct, bPct}]}`. A is the comparison group, B this audit.
- Module numbers are added to the facts list, so the synthesis may cite them and the number check
  accepts them. Sessions read for the AI review are unchanged by the type.

## From audit record to report

1. A user creates an audit in the product. The API stores its scope (segment or filters, period,
   sample) and its report type on `public.audits`: `report_type` is the type the user chose, or the
   one inferred from the scope at create time; `type_inputs` holds the type's settings (flow steps,
   goal, features, focus pages, split date, breakdown). See `ee/backend/pkg/audits/report_types.go`.
2. The report job (`python main.py audits` in melonade, see ../README.md) claims the queued audit
   and runs the generator on it; on a laptop the audit-report skill runs the same code with
   `audit.py run --audit-id <id>`. The type comes from `report_type`; an audit made before the column existed gets the same inference
   (`report_types.infer`, same rules and test cases as the API). `--type` only overrides, and
   `--type none` gives the untyped report.
3. The type fixes the report's template below; the scope and period decide its content.
   `reportType.source` in report.json says where the type came from.

## Template per type

Every typed report has the same frame, in this order:

1. Header: type, period, project, where the type came from; audit name and the type's question;
   scope, sessions matched and reviewed, evidence source; health.
2. Headline and summary (AI, number-checked).
3. Lead section: an AI-written title, reading and 2 or 3 callouts over the lead measurements, then
   the measurements themselves (exact, every matched session).
4. Findings: 4 to 7, by severity, each with replay links.
5. The type's other measured sections, compact.
6. Recommendations, in order, with effort and a ticket draft.
7. From the session review: scorecard, outcomes, what users came to do, friction themes.
8. Behaviour signals and weekly trend.
9. Journey (AI-chosen funnel; left out of Flow reports, whose funnel leads).
10. Issues seen in the sessions read.
11. Against the whole project (filtered scopes, except Segment and Release).
12. What works and open questions.
13. Method and limits (collapsed).

| Type | Lead section | Other measured sections |
|---|---|---|
| health | snapshot: users, failure share, median LCP, dead/rage clicks, one-page share; top failures, controls, slow pages | traffic, speed, reliability, interaction (full) |
| flow | the set steps in order: reach, loss per step, last page of those who stopped, time between steps, by device | traffic, interaction, reliability |
| page | controls and forms on the focus pages | speed, reliability |
| uiux | controls and forms on the focus pages | speed |
| reliability | failures by reach, repeats, ending within 60 s against the baseline | traffic |
| speed | Web Vitals overall and per page, leaving after slow loads, heavy pages | traffic |
| acquisition | sources, campaigns, entry pages, last pages | speed |
| adoption | features by users, sessions, return use, first use, breakdown | traffic |
| paths | goal rate and time, steps before the goal vs never, last steps without it, by entry page | traffic, interaction |
| segment | side by side with the rest of the project, failures new/gone, feature use | traffic, speed, reliability, adoption |
| account | people and sessions, feature use, failures the team hit | traffic |
| release | before/after the split date: measures, failures new/gone | traffic, speed, reliability, interaction |


## Section-based reports (schema version 4)

The `analytics` type (engine/sections), drawn by `assets/sections.html` as a deck of 1600x900 slides
(the "Full traffic audit" design): cover, contents, executive summary, one chapter per group, notes.
The version 1 fields stay for the product's list and the email: `health` is null, `scorecard` and
`journey.steps` are empty. `summary.headline` is a plain sentence of numbers, unless the summary
stage ran and every number in its headline checked out.

The summary stage runs whenever any AI stage runs (`registry.run_stages_for`): it writes the
headline, findings, the executive summary, one insight per AI slide, the highlights in the issue
lists and the recommendations Quick wins lists, in one call with the number check. A section fails
only with the stages it needs itself, so a failed summary costs only Quick wins and the insights.

| Field | Content |
|---|---|
| `reportType` | `key`, `title`, `question`, `inputs`, `source`, `sections` (keys in display order), `sectionsFrom` |
| `meta.scope` | `kind` (`full`, `segment`, or `segments`: the sessions in any of the audit's segments, each once), `name`, `filter` (the scope in words), and with `segments` the audit's `segments[]` (`id`, `name`) |
| `meta.period` | `start`, `end` (last day), `startAt`, `endAt` (RFC 3339, the window's exact limits), `days`, `label` (24 hours, 7 days), `kind` (`rolling` the last 24 hours, `days` whole days, `custom` a chosen range), `seriesUnit` (`hour` or `day`), `requestedDays`, `clamped` and `note` (shorter than asked because older sessions are gone), `gaps` (days with no sessions in the project) |
| `meta.compare` | `kind` `previous`, `label`, `start`, `end`, `available`, `missingBefore` (oldest stored day when not available), `gaps` |
| `meta` | also `periodLabel` (Last 24 hours, Last N days, or the dates of a custom range such as 1–14 Nov 2026), `sessions`, `users`, `projectName`, `orgName` (the tenant's name, "" without tenants; the cover and every footer), `createdBy`, `generatedAt`, `aiCalls` (model answers used, 0 without AI sections), `collectorRuns`, `seconds`, `sample` (null, or `mode` events/journeys, `matched`, `read`, `reviewed`: the sessions the AI read), `appUrl` (replay links) |
| `summary` | `headline`, `body`, `findings` (`severity`, `title`, `detail`); with the summary stage also `points[]` (the executive summary: `figure` as the evidence writes it, `tone` good/bad/neutral, `lead` in bold, `text`), `insight` (the slide before it) and `unverified` (numbers not found in the facts after retries) |
| `sections[]` | `key`, `group` (web, usage, errors, retention, ux, journeys: the chapters, in this order), `kind` (`data` or `ai`), `block` (the renderer), `title`, `compare`, `collectors`, `data`, and `error` (text for the reader) when it could not be built, with `unavailable` true when the period is too short for it (retention under two days; `data` null); AI sections also `stages` and `aiCalls` (answers used by their stages; a shared stage counts in each section that needs it). With the summary stage: `insight` (`text` one sentence, `em` the phrases drawn in the accent colour, `basis` the figures behind it, for the footer) on ux.frustrations, ux.quickwins, journeys.actions and journeys.issues, and `groupsInsight` on journeys.popular. The insight slide before Popular journeys is journeys.overview's `text` |
| `method` | `ai` (`calls`, `stages` answers per stage, and with AI sections the client's usage: provider, cost, tokens, `byStage`, `model`, `fastModel`, `promptVersions`), `collectors` (seconds per collector and window), `thresholds` (Web Vitals limits) |

Facts: most blocks carry `facts[]` (`value`, `label`): the two to four big figures beside a list
slide. Code computes them (build.py, journeys.py, ai.py); a derived one (a sum of shares, a ratio)
is arithmetic on the list's own numbers and the list's `note` says how it was made. They also
reach the summary's facts, so the model can quote them.

Blocks and their `data`:

- `numbers`: `metrics[]` with `key`, `label`, `value`, `prev` (null without a comparison), `unit`
  (count, ratio, duration, pct), `better` (up or down), `series` and `prevSeries` (one value per
  day, null on a day with no sessions; one per hour when the block's `seriesUnit` is `hour`, the
  last 24 hours), `sessions` for rates; `of` (unit text); `seriesUnit`. Rates change in
  percentage points, everything else in percent. web.numbers ends with `pageViews` (the tracker's
  page views, the total the top pages' shares are of) and its `split` (`desktop`, `mobile`).
  ux.numbers is in the deck's order: dead clicks, rage clicks, crashes, mouse thrashing.
- `tops`: `lists[]` with `key`, `title`, `by`, `cols` (`[key, label, unit]`), `rows` (`label` or
  `selector` for an unlabelled control, `sub`, values, `share`; `code` the path, page or raw error
  message shown beside the label; `code` on countries is the ISO code; `kind` desktop/mobile/unknown
  on platforms and devices; `page` on clicks; `same` on a referrer from the project's own host),
  `facts`, `note`; `metadata` with `fields[]` (`key` metadata_N, `name`, `rows` with `share`, or
  `rate` for "in sessions with errors", `facts`, `note`). The deck draws one slide per list and per
  metadata field (errors.tops metadata: "Errors by <name>").
- `features`: `mode` `full` (full traffic: columns = the 3 shared saved segments with the most
  sessions, 50+; cells = share of the column's sessions) or `segment` (a filtered or segments audit:
  the scope against all traffic; a segments audit with several segments also has one column per
  segment, any size, `few` under 50 sessions, then `all`; `segments` = how many, `sessions` = the
  scope's); `rows[]` with `name`, `match`,
  `sessions`, `pct`, `cells`; `facts`; `source`, `skipped` (segments with unsupported filters, one string:
  `“name” (reason), …`), `tooSmall`, `minSessions` (50); `chosen` (full mode: the columns are the
  audit's own segments, any size, `few` under `minSessions`; false: the shared ones with the most sessions).
- `vitals`: `metrics[]` (dom, ttfb, si, fcp, lcp, cls) with `thresholds` and per device
  (`desktop`, `mobile`) `n`, `avg`, `prev`, `p75`, `p90`, `p99`, `dist` (good, needs improvement,
  poor %); `loads` (page views per device). The deck orders the cards TTFB, DOM, LCP, FCP, SI, CLS.
- `frictions` (ux.frustrations): `rows[]` (top 5 by impact: `id`, `name`, `description`, `categories`
  (Melonade's issue labels, "critical" left out), `impact` High, Medium or Low (the share of
  analysed sessions where it was seen: 45% or more, 25% or more, below; the Smart Issues scale),
  `share` (that share, one decimal), `critical` (a sighting carried critical rules), `sessions`
  (analysed sessions in the period where it was seen), `journeys` (up to two journeys its sessions
  went under, when the journeys stage ran), `hl` (in the highlighted group)), `analysed` (sessions
  in scope Melonade described), `inScope`, `seen` (distinct issues), `critical` (rows flagged),
  `facts`, `highlight` (`rows` positions, `says`: the problem they share, from the summary),
  `empty` (why there are no rows).
- `featureAudit` (adoption.features): `items[]` (`n`, `kind` page/click/event, `label`, `sub` (path),
  `users`, `uses`, `sessions`, `popularity` (% of people), `frequency` (% of all page views, clicks
  and custom events), `perUser`), `users`, `identified` (of them, by user ID), `uses`.
- `retention` (adoption.retention): `unit` day or week (of `groups`), `days`, `users`, `rule`
  (`after`, the default: came back on k or more other days; `on`: on exactly k; switch with
  build.RETENTION_RULE or AUDITS_RETENTION_RULE), `points[]` and `devices.desktop|mobile[]` (`k`,
  `users`, `of`, `pct`: of everyone in the period (`of`, the same at every point), those who came back
  on k other days by the rule, so with `after` the line never rises), `active` (`people` unique in
  the period, `returned` on at least one other day, `rate`, `median` and `average` days with a
  session per person, `buckets[]` 1, 2–3, 4–7, 8–14, 15+ days: `label`, `from`, `to`, `people`,
  `pct`), `first` (all/desktop/mobile by the first session's device: `users` in the period,
  `returned`, `rate`, `prev`), all since 2026-12-07. Reports from 2026-12-02 to 2026-12-07 instead
  followed one group (`followed`: `people`, `days`, and from 2026-12-07 `start`, `date`) and
  counted a session on day/week k after their own first visit or later; `first` was the period's
  first day's people. Reports from before 2026-12-02 have no `followed`; their points counted, for
  each k, the people whose first visit left day/week k in the period. `groups[]` (the
  "Groups by first day" table, all devices: `off`, `date` and `people` first seen on that day, or in
  that week with weeks, and `cells[]` for each later day/week k inside the period for all of them:
  `k`, `date`, `users`/`pct` back on k or later (the curve's rule), `onDay`/`onDayPct` back on k
  itself; added 2026-12-02; rows and cells also `weekend`, true when the date is one of `weekend`'s
  days, never with weeks, added 2026-12-04), `weekend` (the audit creator's two weekend days from
  Preferences › Session settings when the report was built, 0 Sunday to 6 Saturday, [6, 0] when
  unset; added 2026-12-04), `first.all|desktop|mobile` (`users` first
  seen on the period's first day, `returned` on another day, `rate`, `prev` the same for the
  previous period), `gap` (desktop minus mobile, points), `few` (below this many people a rate is
  marked weak), `facts`.
- `impactfulIssues` (journeys.issues): `rows[]` (top 10 by impact: as in `frictions`, with `tags`
  (three at most: the issue's labels, then its sightings' by frequency; never "critical") in place of
  `categories` and a description of 180 characters at most), `analysed`, `inScope`, `seen`,
  `critical`, `facts`, `highlight`, `empty`.
- `journeyOverview` (journeys.overview): `text` (written by the model, numbers checked), `top` (the
  largest journey: `name`, `means`, `visitsPct`, `margin`, `estSessions`, `users`, `usersPct`,
  `outcomes`), `count` (journeys named), `people`, `read`, `matched`, `unverified`, `note` (why there
  is none), `sample`.
- `popularJourneys` (journeys.popular): `journeys[]` (top 5: `name`, `means`, `text`, `sessions`
  read, `visitsPct` (weighted share of visits, whole percent) with `margin` (95%, points),
  `estSessions`, `users` and `usersPct` (of the people behind the sessions read; null without
  people), `outcomes` (`completed`, `partly`, `dropped` %, by person and best outcome; null when
  Melonade labelled too few sessions), `outcomeOf`, `outcomeBy` people or sessions, `cells` (share
  of each column's visits)), `columns[]` (`key`, `kind` all/segment/meta, `name`, `metaKey`,
  `sessions` read, `few`), `restPct`, `more` (smaller journeys), `people`, `read`, `matched`,
  `outcomes`, `unverified`, `note`, `sample`, `facts`, `groupFacts` (the four clearest differences
  between a group and all sessions, for the Journeys by group slide).
- `commonActions` (journeys.actions): `actions[]` (top 10 actions, the canonical steps of kind
  action: `label`, `means`, `sessions` read, `pct` (weighted share of all sessions read), `margin`,
  `estSessions` (applied to the sessions in scope)), `navigation[]` (`label`, `pct`: the navigation
  steps left out of the list), `backAndForth` (null, or `from`, `to`, `sessions`, `pct`, `margin`: the
  commonest pair of steps, navigation included, a session alternated between four times in a row,
  A, B, A, B, done in at least 3 sessions read), `read`, `withSteps`, `matched`, `mode`, `note` (why
  `actions` is empty: too few steps, or every step was navigation), `sample`, `facts`. Reports
  before 2026-12-03 list navigation steps in `actions` and have no `navigation` or `backAndForth`.
- `quickwins` (ux.quickwins): `items[]` (`title`, `do`, `effort` S/M/L), at most 5 (one slide), smallest effort first;
  `facts` (how many, by effort); `unverified` (numbers not found in the report's facts after retries).

The model never sees user ids, metadata values or session ids: user lists stay out of the facts,
and the journeys' group shares it reads name shared segments only.
