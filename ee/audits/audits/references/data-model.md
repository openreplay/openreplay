# Data the audit report reads

All access is read-only, through the tunnel, with credentials from `ee/melonade/.env`.

## Tables

| Table | One row per | Used for |
|---|---|---|
| `experimental.sessions` (CH) | session, **with duplicates** | The matched population: counts, duration, pages, device, country, tracker issue types, `journey_vector` |
| `product_analytics.events` (CH) | event | Resolving event filters (`LOCATION`, `CLICK`, `REQUEST`, `ISSUE`, custom events) |
| `finetuning.user_journey_data` (CH) | analysed session | Narrative, one-line summary, behaviour labels, timed issues |
| `finetuning.user_journey_steps` (CH) | step in a session | Named steps with timestamps |
| `finetuning.issues`, `finetuning.issue_impact` (CH) | distinct issue | Canonical description, first and last seen, project-wide impact estimate |
| `melonade.knn_models` (PG) | project | Cluster centroids used to correct for sampling |
| `public.audits` (PG) | audit | Audits created in the product |
| `public.saved_searches` (PG) | segment | Segment filters (`search_data.filters`) |
| `melonade.journey_labels` (PG) | label | Meaning of each behaviour label |

## Tracker data (every session, with or without melonade)

`product_analytics.events` is ordered by `(project_id, $event_name, session_id, created_at)`, so
reading the events of chosen sessions is cheap: 400 sessions over 30 days, 13,076 events, about
3 seconds. Auto-captured event names and the `$properties` subcolumns the audit reads:

| Event | Properties used | Becomes |
|---|---|---|
| `LOCATION` | `url_path`, `page_title` | page (path with ids replaced by `:id`) |
| `CLICK` | `label` | click; 13% of labels are CSS selectors and are shown as an unlabelled element |
| `INPUT` | `label` | typed in a field |
| `REQUEST` | `method`, `url_path`, `status` | failed request (only status 400 and above are read) |
| `ERROR` | `message`, `name` | JavaScript error ("ResizeObserver loop" is skipped: 154k a month, no user impact) |
| `ISSUE` | column `issue_type`, `context_string` | rage/dead click (context is the label), failed request (context is the URL), CPU/memory (context is the page URL); `custom` is skipped |
| anything else | name only | product event, e.g. `session_opened` |

`$duration_s` is 0 for about 99% of events, so times are `created_at` minus the session start.
`experimental.sessions.issue_types` has the tracker issue types per session; it gives exact rates
over all matched sessions. `slow_page_load` and `slow_resource` are not recorded for the sample project.

## Traps

- **Duplicate session rows.** `experimental.sessions` holds more rows than sessions (13,373 rows
  for 8,850 sessions in one project over 30 days). Always `GROUP BY session_id`. A plain
  `count()` overstates traffic by about half.
- **`user_journey_data` also repeats** a session when it is re-analysed. Take the latest row
  with `argMax(col, _timestamp)`.
- **Retention is about one month** for sessions, journeys, steps and session issues. An audit
  with `periodDays` 90 is clamped to what exists, and the report says so.
- **Melonade data is optional.** `collect.py --source auto` reads journeys when at least 40 analysed
  sessions are in scope and tracker data otherwise; `--no-melonade` ignores melonade completely.
  Every melonade read goes through `optional()`, so a deployment without those tables still works.
- **Only 10 to 20% of sessions are analysed**, and the sampler picks rare behaviour on purpose.
  A raw "% of analysed sessions" is biased. `collect.py` weights each analysed session by
  (its cluster's share of matched sessions) / (its share of analysed sessions), using the same
  centroids as `core/impact_engine.py`, and caps weights at 5. Report the effective sample
  size next to any rate.
- **Step names are free text** written by the vision model: 804 spellings in 119 sessions.
  They must be merged before any funnel (`engine/prompts/steps_define.md`, `engine/prompts/steps_map.md`).
- **Labels are a fixed vocabulary** per project (`melonade.journey_labels`); issues are free
  names that the merge job later unifies, so join issues to `finetuning.issues` by name.
- **`errors_count` on sessions is not populated.** Use `issue_types` (`js_exception`) instead.
- **Events queries are expensive.** Filter by `$event_name`, read named subcolumns
  (`` `$properties`.label ``), never the whole `properties` JSON, never `NOT $auto_captured`.
- **User identifiers** are hashed in SQL (`cityHash64`) and never leave the database; the AI
  calls see narratives, labels, steps and issues only.

## Filters supported by `filters.py`

Session level: `urlPath` (a page the session visited), `userId`, `userAnonymousId`,
`userBrowser`, `userOs`, `userDevice`, `userDeviceType`, `platform`, `userCountry`, `userCity`,
`userState`, `referrer`, `utmSource`, `utmMedium`, `utmCampaign`, `revId`, `duration`,
`metadata_1` to `metadata_10`, `issueType`.

Events (`isEvent: true`): any event name, with nested `label`, `status`, `urlPath`,
`issueType`. `eventsOrder` `then` uses `sequenceMatch`, `and` and `or` use `countIf`.

Operators: `is`, `isNot`, `isAny`, `isUndefined`, `contains`, `notContains`, `startsWith`,
`endsWith`, `=`, `!=`, `<`, `>`, `<=`, `>=`. An empty value with `is` means "any".

Anything else raises `UnsupportedFilter`. That is deliberate: the Go builder returns an empty
condition for an operator it does not know, which silently widens the audit.

## Fields the report-type modules read (product_analytics.events `$properties`)

| Event | Fields | Filled on a sample project (30 days) |
|---|---|---|
| `LOCATION` | `lcp`, `inp`, `cls`, `ttfb`, `first_contentful_paint_time` (web vitals keys are lower-cased into the properties) | first page load only: FCP 18%, LCP 15%, INP 10% of page views |
| `CLICK` | `hesitation_time` (ms), `normalized_x/y`, `selector` | hesitation on 87% of clicks, positions on all |
| `INPUT` | `label`, `hesitation_time` | 3,855 inputs; input hesitation looks unreliable (median 2), not used |
| `PERFORMANCE` | `avg_cpu`, `avg_fps`, `min_fps`, `max_used_js_heap_size` | 95% of sessions |
| `ISSUE` | `issue_type` dead_click, click_rage, mouse_thrashing, cpu, memory, app_crash; `context_string`; column `$current_url` | dead clicks in 1,400 sessions |

`experimental.sessions`: `referrer` (85% filled), `utm_*` (empty on the sample), `rev_id` (empty on the
sample, so release comparisons split on a date), `metadata_1` holds custom metadata.
Page paths are normalised in ClickHouse with `modules.norm_sql`, the twin of `collect.norm_path`.


## Fields the section collectors read (engine/sections)

| Source | Fields | Notes |
|---|---|---|
| `experimental.sessions` | `duration`, `pages_count`, `user_id`, `user_country`, `user_device_type`, `user_browser`, `user_device`, `referrer`, `metadata_1..10`, `issue_types` (click_rage, dead_click, crash, app_crash) | grouped by session_id; desktop browsers leave `user_device` empty, Chrome on Android reports "K" |
| `LOCATION` | `url_path` (query string dropped), `page_title`, `url_host`, `load_event_end`, `user_device_type`, `dom_building_time`, `ttfb`, `speed_index`, `first_contentful_paint_time`, `lcp`, `cls` | timings on the first (full) page load of a session only: 18% of page views on the sample; `page_title` can lag a single-page app's route |
| `REQUEST` | `method`, `url_path`, `status`, column `$duration_s` | durations rounded to whole seconds; long downloads (replay files) can take minutes |
| `ERROR` | `message`, `name`, column `$user_id` | "[object Object]", "{}" and "" are shown as an error without a readable message |
| `CLICK` | `label`, column `$current_path` | |
| other event names | name only | the app's own events: anything not in the tracker's list (no `NOT $auto_captured`) |
| `public.projects` | `name`, `metadata_1..10` | metadata keys the project configured; only those are listed |
| `public.saved_searches` | named segments (`search_data.filters`) | compiled with filters.py; unsupported filters are skipped and listed |
| `melonade.feature_map_features` | `name`, `page_templates` (`{id}` placeholders) | optional; without it features are page areas and events |
