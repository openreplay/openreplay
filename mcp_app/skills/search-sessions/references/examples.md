# Worked searches

Each line is a request as a user would put it and the arguments that answer it. All of them work on `view_recent_sessions`, and the `filters` part works unchanged on `view_chart` and `view_user_journey`. In `view_funnel` only the "Who" and "How long" rows work as `filters` (events become steps), and `view_web_vitals` takes those plus one page. Names in `<angle brackets>` are placeholders: take the real ones from `get_available_filters`.

## Who

| Request | Arguments |
|---|---|
| Jane's sessions this month | `{ "period": "30d", "filters": [{ "name": "userId", "value": ["jane@acme.com"] }] }` |
| Anyone from acme.com | `{ "period": "7d", "filters": [{ "name": "userId", "value": ["@acme.com"], "operator": "endsWith" }] }` |
| Visitors who never signed in | `{ "filters": [{ "name": "userId", "operator": "isUndefined" }] }` |
| Customers on the free plan | `{ "period": "7d", "filters": [{ "name": "<plan key>", "value": ["free"] }] }` |
| Everyone except internal staff | `{ "filters": [{ "name": "<company key>", "value": ["OpenReplay"], "operator": "isNot" }] }` |
| Users in France or Germany | `{ "filters": [{ "name": "userCountry", "value": ["France", "DE"] }] }` (names or ISO codes) |
| Safari on iPhone | `{ "filters": [{ "name": "userBrowser", "value": ["Safari"] }, { "name": "userOs", "value": ["iOS"] }] }` |
| Mobile only | `{ "filters": [{ "name": "userDeviceType", "value": ["mobile"] }] }` |
| A saved segment | `{ "filters": [{ "name": "<segment name>" }] }` |

## Where they went

| Request | Arguments |
|---|---|
| Visited pricing | `{ "filters": [{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/pricing"] }] }] }` |
| Anywhere under /settings | `{ "filters": [{ "name": "LOCATION", "value": ["/settings"], "operator": "startsWith" }] }` |
| Opened an order page | `{ "filters": [{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["^/orders/[0-9]+$"], "operator": "regex" }] }] }` |
| Saw pricing and then checkout | two LOCATION filters, one per page; the order is the order of the array |

## What they did

| Request | Arguments |
|---|---|
| Clicked "Add to cart" | `{ "filters": [{ "name": "CLICK", "value": ["Add to cart"], "operator": "contains" }] }` |
| Clicked "Delete" on the billing page | `{ "filters": [{ "name": "LOCATION", "value": ["/billing"] }, { "name": "CLICK", "value": ["Delete"], "operator": "contains" }] }` |
| Typed in the search box | `{ "filters": [{ "name": "INPUT", "value": ["Search"], "operator": "contains" }] }` |
| Rage-clicked anywhere | `{ "filters": [{ "name": "ISSUE", "value": ["click_rage"] }] }` |
| Completed a purchase (custom event) | `{ "filters": [{ "name": "purchase_completed" }] }` |
| Purchased the pro plan | `{ "filters": [{ "name": "purchase_completed", "properties": [{ "name": "plan", "value": ["pro"] }] }] }` |
| Used a tagged feature | `{ "filters": [{ "name": "<feature name>" }] }` |

## What went wrong

| Request | Arguments |
|---|---|
| Any failed API call | `{ "filters": [{ "name": "REQUEST", "properties": [{ "name": "status", "value": [400], "operator": ">=" }] }] }` |
| Server errors from one endpoint | `{ "filters": [{ "name": "REQUEST", "properties": [{ "name": "urlPath", "value": ["/api/payments"], "operator": "startsWith" }, { "name": "status", "value": [500], "operator": ">=" }] }] }` |
| Failed POSTs | `{ "filters": [{ "name": "REQUEST", "properties": [{ "name": "method", "value": ["POST"] }, { "name": "status", "value": [400], "operator": ">=" }] }] }` |
| Slow requests (over 3 s) | `{ "filters": [{ "name": "REQUEST", "properties": [{ "name": "duration", "value": [3000], "operator": ">" }] }] }` (milliseconds) |
| A JS error with this message | `{ "filters": [{ "name": "ERROR", "properties": [{ "name": "message", "value": ["Cannot read properties"], "operator": "contains" }] }] }` |
| Any JS error | `{ "filters": [{ "name": "ERROR" }] }`, or sort a plain list by `errorsCount` |
| Dead clicks or rage clicks | `{ "filters": [{ "name": "ISSUE", "value": ["dead_click", "click_rage"] }] }` |

Issue types seen in timelines: `click_rage`, `dead_click`, `bad_request`, `js_exception`, `missing_resource`, `excessive_scrolling`, `mouse_thrashing`, `slow_resource`, `slow_page_load`, `memory`, `cpu`, `crash`.

## How long

| Request | Arguments |
|---|---|
| Longer than 20 minutes | `{ "filters": [{ "name": "duration", "value": [1200] }] }` |
| Under 10 seconds (bounces) | `{ "filters": [{ "name": "duration", "value": [10], "operator": "<" }] }` |
| Between 1 and 5 minutes | `{ "filters": [{ "name": "duration", "value": [60, 300] }] }` |

`duration` is in seconds as `[min, max]`, 0 meaning no bound; one value is a minimum, or a maximum with `<` / `<=`.

## Time ranges

| Request | Arguments |
|---|---|
| Today | `{ "period": "today" }` |
| Last week | `{ "period": "7d" }` |
| On 3 March | `{ "startDate": "2026-03-03", "endDate": "2026-03-03" }` |
| Since the release on the 10th | `{ "startDate": "2026-12-10" }` |
