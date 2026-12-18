---
name: product-digest
description: Write a daily or weekly OpenReplay health report - traffic trend, top pages, page speed, errors and the issues most worth attention, each with a session to watch - or a before/after comparison around a release. Use for "how are we doing", "weekly summary", "anything unusual today", "did the release break anything", or a recurring report.
---

# Product digest

## Daily or weekly

Run these for the same range (`period: "24h"` or `"7d"`), in this order:

1. **Traffic**: `view_chart {}`. Note the total and any spike or dip.
2. **Previous range** for comparison: `view_chart` with `startDate`/`endDate` for the range just before. Report the change in percent.
3. **Top pages**: `view_chart { "rankBy": "LOCATION", "limit": 10 }`.
4. **Speed**: `view_web_vitals {}`. Anything rated medium or bad.
5. **Errors**: `view_chart { "rankBy": "jsException" }` for the top JS errors, `view_chart` with `{ "name": "ERROR" }` for the trend; failing calls with `{ "name": "REQUEST", "properties": [{ "name": "status", "value": [500], "operator": ">=" }] }` and `rankBy: "REQUEST"`.
6. **Known problems**: `list_smart_issues { "sortBy": "impact", "limit": 3 }`, if the plan has Smart Issues (the tool is listed).
7. **Backend** (if the project has logs): `view_logs { "severities": ["error", "fatal"] }` for the level counts and the top patterns.

For each of the three things most worth attention, find one session (`view_recent_sessions` with the matching filter) to watch.

## Release check

Equal ranges on each side of the release time, same filters:

```json
view_chart { "startDate": "2026-12-08", "endDate": "2026-12-09" }
view_chart { "startDate": "2026-12-10", "endDate": "2026-12-11" }
```

Compare traffic, errors (`ERROR`), failing requests, rage clicks (`ISSUE` `click_rage`) and the key funnel. A metric that moves on release day and stays moved is the finding; check the same weekday a week earlier to rule out a weekly pattern.

## Format

```
OpenReplay digest · <project> · <range>

Traffic: 12,480 sessions (+6% vs previous week)
Speed: LCP medium on /search (P75 3.1s)
Errors: 2.4% of sessions (was 1.1%), mostly /checkout on Safari

Worth attention
1. <problem> — <numbers> — watch session <id> at m:ss
2. …
3. …
```

Lead with what changed. Leave out metrics that are normal: the user can open the cards. Say which range every number covers, and when a count is too small to trust.
