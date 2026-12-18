---
name: analytics-questions
description: Pick the right OpenReplay chart for a product question and turn the result into an answer. Use for questions about traffic, top pages, where users go, conversion, drop-off, page speed, or for a periodic digest.
---

# Answering analytics questions

Each `view_*` tool draws a widget the user sees and returns the same data to you. Do not repeat the widget as a table: say what stands out, then offer the next step.

## Which tool

| Question | Tool | Notes |
|---|---|---|
| How many sessions, is traffic up or down | `view_chart` | `totals` has the sum; compare two periods with two calls |
| Top pages, browsers, countries, referrers, users | `view_table_chart` | one call per `metricOf` |
| Where do users go after a page, where do they leave | `view_user_journey` | `startPoint` is a URL path |
| How many complete a known sequence of steps | `view_funnel` | steps are paths or events, at least two |
| Is the site fast | `view_web_vitals` | filter to one page with `LOCATION` + `urlPath` |
| What is already known to be broken | `list_smart_issues` | ranked by impact; `get_smart_issue` for examples |
| What is being tracked, recent raw events | `fetch_events` | |

All of them take `period` and the same `filters` (see the `session-filters` skill), so any chart can be cut by country, device, user or page.

## From a number to sessions

A chart says how much; sessions say why. After any chart, the same `filters` and `period` on `view_recent_sessions` list the sessions behind it:

- Funnel drop between step 2 and 3: sessions that did step 2, then read a few with `get_session_details`.
- Slow LCP on `/pricing`: sessions that visited `/pricing`, sorted through for the slow ones.
- A spike in the chart: `startDate` / `endDate` around the spike.

## Digest recipe

For "how are we doing" or a daily or weekly summary, in this order:

1. `view_chart` for the period: total and trend.
2. `view_table_chart` with `metricOf: "LOCATION"`: top pages.
3. `view_web_vitals`: anything rated medium or bad.
4. `list_smart_issues`: the three with the highest impact.

Close with the three things most worth attention and a session to watch for each.

## Reading results

- Counts are sessions, not users or page views, unless the tool says otherwise.
- Web vitals: `good` / `medium` / `bad` are the product's own thresholds; a metric with no data is absent, not zero.
- A funnel's percentages are of the first step.
- Empty results are answers. Give the range searched and suggest a wider one.
