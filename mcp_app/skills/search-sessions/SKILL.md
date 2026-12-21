---
name: search-sessions
description: Find OpenReplay sessions by who the user was and what they did - a user id or email, a metadata value (plan, company, role), a page URL, a click on a button, typed input, a failed request, a JS error, a custom event, device, country or duration. Use to write the `filters` argument of view_recent_sessions or any chart tool, after an unknown_filter error, or when a search comes back empty.
---

# Searching sessions

`view_recent_sessions` lists sessions. `view_chart` (trends and rankings) and `view_user_journey` take the same `filters`, so a search that works here also cuts a chart. Two cards take part of the grammar and one tool takes other names:

| Tool | Accepts in `filters` |
|---|---|
| `view_recent_sessions`, `view_chart`, `view_user_journey` | everything below |
| `view_funnel` | attributes only (user, device, country, metadata, duration). Events are steps: put them in `steps` |
| `view_web_vitals` | attributes plus at most one `LOCATION` (the page) |
| `list_events` | names from `get_available_filters { "scope": "events" }` such as `$user_id`, `$city` and events; `userId` is refused there, and `$user_id` is refused everywhere else |

A filter a tool can't take comes back as `unsupported_filter` or `unknown_filter` before anything is queried.

## First search in a project

Call `get_available_filters` once per project (add `"scope": "events"` before using `list_events`). Names are project-specific and unknown ones are rejected. The result is grouped by how a name is used:

| Group | Examples | Used as |
|---|---|---|
| `attributes` | `userId`, `userCountry`, `userBrowser`, `userDeviceType`, `duration`, metadata keys such as `plan` | top-level `name` with a `value` array |
| `events` | `LOCATION`, `CLICK`, `INPUT`, `REQUEST`, `ERROR`, `ISSUE`, custom events | top-level `name`, narrowed with `properties` |
| `eventProperties` | `urlPath`, `label`, `selector`, `status`, `method`, `duration` | `name` inside `properties` |
| `segments`, `features` | saved searches, tagged elements | `name` alone |

## Shape

```json
{ "name": "<filter>", "value": ["..."], "operator": "is", "properties": [{ "name": "<property>", "value": ["..."], "operator": "contains" }] }
```

Filters in the array must all match (AND). Values inside one filter are alternatives (OR). Operators: `is` (default), `isNot`, `contains`, `notContains`, `startsWith`, `endsWith`, `regex`, `isAny`, `isUndefined`, and for numbers `=`, `<`, `>`, `<=`, `>=`.

## The four searches people ask for most

### 1. A user, by id or email

```json
view_recent_sessions { "period": "30d", "filters": [{ "name": "userId", "value": ["jane@acme.com"] }] }
```

- The default range is 24 hours. For someone's history use `30d` or more.
- Not sure of the exact id: `list_users { "query": "jane" }` first, or `"operator": "contains"`.
- Visitors who never logged in: `{ "name": "userId", "operator": "isUndefined" }`.

### 2. A metadata value

Metadata is what the app sends with `setMetadata` (plan, company, role, tenant). Each key is an attribute; its catalog display name works too.

```json
view_recent_sessions { "period": "7d", "filters": [{ "name": "plan", "value": ["enterprise", "business"] }] }
```

If the key is rejected, the error lists the closest names: the project may call it `accountPlan` or `tier`. Sessions in the result carry a `metadata` object, so you can check what values look like before filtering on them.

### 3. A page URL

```json
view_recent_sessions { "filters": [{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/checkout"], "operator": "startsWith" }] }] }
```

- `urlPath` is the path only: no host, no query string.
- `is` for one exact page, `startsWith` for a section (`/settings`), `contains` when the path has a prefix you don't know, `regex` for ids: `"^/orders/[0-9]+$"`.
- Shorthand: `{ "name": "LOCATION", "value": ["/checkout"], "operator": "startsWith" }` does the same.

### 4. A click on a button

```json
view_recent_sessions { "filters": [{ "name": "CLICK", "properties": [{ "name": "label", "value": ["Upgrade"], "operator": "contains" }] }] }
```

- `label` is the element's visible text (or its aria-label). `contains` is safer than `is`: labels often carry icons, counts or extra words.
- Same label in several places: add the page, `{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/pricing"] }] }`, or match the element by `selector` if the catalog lists it.
- Shorthand: `{ "name": "CLICK", "value": ["Upgrade"], "operator": "contains" }`.
- Clicks that did nothing are issues, not clicks: `{ "name": "ISSUE", "value": ["click_rage", "dead_click"] }`.

## Combining

Enterprise users on mobile who opened checkout and hit a failed API call in the last week:

```json
view_recent_sessions {
  "period": "7d",
  "filters": [
    { "name": "plan", "value": ["enterprise"] },
    { "name": "userDeviceType", "value": ["mobile"] },
    { "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/checkout"], "operator": "startsWith" }] },
    { "name": "REQUEST", "properties": [{ "name": "status", "value": [400], "operator": ">=" }] }
  ]
}
```

Two properties inside one event must hold for the same event (`REQUEST` with this path and this status). Two separate filters can be met by different events in the session.

More worked requests, including errors, requests, custom events, duration and countries: `references/examples.md`. Operator and property details: `references/filters.md`.

## Time

Filters carry no time. Use `period` (`24h`, `7d`, `2w`, `3mo`, `today`, `yesterday`) or `startDate` / `endDate` (ISO dates; a bare end date includes that whole day). Sessions and events default to 24 hours, charts to 7 days. Every result reports the range it used: quote it.

## Results

- `total` is how many sessions matched; `limit` (default 10, max 50) is how many come back, newest first. A result with more carries `nextPage`: pass it as `page` with the same arguments.
- Each session has `sessionId`, user, `startedAt`, `duration`, device, location, `errorsCount`, `issueTypes`, `metadata` and a `replayUrl`. Pass `sessionId` exactly as returned.
- To pick sessions worth reading: `errorsCount > 0` or non-empty `issueTypes` first, then the longest.
- Next: `get_session_details` to read one, `view_session_replay` to watch it (see the `session-replay` skill).

## When nothing comes back

An empty result is an answer, but check it before reporting:

1. Widen the period.
2. Drop filters one at a time to find the one that excludes everything.
3. Read `warnings`: a property name that is not in the catalog is matched as a string and usually matches nothing.
4. Loosen operators: `is` to `contains` for labels and paths.

Then say what was searched and over which range.
