# Session timeline lines

`get_session_details` writes one line per event: `m:ss <kind> <detail>`.

| Line | Meaning |
|---|---|
| `page /path (load 1.2s)` | page view, with load time when measured |
| `click "Label"` | click or tap on an element with that text |
| `click "Label" (hesitated 2.5s)` | the cursor rested on the element for that long before the click |
| `input "Label"` | typing into a field; the value is never included |
| `custom name` | an event the app sent with `track()` |
| `custom name (source)` | an event from an integration (Redux, GraphQL, ...) |
| `error Name: message` | JavaScript exception |
| `error crash Name: reason` | mobile crash |
| `issue <type> <context>` | something OpenReplay flagged |
| `… ×N` | the same line N times within two seconds |

## Issue types

| Type | What it means | Usual next step |
|---|---|---|
| `click_rage` | many fast clicks on one element | the element is slow or broken: look at requests right after |
| `dead_click` | a click that changed nothing | the element looks clickable and isn't, or a handler failed |
| `bad_request` | a network call returned 4xx/5xx | check the endpoint in other sessions and backend logs |
| `js_exception` | an uncaught JavaScript error | find it in other sessions by message |
| `missing_resource` | an image, script or stylesheet failed to load | |
| `slow_resource`, `slow_page_load` | over the project's thresholds | compare with `view_web_vitals` |
| `excessive_scrolling` | scrolling back and forth, searching for something | |
| `mouse_thrashing` | erratic cursor movement, frustration | |
| `memory`, `cpu` | the tab used a lot of memory or CPU | |
| `incident` | marked by the user or the app as an incident | |

## Arguments of `get_session_details`

| Argument | Use |
|---|---|
| `from`, `to` | part of the timeline, `m:ss` or milliseconds |
| `types` | only some kinds: `page`, `click`, `input`, `error`, `issue`, `custom` |
| `limit` | lines per call, default 150, up to 300 |
| `offset` | continue a cut result: pass `nextOffset`, keep the other arguments |

`problems` always lists every error and issue in the session, whatever `from`, `to` and `types` say, so one call is enough to know where to zoom.
