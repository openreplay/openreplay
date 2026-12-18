# Filter reference

## Names

- Top-level names come from `get_available_filters` `events` and `attributes` (plus `segments` and `features`). They match case-insensitively and by display name (`Page View` finds `LOCATION`). An unknown name is rejected with the closest names and the query is not run.
- Property names come from `eventProperties`. A property missing from the catalog is not rejected: it is matched as a string and reported in `warnings`, because custom event properties are not all listed. Check the spelling whenever a result looks empty.

## Built-in events

| Event | What it is | Useful properties |
|---|---|---|
| `LOCATION` | page view | `urlPath` (default); host and page title where the catalog lists them |
| `CLICK` | click or tap on an element | `label` (default), `selector` |
| `INPUT` | typing into a field (the value is never included) | `label` (default) |
| `REQUEST` | network call made by the page | `urlPath`, `method`, `status`, `duration` (ms) |
| `ERROR` | JavaScript exception | `name`, `message` |
| `ISSUE` | something OpenReplay flagged | value is the issue type, e.g. `click_rage` |
| custom name | an event the app sends with `track()` | its own properties |

Mobile projects have `TAP`, `SWIPE` and `CRASH` instead of `CLICK` and `ERROR`.

## Operators

| Operator | For | Notes |
|---|---|---|
| `is` | any | the default; several values mean any of them |
| `isNot` | any | none of the values |
| `contains`, `notContains` | text | case-insensitive |
| `startsWith`, `endsWith` | text | |
| `regex` | text | full regular expression |
| `isAny` | any | the field is set, whatever the value; no `value` needed |
| `isUndefined` | any | the field is empty; no `value` needed |
| `=`, `<`, `>`, `<=`, `>=` | numbers | `is` on a number becomes `=` |

Booleans: `is` with `["true"]` or `["false"]`.

## Matching rules

- Filters in the array are ANDed. Values inside one filter are ORed.
- `properties` inside one event are ANDed and apply to the same event. To say "a 500 from /api/pay", put both in one `REQUEST`.
- A bare `value` on `LOCATION`, `CLICK` or `INPUT` is matched against `urlPath` or `label` with the filter's operator.
- Session search reads event filters in array order ("then"), so `[pricing, checkout]` means pricing first.
- There is no "did not do X" filter. For sessions that reached a step and not the next one, list the sessions for the first step and check each timeline, or read the drop-off in `view_funnel`.

## Values

- Countries: full names or ISO codes, converted for you.
- `duration` (the session attribute): seconds, `[min, max]`, 0 = no bound.
- `REQUEST` `duration` and `status`: numbers, compared with `=`, `<`, `>`, `<=`, `>=`.
- Text values are sent as given; `contains` is the forgiving choice for labels, which often include icons or counts.

## Errors

| Code | Meaning | Fix |
|---|---|---|
| `unknown_filter` | the top-level name is not in this project, or belongs to the other scope (`userId` in `list_events`, `$user_id` in session search) | use one of the suggested names, or `get_available_filters` with the right `scope` |
| `unsupported_filter` | the tool can't take that kind of filter (an event in `view_funnel` `filters`, a second page in `view_web_vitals`) | move events into funnel `steps`; keep one `LOCATION` for web vitals |
| `bad_request` | the API rejected the query | check operators against value types (a number operator on text) |
| `warnings` in a result | a property was not in the catalog | check spelling; it may still be right for a custom event |
