# Card reference

All cards take `projectName` (once; later calls stay on it), `period` or `startDate`/`endDate`, and `filters`.

## view_chart: trend

Without `rankBy`: the number of sessions per time bucket. Bucket size follows the range: hourly up to 48 hours, 4-hourly up to two weeks, daily beyond (90 points at most).

```json
{ "period": "30d", "filters": [{ "name": "userCountry", "value": ["France"] }] }
```

Returns `totals` (sum per series), `chart` (one point per bucket, gaps filled with 0) and `range`.

- Only sessions are counted. "How many clicks" becomes "how many sessions clicked".
- For a ratio (share of sessions on mobile), call it twice, with and without the filter.
- A sum of hourly points counts a session that spans two hours in both.

## view_chart with rankBy: ranking

`rankBy` turns the trend into ranked bars:

| rankBy | Ranks |
|---|---|
| `LOCATION` | pages (URL paths) |
| `REQUEST` | network requests |
| `jsException` | JavaScript errors, by sessions affected |
| `referrer` | where visitors came from |
| `userId` | most active identified users |
| `userBrowser`, `userDevice` | technology (there is no operating-system ranking) |
| `userCountry` | countries |
| `screenResolution` | screen sizes |

```json
{ "rankBy": "REQUEST", "limit": 15, "filters": [{ "name": "REQUEST", "properties": [{ "name": "status", "value": [500], "operator": ">=" }] }] }
```

Returns the ranked rows (name and sessions) and a short summary of the top ones; `limit` is the number of rows (default 20, max 100). One dimension per call; for "top pages by country", call it per country. With several event filters, a session counts when they happen in that order.

## view_funnel: conversion

`steps` in order, at least two. A step is:

| Step | Matches |
|---|---|
| `"/checkout"` | page view with that exact path |
| `{ "type": "LOCATION", "value": "/product/", "operator": "contains" }` | page view, partial path |
| `{ "type": "CLICK", "value": "Add to cart", "operator": "contains" }` | click on an element with that label |
| `{ "type": "INPUT", "value": "Email" }` | typing in that field |
| `{ "type": "ISSUE", "value": "click_rage" }` | an issue of that type |
| `{ "type": "order_placed" }` | a custom event (value ignored) |

```json
{ "period": "14d", "steps": ["/cart", { "type": "CLICK", "value": "Checkout", "operator": "contains" }, "/checkout/payment", { "type": "order_placed" }] }
```

Returns `stages` (count, `dropPct` from the previous step) and a summary with overall conversion. `filters` decide who is counted and take attributes only (user, device, country, metadata, duration); an event, segment or feature there is refused with `unsupported_filter`, because every event in a funnel is a step.

- Steps must happen in order within one session.
- A step that matches nothing makes every later step zero: check its label or path in a session first.

## view_user_journey: paths

Sankey of page-to-page moves, up to four steps deep.

```json
{ "startPoint": "/onboarding", "period": "7d", "filters": [{ "name": "userDeviceType", "value": ["desktop"] }] }
```

Omit `startPoint` for the most common entry pages. Returns `summary.topDestinations` (first step after the start, with sessions and share), `summary.topDropOff` (the biggest exit), plus `nodes` and `links`. Use it when the steps aren't known; once they are, build a funnel.

## view_web_vitals: speed

Six metrics: DOM Complete, TTFB, Speed Index, FCP, LCP, CLS, each with P50, P75, average and a good / medium / bad rating.

```json
{ "filters": [{ "name": "LOCATION", "value": ["/search"] }, { "name": "userDeviceType", "value": ["mobile"] }] }
```

Without a `LOCATION` filter it covers every page. At most one `LOCATION` is accepted, plus attributes; other events are refused. Compare a slow page against the site-wide numbers before calling it slow.

## list_events: event feed (no card)

Newest events first: page views, clicks, custom events, with user, session and location. Its filter names are not the session ones: read `get_available_filters { "scope": "events" }` first.

```json
{ "period": "24h", "filters": [{ "name": "purchase_completed" }], "limit": 20 }
```

- One user's events of one kind: `{ "filters": [{ "name": "$user_id", "value": ["jane@acme.com"] }, { "name": "purchase_completed" }] }`. `userId` is refused here.
- Paged with `page`; the result has the total.
- One event with all its properties (to learn what a custom event carries before filtering on it): `read_api { "endpoint": "/v2/api/<projectId>/events/<eventId>" }`, where that tool is enabled.

## list_users: user list (no card)

```json
{ "query": "acme" }
```

Identified users only; anonymous visitors are not listed. No date range: it searches all users.

## get_user: one user (no card)

```json
{ "userId": "jane@acme.com", "period": "30d" }
```

Profile (metadata, first and last seen, location) on page 1, then their activity newest first; `page` for older activity.

## list_smart_issues / get_smart_issue

Problems OpenReplay's AI found by watching replays, ranked by impact.

```json
list_smart_issues { "period": "7d", "category": "Errors", "sortBy": "impact", "limit": 5 }
get_smart_issue { "issueId": "<id>", "sessionsLimit": 3 }
```

Each example session has `issueAtMs`: pass it as `startAt` to `view_session_replay`.
