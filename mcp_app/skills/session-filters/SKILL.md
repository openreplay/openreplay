---
name: session-filters
description: How to write the `filters` argument of the OpenReplay data tools (view_recent_sessions, view_chart, view_table_chart, view_user_journey, view_funnel, view_web_vitals, fetch_events), with worked examples. Use before filtering by anything beyond a user id, or after an unknown_filter error.
---

# Session filters

Every data tool takes the same `filters` array. All filters must match (AND); several values in one filter are alternatives (OR).

```json
{ "name": "<filter name>", "value": ["..."], "operator": "is", "properties": [ ... ] }
```

Names are project-specific. Read `get_available_filters` once per project: `events` and `attributes` are top-level names, `eventProperties` are names for `properties`, `segments` and `features` are used by name alone. Unknown names are rejected with the closest matches; names also match case-insensitively and by display name.

## Operators

`is` (default), `isNot`, `isAny`, `isUndefined`, `contains`, `notContains`, `startsWith`, `endsWith`, `regex`, and for numbers `=`, `<`, `>`, `<=`, `>=`.

## Attributes: who and where

| Ask | Filter |
|---|---|
| One user | `{ "name": "userId", "value": ["jane@acme.com"] }` |
| Users from France or Germany | `{ "name": "userCountry", "value": ["France", "Germany"] }` (names or ISO codes) |
| Chrome on mobile | `{ "name": "userBrowser", "value": ["Chrome"] }`, `{ "name": "userDeviceType", "value": ["mobile"] }` |
| Anonymous visitors | `{ "name": "userId", "operator": "isUndefined" }` |
| Metadata `plan` is free | `{ "name": "plan", "value": ["free"] }` (the display name works; the catalog shows the real key) |
| Longer than 20 minutes | `{ "name": "duration", "value": [1200] }` |
| Shorter than 5 minutes | `{ "name": "duration", "value": [0, 300] }` |
| Between 1 and 5 minutes | `{ "name": "duration", "value": [60, 300] }` |

`duration` is in seconds, `[min, max]`, with 0 for no bound.

## Events: what happened in the session

An event is narrowed through `properties`.

| Ask | Filter |
|---|---|
| Visited the signup page | `{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/signup"], "operator": "contains" }] }` |
| Clicked "Subscribe" | `{ "name": "CLICK", "properties": [{ "name": "label", "value": ["Subscribe"] }] }` |
| Typed in the search box | `{ "name": "INPUT", "properties": [{ "name": "label", "value": ["Search"], "operator": "contains" }] }` |
| Any failed API call | `{ "name": "REQUEST", "properties": [{ "name": "status", "value": [400], "operator": ">=" }] }` |
| Failed calls to one endpoint | `{ "name": "REQUEST", "properties": [{ "name": "urlPath", "value": ["/api/users"] }, { "name": "status", "value": [400], "operator": ">=" }] }` |
| A custom event happened | `{ "name": "purchase_completed" }` |
| Custom event with a property | `{ "name": "purchase_completed", "properties": [{ "name": "plan", "value": ["pro"] }] }` |

Shorthand: `LOCATION`, `CLICK` and `INPUT` accept a bare `value`, matched against `urlPath` or `label`.

A property that is not in the catalog only produces a `warnings` entry: custom event properties are not all listed. Check the spelling when the result looks empty.

## Combining

Mobile users from France who reached checkout and hit a failed request:

```json
[
  { "name": "userDeviceType", "value": ["mobile"] },
  { "name": "userCountry", "value": ["France"] },
  { "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/checkout"], "operator": "contains" }] },
  { "name": "REQUEST", "properties": [{ "name": "status", "value": [400], "operator": ">=" }] }
]
```

## Time

Filters do not carry time. Use `period` (`"24h"`, `"7d"`, `"2w"`, `"3mo"`, `"today"`, `"yesterday"`) or `startDate` / `endDate`. Sessions and events default to the last 24 hours, analytics to 7 days; every result reports the range it used.

## When nothing comes back

An empty result is valid. Before reporting it: widen the period, then drop filters one at a time to find the one that excludes everything, and check `warnings`.
