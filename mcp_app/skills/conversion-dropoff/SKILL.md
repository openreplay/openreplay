---
name: conversion-dropoff
description: Find where and why users drop out of a flow (signup, onboarding, checkout, upgrade) with OpenReplay - build the funnel, find the worst step, see where those users went instead, and watch sessions of people who stopped. Use for "why don't people finish signup", "where do we lose users in checkout", "conversion dropped", or comparing conversion between segments.
---

# Conversion and drop-off

## 1. Define the steps

If the user names the flow but not its pages, find them first:

```json
view_user_journey { "startPoint": "/pricing", "period": "14d" }
```

or read one successful session (`view_recent_sessions` filtered on the final step, then `get_session_details` with `types: ["page", "click", "custom"]`) to get exact paths and button labels.

## 2. Build the funnel

```json
view_funnel {
  "period": "14d",
  "steps": ["/pricing", { "type": "CLICK", "value": "Start free trial", "operator": "contains" }, "/signup", { "type": "signup_completed" }]
}
```

- Paths are exact; use `{ "type": "LOCATION", "value": "/checkout/", "operator": "contains" }` for a family of pages.
- If a step reads 0, its path or label is wrong, and every step after it will read 0 too. Check it in a session.
- `filters` say who is counted and take attributes only (device, country, plan and other metadata, duration). A page, click or event you want to require is another step.

## 3. Find the worst step

Take the step with the largest `dropPct`, not the lowest count. Then split it:

```json
view_funnel { "steps": [<same>], "filters": [{ "name": "userDeviceType", "value": ["mobile"] }] }
view_funnel { "steps": [<same>], "filters": [{ "name": "userDeviceType", "value": ["desktop"] }] }
```

Good splits: device, browser, country, plan or other metadata, new vs returning (metadata if the app sets it). Segments and features can't split a funnel (they are refused there); compare their sessions with `view_chart` instead. A drop that exists only on one side is the lead.

## 4. Where did they go instead

```json
view_user_journey { "startPoint": "<page of the worst step>", "period": "14d" }
```

`topDropOff` is the biggest exit; `topDestinations` shows the detours (back to pricing, to help, to login).

## 5. Watch people who stopped

There is no "did step 2 but not step 3" filter. Instead:

1. `view_recent_sessions` with the last step they did reach as a filter, `limit: 20`.
2. `get_session_details` with `types: ["page", "click", "error", "issue"]` on a few; keep the ones where the next step never happens.
3. Look for what they have in common: an error, a failed request, a rage click, a long hesitation, a page they went to instead.
4. `view_session_replay` at the moment they stall.

Three to five sessions with the same pattern make a finding; one is an anecdote.

## 6. Report

- Conversion overall and at the worst step, with the range.
- Which segment is worst, with both numbers.
- What people who stop do instead, and the problems seen in their sessions, each with a session and a time.
- A next step to check the fix: the same funnel over a later range.
