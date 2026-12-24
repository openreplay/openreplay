---
name: product-analytics
description: Answer product questions with OpenReplay's analytics cards - trends over time, top pages / referrers / browsers / countries / users / JS errors, user journeys, conversion funnels, web vitals and event feeds - and drill from a number down to the sessions behind it. Use for traffic, adoption, conversion, drop-off, retention-style comparisons, "top X" breakdowns or page speed questions.
---

# Product analytics with OpenReplay cards

Each `view_*` tool draws a card the user sees and returns the same data to you. Don't repeat the card as a table: say what stands out, then offer the next step.

## Pick the card

| Question | Card | Key arguments |
|---|---|---|
| How many sessions, is it going up | `view_chart` (trend) | `filters`, `period` |
| Top pages, referrers, browsers, countries, devices, users, requests, JS errors | `view_chart` with `rankBy` (ranking) | `rankBy`, `limit` |
| Where do users go after a page, where do they leave | `view_user_journey` (paths) | `startPoint` |
| How many get through known steps, where they drop | `view_funnel` (conversion) | `steps` |
| Is the site fast | `view_web_vitals` (speed) | `filters` with a page |
| What is being tracked, recent events | `list_events` (feed, no card) | `filters` with event-scope names |
| Who the users are | `list_users` (list, no card) | `query` |
| One user's profile and activity | `get_user` (no card) | `userId` |
| What OpenReplay already flagged | `list_smart_issues` (no card) | `category`, `sortBy` |

Every card takes `period` (default 7 days) or `startDate`/`endDate`, and `filters` as in session search (see the `search-sessions` skill), with two limits:

- `view_funnel` `filters` take attributes only (user, device, country, metadata, duration). A page, click or custom event is a step: put it in `steps`.
- `view_web_vitals` takes attributes plus at most one `LOCATION` filter, the page to measure.

Trends, rankings and journeys take any filter. With several event filters, rankings count sessions where they happen in that order.

## Keep a card

When the user asks to keep a chart and `save_card` is listed (it is opt-in), call it with `view` set to the tool that drew the chart and the same `filters`, `rankBy`, `steps` or `startPoint`, plus a `name`. A saved card has no date range: the dashboard sets it. Pass `dashboard` (name or id) to put it on one; a wrong name lists the project's dashboards.

## Examples

Trend of sessions that clicked "Upgrade", last 30 days:
```json
view_chart { "period": "30d", "filters": [{ "name": "CLICK", "value": ["Upgrade"], "operator": "contains" }] }
```

Top 10 pages for enterprise customers:
```json
view_chart { "rankBy": "LOCATION", "limit": 10, "filters": [{ "name": "plan", "value": ["enterprise"] }] }
```

Most common JS errors this week:
```json
view_chart { "rankBy": "jsException", "period": "7d" }
```

Signup funnel on mobile:
```json
view_funnel { "steps": ["/pricing", { "type": "CLICK", "value": "Start free trial", "operator": "contains" }, "/signup", { "type": "signup_completed" }], "filters": [{ "name": "userDeviceType", "value": ["mobile"] }] }
```

Where users go after pricing:
```json
view_user_journey { "startPoint": "/pricing", "period": "14d" }
```

Speed of the checkout page in Germany:
```json
view_web_vitals { "filters": [{ "name": "LOCATION", "value": ["/checkout"], "operator": "startsWith" }, { "name": "userCountry", "value": ["Germany"] }] }
```

Every card's arguments, result shape and pitfalls: `references/cards.md`.

## Comparing

The cards draw one series. To compare, make one call per side and put the numbers side by side:

- **Two periods** (this week vs last): same filters, `startDate`/`endDate` for each week.
- **Two segments** (mobile vs desktop, free vs paid): same period, one filter different.
- **Before and after a release**: equal-length ranges on each side of the release date.

Report the change as both numbers and a percentage, and say when a side is too small to mean much (under ~30 sessions).

## From a number to sessions

A card says how much; sessions say why. After any card, run `view_recent_sessions` with the same `filters` and range:

- Funnel drop between steps 2 and 3: sessions with step 2, then read a few (`get_session_details`) to see where they went instead.
- A spike in the trend: `startDate`/`endDate` around the spike.
- A slow page in web vitals: sessions on that page, longest first.
- A top request in the ranking: sessions with that `REQUEST` and a failing `status`.

Then open one at the right moment (see the `session-replay` skill).

## Reading results

- Counts are sessions, not users or page views, unless the tool says otherwise. "1,200 sessions clicked Upgrade" is not "1,200 users".
- A funnel's percentages are of its first step; `dropPct` is the loss from the previous step.
- Web vitals: `good`/`medium`/`bad` use the product's thresholds; a metric with no data is missing, not zero.
- Every result carries `range` and `project`: say which range the numbers cover.
- An empty card is an answer. Give the range and filters, and suggest a wider range or fewer filters.
