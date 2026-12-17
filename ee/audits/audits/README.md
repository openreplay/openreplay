# Audits report job

Turns the UX audits people create in the product (`public.audits`) into reports.
The API (`ee/backend/pkg/audits`) stores a new audit as `queued`; this job
claims it, generates the report from the audit's sessions, stores the report
with an HTML page and a PDF, and emails the users picked on the audit.

```
UI ── POST /audits ──> API (AUDITS_RUNNER=queue) ── INSERT status=queued ──> public.audits
                                                                                  │
python main.py         <── claim oldest queued (FOR UPDATE SKIP LOCKED) ──────────┘
   │  collect   read-only SQL: ClickHouse sessions/events, melonade journeys (when present)
   │  analyze   ~30 Bedrock calls: review sessions, themes, issues, funnels, lead, synthesis
   │  (an Analytics report runs engine/sections instead: data sections counted in ClickHouse; the
   │   session sample and the model only for the AI sections chosen)
   │  render    self-contained HTML (+ print copy -> PDF with headless Chromium)
   ├─ S3        only with AUDITS_BUCKET: audits/<projectId>/<auditId>/report.html, report.pdf
   ├─ UPDATE    report, health, html_key, pdf_key, metadata, status=ready   (one guarded statement)
   └─ email     ready only: every user in notify_user_ids (once per audit, notified_at); failed or cancelled: none
API: GET /{auditId}/report (the stored JSON the frontend draws)
```

## Layout

| Path | What |
|---|---|
| `engine/` | The report generator: `collect.py` (evidence, SQL), `modules.py` (measured sections per report type), `report_types.py` (the 12 types and the inference rules, twin of `report_types.go`), `analyze.py` (AI stages and the number check), `llm.py` (Bedrock), `render.py` + `assets/report.html`, `prompts/`, `db.py` (read-only access: `tunnel` on a laptop, `direct` here) |
| `engine/sections/` | Section-based reports (the `analytics` type, schema version 4): `registry.py` (sections and the planner, twin of `ReportSections` in `report_types.go`), `scope.py` (the audit's sessions as SQL subqueries), `collectors.py` (read-only SQL that counts in ClickHouse), `build.py` (data section JSON), `ai.py` (AI sections: stage runner over the session sample, report facts, the written summary and its number check; prompt `prompts/sections_summary.md`), rendered by `assets/sections.html`. See "Section-based reports" below |
| `store.py` | Every write the job makes to `public.audits` |
| `worker.py` | The loop: claim, heartbeat, run, outcome |
| `outputs.py` | HTML and PDF files in the bucket |
| `notify.py` | The ready email's context; the email itself is `utils/html/email/audit_ready.html` (+ `.txt`), Jinja2 on the v3 layout `base.html` |
| `local.py` | Local runs: the real worker with a folder in place of Postgres, S3 and SMTP (`--local`) |
| `compare.py` | Side-by-side comparison of the reports several models wrote from the same evidence |
| `references/` | `report-schema.md` (every report field, the template per type), `data-model.md` (the tables read and their traps) |
| `../tests/audits/` | Tests (`python -m unittest discover -s tests -t .` from ee/audits) |

## Commands

```bash
python main.py                  # serve: poll every AUDITS_POLL_S, run up to AUDITS_CONCURRENCY at once
python main.py --once           # drain the queue, then exit
python main.py --audit-id <id>  # claim and run that one queued audit, then exit
```

## Section-based reports (Analytics)

An audit with `report_type` `analytics` is a list of sections (`type_inputs.sections`, else the
preset of the twelve data sections): web numbers and top lists, product top lists and features by
segment, error numbers, top lists and Web Vitals, UX numbers (rage clicks, dead clicks, mouse
thrashing, crashes) and encountered frustrations (the 5 Melonade issues with the highest impact in
the period), the feature audit (the 10 pages, clicks and custom events the
most people used: popularity, frequency, uses per person) and retention (of the people first seen
at the start of the period, the share still coming back on each day, or week beyond 31 days, or
later: the same people at every point, so the curve never rises; desktop against mobile; plus the
groups by first day table for a slide of its own) and the most impactful
issues (the top 10, with three tags each). An issue's impact is the Smart Issues measure, the share
of the sessions Melonade analysed in the period and scope where it was seen, shown as High (45% or
more), Medium (25% or more) or Low with that share rounded, a critical flag when a sighting carried
critical rules, and the journeys its sessions went under when the journeys stage ran; issues span
several journeys, so no journey weighting applies. The feature audit, retention and journeys count a person by user ID,
else by browser (`user_uuid`). Four AI sections can be added:
`ux.quickwins` (the summary's recommendations with a what-to-do line, smallest effort first; the
same model call as the summary, no session sample), `journeys.overview` and `journeys.popular`
(what people come to do: journeys named by a model from the one-line descriptions Melonade's vision
model wrote, sized in code with the sample's weights, with share of visits and users, how each
ended per person, and the split by the largest shared segments and metadata values),
and `journeys.actions` (the 10 most common steps by weighted share of all sessions). The report
is a deck of 16:9 slides (`assets/sections.html`, the design of the "Full traffic audit" deck):
cover, contents, one chapter per group with one list per slide (big figures beside it, computed in
`build.py`), notes and definitions. When any AI section is chosen the summary stage also runs and
writes the executive summary (4 to 6 figures with a sentence each) and a one-sentence insight before
each AI slide, every number checked against the facts; a data-only report has neither. Run details
(AI call counts, models, timings) stay in the report JSON. The PDF prints one slide per page. The reader chooses sections,
segment or full traffic, and period; `sampleSize` is optional (500 sessions for the AI sections).
A segments audit (1-3 segments frozen on the audit, any visibility) covers the sessions in any of
its segments, each once; its features table sets all traffic beside the scope and, with several
segments, each one (marked few under 50 sessions), and its journeys are split by segment when there
are several. A full-traffic audit's feature columns are the project's three largest shared saved
searches (a private search never reaches a report unless the creator chose it).

An Analytics report needs no segment: with none it covers the project's whole traffic. With
no AI section it samples nothing, so the audit's `sample_size` is the matched-session count. If
the model cannot be reached when an audit with AI sections starts (no AWS session, no Bedrock
access), the data sections are still built and the AI sections say they could not be written;
an audit made only of AI sections fails instead.

With data sections only, the worker skips the session sample and makes no AI call: it resolves
the audit, runs `engine/sections.run`, and stores the report, HTML and PDF as usual (about 2 to 5
seconds of queries). With AI sections it also makes a model client (the run's hooks, so a cancel
stops the next call) and collects the session sample once, in parallel with the collectors.

- **AI stages run once and are shared.** Each AI section names the stages it needs
  (`ux.quickwins`: summary; `journeys.overview` and `journeys.popular`: journeys (define, map in the
  fast model, count, write); `journeys.actions`: steps). The planner runs each once, in order. The
  summary stage writes the recommendations Quick wins lists; it reads no sessions: its facts are
  every chosen section's numbers as the reader sees them (lists of people are left out), plus the
  journeys when they ran.
- **Numbers are checked.** A number the model writes that is not in its facts is sent back to it;
  one still wrong after retries is kept and flagged in the section. The report's headline (list
  and email) is the summary stage's only when every number checked out, else the counted sentence.
- **A failed AI stage** fails only the sections that need it; a sample that cannot be read fails
  the sample-reading sections but not the summary. The data sections are never affected.

- **Collect once, share.** Each section names the collectors it reads; the planner runs each
  collector once per window (one sessions aggregate feeds the web, error and UX numbers).
- **Compare only where needed.** Number tiles and Web Vitals compare with the same number of days
  just before the period; top lists do not. The earlier window is read only when the oldest stored
  session is older than its start; otherwise the report says "No earlier data".
- **Windows.** The window is the audit's stored period (`period_start`..`period_end`): the last 24
  hours, whole UTC days, or a custom range; an audit made before periods were stored keeps
  `period_days` whole UTC days ending at the start of today. The comparison is the same length just
  before. Under two days numbers series are hourly (`seriesUnit` hour), retention is left out with a
  note and no day gaps are reported. Whole days: the period ends at the start of today. Days with no sessions at all in the
  project are reported as missing days (a recording gap), and the daily lines skip them.
- **One failing collector** marks only the sections that read it as failed; the rest is complete.
- Web Vitals use the dashboard widget's limits; features come from melonade's feature map (page
  areas and events without one); feature columns are the audit's segments (several) and all traffic, else the 3 saved segments with 50+ sessions.

```bash
python -m audits.engine.sections --project <projectId> --days 7,30 --out /tmp/analytics          # full traffic
python -m audits.engine.sections --project <projectId> --segment <uuid> --days 7 --sections web.numbers,errors.vitals --out DIR
# AI sections: the model answers are cached in DIR/llm (needs the AWS session, or --provider gemini / claude-cli)
python -m audits.engine.sections --project <projectId> --days 7 --sections web.numbers,errors.numbers,ux.quickwins,journeys.popular --out DIR
```

Writes `report-<days>d.json` and one `report.html` (a report picker when there are several). It reads
the databases set in the environment or `.env` (`AUDIT_DB=tunnel` for an SSH tunnel); nothing is
written to any database.

## Run locally, compare models

```bash
python main.py --audit-id <id> --local /tmp/audit-x                                   # one report
python main.py --audit-id <id> --local /tmp/audit-x --models sonnet,gemini-4-hydrogen # one per model
python main.py --audit-id <id> --local /tmp/audit-x --review 20                       # quick and cheap
python main.py --audit-id <id> --local /tmp/audit-x --db tunnel                       # SSH tunnel instead
```

The real worker code runs (collect, analyze, HTML, PDF, email) against the
configured databases, read-only, and writes only into the folder: the audit row,
its creator and project are read once with SELECTs, and `LocalStore`, a folder
and a file stand in for `public.audits`, S3 and SMTP. Any audit can be run,
whatever its status. AI sections and typed reports need `AUDITS_AI=true` and
model credentials (an AWS session for Bedrock, or Vertex AI for Gemini).

Output: `report.json`, `report.html`, `report.pdf`, `email.html` (never sent),
`outcome.json` (status, health, error, time, models), `evidence.json` and
`llm/` (the AI answer cache). Running the same command into the same folder
reuses cached answers when the evidence is unchanged.

With `--models`, the evidence is collected once and every model gets an
identical copy; the runs go in parallel into `<dir>/<model>/`, and
`compare.md` (health, scorecard, counts, unverified numbers, AI calls,
rejected answers, tokens, time, then each model's headline, findings,
recommendations and themes) and `compare.html` (all reports in one page) put
them side by side. A model is `main[/fast]`: `main` reviews sessions and
writes, `fast` maps step names. A Claude alias keeps `haiku` as its fast model;
any other model does both unless `/fast` is given (e.g.
`gemini-4-hydrogen/gemini-3.8-flash`). `python -m audits.compare <out>
<run-dir>...` rebuilds the comparison from finished folders.

## Contract with the API

The API owns the row; the job moves it with guarded UPDATEs that land only
while the audit is still in the expected status and not deleted, so a user who
cancels or deletes an audit mid-run always wins.

| Move | Who | Notes |
|---|---|---|
| → `queued` | API create / rerun | `report_type` and `type_inputs` are set here (chosen or inferred) |
| `queued` → `running` | `Store.claim` | oldest first; `attempts + 1`; `heartbeat_at` set |
| `running` (progress) | `Store.heartbeat` every `AUDITS_HEARTBEAT_S` | renews the lease and `processed_sessions` (the progress bar); 0 rows = cancelled/deleted, so the run stops before its next AI call |
| `running` → `ready` | `Store.finish` | report, health, `processed_sessions = sample_size`, `html_key`, `pdf_key`, `metadata`, in one statement |
| `running` → `failed` | `Store.fail` | `error` is shown in the UI; see "Failure messages"; `metadata` too |
| (any) | `Store.save_metadata` | a run that ended `cancelled` (or deleted) records its `metadata` anyway: it still took time and tokens |
| `running` → `queued` | `Store.reap_stale` | no heartbeat for `AUDITS_STALE_MINUTES` (the worker died: a deploy past its stop timeout, out of memory): it runs again from the start; audits started by the API's stub runner count from `started_at` |
| `running` → `failed` | `Store.reap_stale` | the same, once the audit has been tried `MAX_ATTEMPTS` (3) times; nobody is emailed |
| `running` → `queued` | `Store.release` | SIGTERM (a deploy): the next worker starts it again and the attempt is given back; the API never makes this move |
| `queued`/`running` → `cancelled` | API cancel, API delete | the job notices on its next heartbeat; files it had already uploaded are removed |
| (deleted) | worker, every minute | the stored HTML and PDF of deleted audits are removed from the bucket and their keys cleared |

The API refuses a rerun while the original is still `queued` or `running` (409).

Run only one kind of runner: with the job deployed, set the API's
`AUDITS_RUNNER=queue` (an always-on worker) or `AUDITS_RUNNER=ecs` (the API starts a task per
audit; see Deploy). (If the stub is still on, the two race for each new
audit and the loser backs off harmlessly, but the stub may win and serve the
sample report.)

## Settings

Read with python-decouple: the process environment, else a `.env` in the working directory.

| Variable | Default | Meaning |
|---|---|---|
| `AUDITS_AI` | true (the EE image sets false) | AI sections and the typed (non-Analytics) reports. Off, no model client is made, AI sections are marked unavailable and typed reports fail with a clear message |
| `AUDITS_MELONADE` | true (the EE image sets false) | Read Melonade's tables (`finetuning.*`, `melonade.*`). Off, its sections (`ux.frustrations`, `journeys.*`) are left out of every report |
| `AUDITS_CONCURRENCY` | 2 | Audits run at once per worker |
| `AUDITS_POLL_S` | 10 | Seconds between queue polls |
| `AUDITS_HEARTBEAT_S` | 30 | Seconds between heartbeats |
| `AUDITS_STALE_MINUTES` | 10 (the EE chart sets 3) | Running audits with no heartbeat this long go back to the queue, or fail after 3 attempts (min 2) |
| `AUDITS_REVIEW` | by sample size | Sessions the AI reviews in depth; default 500 → 60, 1000 → 90, 2000 → 120, 5000+ → 150 |
| `AUDITS_LLM_MODEL` / `AUDITS_LLM_FAST_MODEL` | `sonnet` / `haiku` | Model for review and synthesis / for step mapping: an alias, any Bedrock model id, or a Gemini model id (`gemini-…`, sent to Vertex AI) |
| `AUDIT_BEDROCK_SONNET` / `AUDIT_BEDROCK_HAIKU` | `global.anthropic.claude-sonnet-5-5` / `global.anthropic.claude-haiku-5-5` | What the aliases mean (process environment only, not `.env`) |
| `AUDITS_LLM_REGION` | `LLM_REGION`, else `AUDIT_BEDROCK_REGION` (process environment), else us-east-1 | Bedrock region |
| `AUDITS_LLM_WORKERS` | 4 | Parallel AI calls within one audit |
| `GENAI_USE_VERTEX`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_APPLICATION_CREDENTIALS` | none | Vertex AI for Gemini models, through `utils/genai_helper.py`; only read when a Gemini model is set |
| `AUDITS_BUCKET` | none | Optional bucket for HTML and PDF copies (the API's `AUDITS_BUCKET`, for its download links); unset (EE and SaaS) = none are made, the report JSON is still stored |
| `AUDITS_BUCKET_REGION` | AWS default | Region of that bucket |
| `AUDITS_PDF` | true | Print a PDF when Chromium is available |
| `AUDITS_CHROMIUM` | first of chromium-browser, chromium, google-chrome on PATH | Browser that prints the PDF |
| `AUDITS_APP_URL` | `SITE_URL`, else https://app.openreplay.com | Base of the replay links inside the report |
| `AUDITS_REPORT_URL` | `{site}/{projectId}/audits/{auditId}` | Link in the email (`{site}` = `SITE_URL`) |
| `AUDITS_WORK_DIR` | system temp | Where each run's scratch files go (deleted after the run) |
| `ch_host`, `ch_port_http`, `ch_user`, `ch_password` (or `CLICKHOUSE_*`), `CLICKHOUSE_USE_TLS`, `CLICKHOUSE_SECURE`, `CLICKHOUSE_VERIFY` / `CLICKHOUSE_TLS_SKIP_VERIFY`, `CLICKHOUSE_TLS_CA_PATH` | none | ClickHouse over HTTP(S); every query carries `readonly=1` |
| `pg_host`, `pg_port`, `pg_dbname`, `pg_user`, `pg_password` | none | Postgres; evidence reads run in READ ONLY transactions, writes only through `store.py` |
| `EMAIL_*`, `SITE_URL` | none | SMTP for the email (`utils/email_handler.py`); empty `EMAIL_HOST` = logged, not sent |

## Failure messages

What a person sees on a failed audit (`public.audits.error`):

- The engine's own sentences, e.g. "The audit matches no sessions in this period. Nothing to report."
- A filter the generator cannot translate: the audit fails rather than run on the wrong sessions.
- "The session data could not be read: …" (ClickHouse/Postgres), "The AI step failed: …" (Bedrock).
- Anything else: "The report job hit an internal error…"; the traceback goes to the log only.
- No heartbeat: "The report job stopped responding while it ran this audit…".

A PDF or upload that fails never fails the audit; it is logged and the download is simply not offered.

## Cost and time

About 30 Bedrock calls per report at the default depth (review is batched;
more sessions reviewed means more review calls), 2 to 4 minutes, plus a few
seconds of SQL. Typed reports add one call (the lead section). Answers are
cached only within a run.

## Run metadata

Every run that ends ready, failed or cancelled writes `public.audits.metadata` (jsonb, `{}` until
then; the next run replaces it; a run handed back at shutdown writes nothing). Built by
`audits/runinfo.py`, which never fails a run: a part it cannot read is left out and named in
`incomplete`. The API returns it on `GET /{projectId}/audits/{auditId}` only.

| Part | What |
|---|---|
| `outcome`, `attempt`, `recordedAt` | how the run ended, which attempt it was |
| `timing` | `queuedSeconds` (create → claim), `totalSeconds`, `reportSeconds` (data + AI), `aiSeconds` (first AI call → last answer), `outputsSeconds` (HTML, PDF, upload) |
| `ai` | `used`, `provider`, `region`, `model` / `fastModel` (ids), `calls`, `fromCache`, `rejected`, `tokensIn` / `tokensOut` (incl. thinking) / `tokensThinking` / `tokensTotal`, `callSeconds` (sum), `byModel`, `byStage`, `promptVersions`; `costUsd` only from the claude CLI |
| `report` | type, schema version, health, sessions, users, sections and the failed ones, findings, the AI sample |
| `outputs` | HTML / PDF stored and their sizes |
| `worker` | host, image commit (`GIT_SHA`, a build argument), ECS task id and task definition, concurrency |
| `error` | failed runs: the phase (`start`, `report`, `outputs`, `finish`) and the exception type, never its text |

The engine's AI client tells the worker it exists through the `bind` hook, so a run that fails
halfway still records the tokens it spent. Useful queries:

```sql
SELECT audit_id, status, metadata->'timing'->>'totalSeconds' AS secs, metadata->'ai'->>'tokensTotal' AS tokens,
       metadata->'ai'->>'model' AS model, metadata->'worker'->>'ecsTask' AS task
FROM public.audits WHERE project_id = <projectId> ORDER BY created_at DESC LIMIT 20;

SELECT m.key AS model, sum((m.value->>'tokensIn')::bigint) AS tokens_in, sum((m.value->>'tokensOut')::bigint) AS tokens_out
FROM public.audits a, jsonb_each(a.metadata->'ai'->'byModel') m
WHERE a.created_at > now() - interval '30 days' GROUP BY 1;
```

## Deploy

One engine, two ways to run it; only settings differ.

| | EE | SaaS |
|---|---|---|
| Runs as | `ee/audits` image, always-on Deployment (Helm chart `audits`), `python main.py` | inside the melonade image, one ECS task per audit, `python main.py audits --once` |
| API `AUDITS_RUNNER` | `queue` (the worker polls `public.audits`) | `ecs` (the API starts a task per audit; an hourly run is the safety net) |
| At once | `AUDITS_CONCURRENCY` audits per worker (2) | one task per audit |
| Crash recovery | the worker runs it again after `AUDITS_STALE_MINUTES` (3) with no heartbeat | the next hourly run, after 10 minutes with no heartbeat |
| AI / Melonade data | off (`AUDITS_AI=false`, `AUDITS_MELONADE=false`, API `AUDITS_AI=false`) | on (the defaults) |
| Files | none: the API serves the report JSON, the frontend draws it and exports the PDF | none |

In EE the Helm chart sets everything: the worker runs only with an enterprise license and
`global.audits.enabled` (default false), and the api chart sets `AUDITS_ENABLED`, `AUDITS_AI=false`
and `AUDITS_RUNNER=queue` on every EE install. The worker needs Postgres (UPDATE on `public.audits`;
SELECT on `public.users`, `public.projects`, `public.saved_searches`, `public.tenants`,
`public.roles`, `public.roles_projects`), ClickHouse
over HTTP, SMTP (`EMAIL_*`) and `SITE_URL`, and a stop timeout of at least 120 seconds so a running
audit goes back to the queue on a deploy.
