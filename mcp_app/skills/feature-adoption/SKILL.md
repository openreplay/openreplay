---
name: feature-adoption
description: Measure how a feature, button or page is used with OpenReplay - how many sessions use it, whether usage is growing, which users and segments use it, what they do next, and how it looks in real sessions. Use for "is anyone using X", "who clicks the new button", "did the launch work", or "how do people use this page".
---

# Feature adoption

## 1. Pin down the feature

A feature is something a filter can match. Pick the most exact one:

| Feature is | Filter |
|---|---|
| a button or link | `{ "name": "CLICK", "value": ["Export CSV"], "operator": "contains" }` |
| a page | `{ "name": "LOCATION", "value": ["/reports"], "operator": "startsWith" }` |
| a custom event the app sends | `{ "name": "report_exported" }` |
| a tagged element (`features` in `get_available_filters`) | `{ "name": "<feature name>" }` |

Not sure what the button is called? Find a session on that page and read its clicks (`get_session_details` with `types: ["click"]`).

## 2. Usage over time

```json
view_chart { "period": "30d", "filters": [<feature filter>] }
view_chart { "period": "30d" }
```

The second call is all sessions: divide to get the share that uses the feature. For a launch, use equal ranges before and after the launch date.

## 3. Who uses it

```json
view_chart { "rankBy": "userId", "limit": 20, "filters": [<feature filter>] }
view_chart { "rankBy": "userCountry", "filters": [<feature filter>] }
```

For a segment (plan, company size, role), compare `view_chart` with the feature filter plus each metadata value. `get_user { "userId": "<top user>" }` gives the profile of a power user.

## 4. What happens around it

- Do they finish the job? A funnel from the entry point through the feature to the outcome (the feature is a step here, not a filter: funnel `filters` take attributes only):
  ```json
  view_funnel { "steps": ["/reports", { "type": "CLICK", "value": "Export CSV", "operator": "contains" }, { "type": "report_exported" }] }
  ```
- Where do they go after the feature's page: `view_user_journey { "startPoint": "/reports" }`.
- Is it confusing? Sessions with the feature and `{ "name": "ISSUE", "value": ["click_rage", "dead_click"] }`, or clicks with a long hesitation in the timeline.

## 5. Watch it

`view_recent_sessions` with the feature filter, then `get_session_details` and `view_session_replay` at the click (see the `session-replay` skill). Pick one typical use and one that went wrong.

## Report

- Sessions using it and the share of all sessions, with the trend and range.
- Who: top users and the segments that over- or under-use it.
- Whether people complete the task, and where they get stuck.
- One or two sessions to watch.

Counts are sessions. "300 sessions clicked Export" can be 40 people; the `userId` ranking tells you how many.
