## 20.0.2

- sorting or reversing a long list no longer blocks the page: the default DOM core spent time quadratic to the number of children (about 300 ms for 5,000 rows, now about 10 ms)
- removed same-origin iframes are released from memory: the console and exception modules kept every one of them, also after `stop()` (with `nextObserver: false` they are released on `stop()`). Errors and rejections inside iframes are recorded from the first start, not only after a restart
- `console` methods and `attachShadow` wrapped by another library stay wrapped when the tracker starts, stops or restarts
- a start the server refuses (403 for a visitor outside the capture rate, 5xx...) no longer leaves the tracker stuck: `start()` can be called again, a cold start stops buffering, and network requests of the page no longer pile up in memory. A conditional cold start whose request fails no longer goes on buffering or raises an unhandled rejection in the page
- recording survives an outage: when uploads kept failing past the quick retries (`connAttemptCount` / `connAttemptGap`, about 14 s by default) the tracker stopped until the next page load. Now it goes on recording and tries again every few seconds to a minute, or as soon as the browser is back online, and then sends what waited, in order. Past 10 MB of unsent data that is dropped, and recording continues from a full snapshot once the ingest answers. A running recording that has to restart meanwhile (expired token) is tried again too
- pages with the tracker can use the browser's back-forward cache again: the open `BroadcastChannel` made Chrome evict them, so Back was a full page load. A page restored from the cache continues its session from a new snapshot (with `forceSingleTab` it went on without one, and the replay showed the page visited in between)
- cross-domain iframes (the page and its frames both need this version; older ones keep working as before):
  - a frame joins the session of the page on its first start; it asked for a session of its own, which showed up as an extra session, and with a capture rate below 100% the frame could stay out of the recording
  - frames are recorded however late the tracker of the page starts (it gave up after about 28 s), and after more than 127 frame loads on one page (ids of removed frames were never freed)
  - cross-domain frames inside different frames no longer share node ids; frames in shadow roots and inside same-origin iframes are recorded
  - a frame that was starting while the page's tracker restarted attaches to the right `<iframe>`; a failed start request of a frame is tried again
  - sandboxed frames and browsers that block third-party storage: the tracker keeps its state in memory instead of throwing into the app inside the frame
  - a click is recorded once and at the right place on heatmaps; a frame that moves on to a page without the tracker shows as empty instead of its last page

## 20.0.1

- `start({ sessionHash })` (and the deprecated `sessionToken` option) started a new session in a tab that had no session of its own, because the hash didn't carry the tracker version a session is tied to; the hash now carries it, and a hash from another tracker version (or from a tracker before 20.0.1 or 19.2.1) still starts a new session. Older trackers read the new hash as before (#5395)

## 20.0.0

- recording batches and canvas frames can be paused while an Assist agent watches the session (tracker-assist 11.0.25 `singleStream` option); the session stays open on the backend and recording continues from a full snapshot afterwards
- `randomizeMaskLength` option: masked text shows a random number of stars, from none to one per hidden character (spaces kept), and masked inputs drop up to a third, so the stars no longer show the length of what they hide. The count depends only on the length and a random key kept in `localStorage` (cleared by `discard()`), so repeats show the same stars and can't be pooled into the real length. `<select>` values and their options keep exact lengths, so the chosen option still shows
- user ids from `setUserID()` / `identify()`, `start({ userID })` and `analytics.identify()` are sent with each `/` replaced by `_`
- analytics: `track(..., { send_immediately: true })` events reach the backend (they were posted in a shape it ignores); `analytics.reset()` no longer stops sending until the next tracker start; a batch rejected for an expired session token and `send_immediately` events tracked while the tracker is stopped are sent after the next start instead of dropped, in the order they were first sent
- analytics: `people.appendValues()`, `.appendUniqueValues()`, `.append()` and `.union()` are deprecated and will be removed in a future version; the backend never stored list properties, so these calls were dropped. They now call `setProperties(key, value)`, which overwrites the property, and log a deprecation warning once per method; called without a value they do nothing
- conditional recording (`coldStart(opts, true)`): conditions saved in the current dashboard (clicks, page views, network requests, errors and custom events with their properties, session duration) are matched; the tracker only read the previous filter format, so none triggered. Session filters must match for the rest of their set to count: country, city, state, OS, browser, device and device type (from the start request), browser version (from the user agent), UTM source, medium and campaign and referrer (from the landing page), revision id, and user id (checked when the rest of the set matches, so a later `setUserID()` counts). A set of only session filters records a matching session from the start. A set with a filter or property the tracker can't check (issues, ...) is not used, and the debug log says which (it recorded on the set's other filters). The dashboard's operators are supported (regex, `!=`, dates, boolean and list checks, request duration ranges; regex runs only in shapes that stay fast on the visitor's page: no quantified group like `(a|aa)+`, no backreference, at most two quantifiers that leave a choice (`?`, `*`, `+`, `{m,n}`), otherwise its condition is skipped; a value over 300 characters doesn't match a regex); a custom event named like a built-in one (`CLICK`) is matched as a custom event; UTM parameters are read from the landing URL even when the app removes them; a duration or session-only condition starts recording only once the buffer has started. Click, error and duration conditions keep working after the first 30 s of buffering, and negated operators no longer trigger when only one of the compared fields differs
- `stop()` sends what was recorded since the last commit (an `event()` right before `stop()` was dropped); a batch the worker can't take is dropped and recording restarts (it stopped for good)
- crossdomain: `stop()` on the parent stops the trackers in its cross-origin iframes (only `discard()` reached them), and they start again and re-attach when the parent starts again, also after several stops and starts in a row; their constructed stylesheets, document `adoptedStyleSheets` and fonts no longer land in the parent page
- privacy: `<object data>` URLs and `image-set()` URLs (also around comments and escapes) in inline styles of masked and hidden elements are not recorded; resource timing URLs are masked like the same request's network record (`token`, `api_key`, `auth`, session ids... query parameters) and like page URLs, unless `resourceNameSanitizer` is set
- DOM: hidden elements keep their placeholder size when the page changes their style; shadow roots attached later inside same-origin iframes are recorded; stylesheets fetched for inlining resolve relative `url()`s against the stylesheet, not the page
- web animations started after a restart (an Assist agent joining), or running through it, are reported for the right element; canvases no longer get a second observer per restart; per-text-node throttle state is released
- a tag selector the browser can't parse is dropped instead of throwing into the page every 500 ms
- cross-origin resource timings without `Timing-Allow-Origin` no longer report a negative queueing time and an absolute download time
- console: passing `console.assert()` calls are not recorded; a value without a prototype (`Object.create(null)`) no longer drops the whole message
- inputs: `url`, `datetime-local`, `month`, `week` and `color` fields are recorded; the date-like ones follow `obscureInputDates`
- batches are encoded ~3.5x faster in the worker (short ASCII strings written directly, others via `TextEncoder.encodeInto` into the batch buffer, bitwise varints); payloads are byte-identical to v19
- crossdomain: a child frame's DOM observer is disconnected on `stop()`; a restart no longer leaves two observers running
- `coldStart()` after `stop()` no longer uploads what the stopped cold start buffered
- crossdomain: `parentDomain` takes a list of origins; the iframe talks to the listed one that embeds it
- privacy: masking and URL sanitization updates (inputs, selections, click labels, canvases, error stacks, shadow roots, iframes)
- crossdomain: a child iframe is recorded with the masking its `<iframe>` has on the parent page (needs this version in the child page too)
- masked elements: click labels use the element's selector; under `privateMode`, background images in inline styles and SVG images of masked elements are not replayed
- `app.getSanitizedTitle()`: the page title as recorded (`privateMode` / `urls.titleSanitizer` applied)
- addition of scrollmap related messages
- new DOM core, on by default (`nextObserver: false` switches back to the previous one): tracks node liveness structurally (no id map, no node maintainer), uses one MutationObserver for the page, iframes and shadow roots, and computes sibling indexes without recursion; same recording format. Without an explicit `nextObserver` the tracker logs a console warning about the new default
- WebGL canvases are recorded more reliably (were blank frames): contexts are noted when created and a frame is captured right after the page draws; idle WebGL canvases no longer resend frames. Contexts created before the tracker was constructed, or with `preserveDrawingBuffer`, keep the timer capture
- attribute string dictionary hits no longer re-insert into the LRU map on every lookup (~4µs → ~30ns per attribute)
- privacy: selection text inside masked content, a password field switched to `type=text`, and the content of an iframe or shadow root under a masked host or ancestor are no longer recorded in plain; a hidden iframe's document or hidden host's shadow root is no longer recorded at all, also when masked or hidden later through `resanitize()`; `data-openreplay-hidden`/`-masked` on `<html>` applies to the whole page (was ignored)
- privacy: attributes that can hold page text (`title`, `alt`, `placeholder`, `label`, `aria-label` and similar, `<option>`/button `value`, iframe `srcdoc`) are masked on masked and hidden nodes, also when changed or masked later; `data-*` and `<li>`/`<meter>`/`<progress>` values are masked too, except under the `privateMode` default since styles often select or draw on them: there only `data-openreplay-obscured`/`-masked`, a `domSanitizer` mask (also on a shadow or same-origin iframe host above) or a hidden node masks them, and `resanitize()` re-sends them when such a mask comes or goes. In `privateMode`, `alt`/`placeholder` inside `data-openreplay-unmask` are no longer starred, and `data-openreplay-unmask` no longer lifts a `domSanitizer` mask above it or the mask of a same-origin iframe's host
- `replaceHashSymbol` no longer resends the page location on every tick
- JS errors and rejections from same-origin iframes are recorded (were dropped / sent as `{}`), their console logs are recorded again after a stop/start
- font sources with relative `url()` are resolved against the page, web vitals aren't duplicated after a restart
- in-memory CSS scan (`scanInMemoryCSS`) no longer re-sends every rule; inlined CSS keeps `@layer`/`@import` statements
- canvases inside shadow roots and iframes keep recording; frames pending when a canvas is removed are sent
- commits keep flowing in background tabs; pending messages are flushed before unload
- crossdomain: child mouse events are no longer sent twice, idle frames don't post empty batches, large child batches can't overflow the stack
- network: removed the `useProxy` option, the legacy fetch/XHR patching and the axios spy; axios (0.x and 1.x, XHR and fetch adapters) is captured by the network proxy with no setup. `axiosInstances` is only needed for instances with a custom adapter (native HTTP bridge, mock, `env.fetch`) and no longer records requests twice or sends the session token header twice
- network (network-proxy 1.2.8): with `sessionTokenHeader`, `fetch(request, { signal })` / `fetch(request, {})` no longer drops the request's own headers (e.g. `Authorization`); textual bodies of `Request` inputs (json/text/xml/urlencoded/graphql), `+json`/xml/untyped responses and chunked responses are recorded (text bodies up to 1MB); streaming (`event-stream`, NDJSON, `x-mixed-replace`) and binary responses aren't copied, binary ones are sized by `content-length`; a reused XHR is recorded once per request; axios `baseURL` is resolved for axios < 0.27
- network (network-proxy 1.2.9): sensitive fields (`password`, `token`, …) of url-encoded, `FormData` and `URLSearchParams` request bodies and url-encoded responses are masked; the session token header is recorded only on requests it was sent with (not on `tokenUrlMatcher`-excluded urls or beacons), and fetch no longer adds it to the app's own headers object, which leaked it to excluded urls reusing that object
- network (network-proxy 1.3.2): without `capturePayload` (or in `privateMode`) bodies are no longer read only to be dropped (network capture CPU on large responses down ~65%), response sizes stay the same; fetch network errors are recorded with status 0; XHR and beacon urls are recorded absolute; GraphQL responses keep their HTTP status and only a non-empty `errors` array marks them 400; nested and camelCase sensitive fields and `*token` headers are masked; url-encoded bodies keep their `&`; XHR keeps working with pace.js, Sentry, vConsole-style proxies, another copy of the network proxy (the Spot extension) and subclasses with `#private` fields, and is recorded through them
- mouse: clicks inside same-origin iframes are recorded (were dropped; same for finished web animations of elements there), `data-*` selectors are used only when unique, class uniqueness isn't cached forever, thrashing detection resets after idle
- sanitizer levels of removed nodes are dropped; stylesheet and font maps no longer retain detached iframe documents
- worker: a quick stop/start can't null the new sender or reset the new session's status, and a start during the 30-minute-hidden restart no longer restarts a tracker that was stopped meanwhile

## 19.2.0

- `captureSanitizer` option: a synchronous callback that gets attributes, resource URLs, CSS, fonts and inlined SVG sprites after the built-in masking and can rewrite or drop each value; canvas and cross-domain iframe capture are off while it is set
- crossdomain: a parent's `discard()` discards the trackers in its cross-origin iframes as well (the iframes need this version too)
- `discard()` (also on the singleton): stops recording for the page without sending buffered data, aborts canvas uploads and analytics requests in flight and clears the tracker's stored session and device keys (`stop()` still flushes)
- `stop()` or `discard()` called from a start callback cancels that start (it went on to record)
- SVG sprites: a sprite file is fetched once and shared by every `<use>` pointing at it (others waited on a 100 ms poll); a `<use>` with both `href` and `xlink:href` records `href`, as browsers render it; a hidden `<use>` gets no copy of its symbol
- CSS: `deleteRule()` and `replaceSync()` are recorded after the browser applies them, so a call it rejects is not recorded; constructed stylesheet source text that can't be split into rules reliably falls back to the browser's serialization

## 19.1.3

- privacy: text typed into a React-controlled `<textarea value>` and text a `<textarea>` starts with (a saved draft) were sent unmasked as page text, since React rewrites the textarea's text node on every keystroke; a textarea's text node is no longer recorded, its value is replayed with input masking like `<input>`
- `docs/usage.md` and `docs/api.md` ship with the package (short setup guide and API reference for AI agents), exported as `@openreplay/tracker/docs/*`
- `network` option accepts a partial object in TypeScript (`network: { capturePayload: true }` failed to compile: the app-level type required every field)

## 19.1.2

- Assist: web animations stopped being recorded once an agent joined (Assist restarts tracking, and the stop restored the original `Element.prototype.animate` for good), so Ionic modals, popovers, select and datetime overlays stayed invisible for the agent; animations that already finished with `fill: forwards/both` when tracking (re)starts are recorded too, including inside shadow roots (#5105)
- DOM: nodes slotted into scoped Stencil components (Ionic `ion-input`, `ion-textarea`, `ion-searchbar`, ...) were recorded under the component host instead of the element they sit in, because Stencil redefines `parentNode`/`nextSibling` on them; replays and Assist showed a broken layout (#5105)
- constructed stylesheets: rules whose browser serialization drops a `var()` shorthand followed by one of its longhands (`background: var(--background); background-clip: padding-box`, e.g. Ionic FAB buttons) are sent with their source text (#5105)

## 19.1.1

- shadow DOM: a shadow host removed and inserted again (cached route views, Ionic inline modals and popovers moved to `ion-app` when presented) was replayed with an empty shadow root, which hid its content (#5105)

## 19.1.0

- shadow DOM: slotted web components rendered after the tracker started (Ionic/Stencil pages, lazy-loaded components) no longer stop the page recording; a `slotchange` unbound `<html>` and every later change outside shadow roots was dropped silently, so replays and Assist stayed on the first page (fixes #5105)
- `adoptedStyleSheets.push()` / `splice()` / index writes are recorded (only assignment was), so Stencil/Ionic components first used after start keep their styles

## 19.0.7

- canvas: snapshots are encoded in a dedicated worker (`createImageBitmap` + `OffscreenCanvas.convertToBlob`) instead of `toBlob` on the main thread, which removes periodic frame drops on Safari/iOS WebGL pages (fixes #5119); frames are packed and uploaded from the worker too
- canvas: browsers without a WebP encoder (Safari/iOS) send JPEG instead of silently falling back to PNG; transparent areas are painted with the background color behind the canvas
- canvas: on the main-thread fallback, canvases whose capture blocks for more than 16ms are captured less often; no capture while the tab is hidden
- canvas: `fixedCanvasScaling` no longer stops capturing a canvas when the helper canvas has no 2d context; tainted (cross-origin) canvases stop capturing instead of throwing on every tick; empty canvases are skipped until they get a size; canvases that never became visible no longer start recording after `stop()`
- lifecycle: `stop()` cancels a pending `start()` — a start response arriving after `stop()` no longer activates the tracker, the start resolves `{ success: false, reason: 'canceled' }`; worker 401 recovery, commit-error retry, cross-tab reset, bfcache restore and cold-start cycles no longer bring a stopped tracker back

## 19.0.6

- crossdomain: the parent page answers child iframes only with `crossdomain.enabled` (as documented); new `crossdomain.childDomains` limits which child origins can join; replies go to the child's origin instead of `*`; a child accepts commands only from its parent window, and only from `parentDomain` when set

## 19.0.5

- sanitize masked content in attributes and selected text (#5099 by [@josh08h](https://github.com/josh08h))

## 19.0.4

- flush pending messages in forceFlushBatch, add flushInterval (#5082 by [@josh08h](https://github.com/josh08h))

## 19.0.3

- images keep their `src`/`srcset` in replay before they load (lazy images no longer collapse layouts, e.g. `sizes="auto"` sliders), `<picture>` `<source srcset>` is recorded, masked images no longer leak real URLs on `src`/`srcset` changes or runtime masking (fixes #5062)

## 19.0.2

- keep people actions in order when squashing a batch (by [@RaphaelFakhri](https://github.com/RaphaelFakhri) #5046)

## 19.0.1

- fix squashing order for analytics batcher to prevent dropping original values by "set_once" actions (by [@samrah-rup](https://github.com/sarmah-rup) fixes #4941)

## 19.0.0

- click rage, dead click, CPU and memory issue detection moved from the backend into the tracker worker; detected issues are sent as issue messages with correct message indexes (#4861)
- full type definitions for every entry point (`@openreplay/tracker`, `/class`, `/cjs`), checked on publish with `attw`
- handle the root `<html>` element being replaced during recording (re-announces the document instead of losing the tree)
- pages that override core DOM getters (Prototype.js, MooTools, some polyfills) no longer corrupt recording: the tracker reads native `parentNode`/`previousSibling`/`nextSibling`/`firstChild` from a pristine iframe, only when the page's getters are patched
- `data-openreplay-unmask` in `privateMode` now works on regular elements and applies to the whole subtree, including shadow roots of an unmasked host (before, it was overridden by the parent's default masking)
- `privateMode` no longer downgrades hidden elements to obscured: `data-openreplay-hidden`, `htmlmasked` and `domSanitizer` → Hidden are respected
- referrer is passed through `urls.urlSanitizer` (default one masks `token`, `jwt`, `password` …) in the start request and in page location messages; wiped in `privateMode`. Before, e.g. `?token=abc` in the referrer was sent as is, and after an SPA navigation the previous raw URL became the next referrer
- messages recorded before the server confirms the session are no longer dropped when the protocol version is applied
- the first (visual) batch never exceeds `beaconSizeLimit`; when it would, player and asset parts go out as separate batches
- at most one batch in flight after unload flush started; a 401 no longer re-sends the queue with the rejected token; a retry firing after `clean()` no longer loops forever
- errors in deferred commits are caught and handled like immediate ones (stop + restart) instead of surfacing as uncaught page errors
- shadow root observers are disconnected on stop and when their host is removed or re-observed (previously leaked after restarts, cold start, Assist, bfcache)
- node maintainer (detached node cleanup) only runs while recording
- string dictionary is capped (LRU, 100k entries / 20M chars) so long sessions don't grow tracker memory without bound; keys stay unique even with >10k new strings in one millisecond
- crossdomain iframes: 8,388,608 node ids per frame (was 4,194,304); a frame that runs out of ids stops itself instead of corrupting a sibling frame's tree — the top page is not affected
- fixed invalid UTF-8 for lone surrogates in the fallback text encoder
- visited URL conditions match against the pathname: `is /checkout` matches `https://site.com/checkout?step=2`; `is`/`isNot` are now exact matches (were substring), numbers compare numerically; a `=` status-code condition no longer throws during cold start
- tag selectors like `#id.class`, `[data-x='v']`, `[data-x=v]`, chained attributes, and several tags sharing the same id/class now match
- session reset between tabs works again (the broadcast was filtered out by other tabs)
- `session.reset()` clears the in-memory token; `getSessionHash()` returns undefined instead of `"1&null"` without a token
- fonts: descriptors (weight, style …) are recorded again; creating a `FontFace` inside a not-yet-tracked iframe no longer throws in page code
- FPS no longer stuck at 0 when `requestAnimationFrame` runs synchronously
- console: correct level when console methods are wrapped by other tools (Sentry etc.); objects keep 10 keys (was 9)
- JS errors: message no longer cut at the second colon (`TypeError: a: b`)
- page load timings not reached yet are sent as 0 instead of a large negative number
- input labels are limited to 100 chars on every path
- `generateRandomId` fallback (no `crypto`) returns the requested length
- UTC offset for half-hour zones (IST was `UTC+06:30`, now `UTC+05:30`)
- `union()` / `appendUniqueValues` always sends (was a no-op after page reload) and sends a single event (was two)
- `people.reset()` clears the stored user id, so a reload doesn't restore a logged-out user
- falsy property values (`0`, `''`) are accepted and handled by set / setOnce / unset
- `setPropertiesOnce` can't overwrite reserved keys (`os`, `user_id`, …)
- search engine detection matches host labels (`tasks.io` is no longer "ask")
- `sendImmediately` without a token keeps the event instead of dropping it; repeated append events are no longer merged into one
- user id kept when people events are squashed in a batch (#4879); corrupt stored JSON no longer breaks startup
- test suite reviewed: removed trivial/always-passing tests, fixed ones that encoded bugs, added ~200 tests (input recording, observer commits/resanitize, shadow observers, gzip/keepalive transport, encoder); line coverage 48% → 61%
- global types replaced with `globalThis`

## 18.1.5

- improve click labels and selectors computation

## 18.1.4

- fix commits stopping for the rest of the session after a single failed commit:
  the shared requestIdleCb scheduler left its running flag set when a task threw
  or rejected, so nothing reached the worker again (#4836)
- guarantee every batch leaves with its BatchMetadata first: rebuild the header
  if one is missing, and recover the real seam if a visual split is off, instead
  of handing ingestion a body it silently drops (#4836)
- report malformed batches on the console, and walk every batch fully under
  __local_debug
- gzip batches in the worker instead of round-tripping them through the main
  thread: `CompressionStream` is available in workers, so the hop only added
  latency and a way to reorder batches
- send batches strictly FIFO, one in flight at a time. Closing/unload batches now
  skip compression without skipping the queue, so a large first batch can no
  longer be overtaken while it compresses — ingestion appends in arrival order, so
  an overtaken DOM snapshot landed after the mutations needing it and broke replay
- drain the queue oldest-first on unload, abandoning an unfinished compression so
  those bytes still go out ahead of what is behind them

## 18.1.3

- fix for vizual batch recording preventing null split emits

## 18.1.2

- pass proto version in tab communication to prevent session break off

## 18.1.1

- improve native dialog support

## 18.1.0

- restart or resume the session when a page is restored from back-forward cache (bfcache)
- mask every email in a text node, not only nodes that are a single email
- keep analytics events on failed send and flush them when the tab is hidden
- fix potential crash when removing an attribute from an svg element
- prune throttling maps to avoid slow memory growth on long sessions
- fix leaked interval when multiple duration-based conditions are used
- fix image mutations being skipped after an untracked node
- fix in-memory css scan skipping remaining stylesheets after one hits its check limit
- restore original console methods when the tracker stops
- correctly detect Windows 11 version
- fix sprite icon cache mixing icons across sprite files and recovering after a failed fetch
- preserve protocol version token on first render of the page

## 18.0.17

- revisiting node maintainer class (should be slightly better performance now)

## 18.0.16

- keep values for radio and checkbox inputs

## 18.0.15

- small fixes towards vizual batch consistency

## 18.0.14

- support dynamic sanitization changes through `resanitize()` method
- improvements towards short sessions capture

## 18.0.13

- prevent skipping over previously recorded nodes

## 18.0.12

- work on iframe stability
- wrapper for stylesheets to skip unavailable ones (CSP or other loading issues)

## 18.0.11

- improvememts for performance module to prevent endless loops

## 18.0.10

- new network library version, fixes graphql headers cheks

## 18.0.9

- rollback batch mixing

## 18.0.8

- new combined batches for asset and player messages (type visual) for better handling of short sessions
- auto request new session on tracker version change

## 18.0.7

- cancel queued attribute messages on tracker restart

## 18.0.6

- keepalive requests will not have live budget counter to prevent overflowing of 64kb quota
- split batch writer into separate streams

## 18.0.5

- fix batchwriter on borderline-overflowing batches

## 18.0.4

- fix bufferDiff on default starts (now will be 0)

## 18.0.3

- bump network proxy to 1.2.3 (fixes issues with gql request parsing)

## 18.0.2

- this update pulls fixes from previous version (17.2.9)

## 18.0.1

- preserve per-message timestamps in protocol v2 batches (separate for each assets/devtools/analytics) to prevent overwriting ts per batch

## 18.0.0

- introduce batch splitting (assets and analytics data are sent separately for faster backend processing times)

## 17.2.7-17.2.9

- fixes directed towards child iframe stability
- fixes for libraries that use emotion-js (i.e MUI)

## 17.2.6

- improvements for crossdomain iframe communication and token reassignment

## 17.2.5

- check elements to be connected to tree in webAnimation listener

## 17.2.4

- fixes for sdk batcher to prevent empty fetches (or token resets)

## 17.2.3

- allow `customAttributes` option to define a list of custom html attributes for tracking in click and input events

## 17.2.2

- improve unauth detection for sdk

## 17.2.0

- remove fflate in favor of native compression streams
- refactor canvas module to use custom frame format

## 17.1.6

- canvas module refactoring to add batching, max concurrent requests limit, memory clearing on stop

## 17.1.5

- reexport analytics in singleton impl
- add webanimations fix (https://github.com/openreplay/openreplay/pull/4186)[#4186] @cdemi

## 17.1.4

- reexport sdk methods on top level
- send "changetab" message on tracker start immediately

## 17.1.3

- add hashrouter replacer (to ommit hash symbol -- tracker side fix)
```js
urls: {
  // https://site.com/#/path -> https://site.com/path
  replaceHashSymbol: true,
},
```

## 17.1.2

- added referrer field for start req (defaults to document.referrer)

## 17.1.1

- fix type reexport for analytics.categories

## 17.1.0

- adds analytics package to the tracker to enable user & event tracking
```js
tracker.analytics.identify('test_user', { email: 'test@test.com', name: 'Openreplino' })
tracker.analytics.people.setProperties({ plan: 'pro', signupDate: '2024-01-01' })
tracker.analytics.track('button_clicked', { buttonName: 'signup' })
tracker.analytics.events.setProperty('last_page', 'homepage')
```
- improvements around old chrome tabs retaining frozen state

## 17.0.1

- fix sessionHash parsing issue (and clarify & symbols usage in code)

## 17.0.0

- use `InlineCssMode.Inline` by default if testing in localhost and option is not set explicitly (to preserve css files)
- feature flags and user testing functionality is *REMOVED*
- support for Long Animation Task API tracking
- support for timing information in resource tracking
- Ionic and Web Component compatibility improvements:
  - better support for `<slot>` components
  - initial support for web animation API  (end frame state for now)
- add incident events for
```js
import { tracker } from '@openreplay/tracker'

// call incident function and pass label, startTime, and endTime (label and endTime are optional)
tracker.incident({ label: 'incident', startTime: Date.now() })
```
- fixes and improvements for connection quality tracking (which was not working previously)
- big fixes for cross origin iframe tracking

## 16.4.10

- bump networkproxy version to prevent parsing binary responses

## 16.4.9

- fix for fflags request call

## 16.4.8

- fixup for session token storage issue

## 16.4.6

- Moving 15.3.0 change (resource sanitizer) to current ver

## 16.4.5

- small bugfix for network

## 16.4.4

- fixing network duplication
- new `urls` field for constructor to sanitize recorded page urls and titles

## 16.4.3

- fixing token parser

## 16.4.2

- fixing for multitab capture on different project ids
- CSS.escape around sprite parsing

## 16.4.0

- improve CSS selector generation speed (drop findr library in favor of custom solution)
- improve urgent flushing on page close event

## 16.3.0

- optional dynamic css scanning for better emotionjs support
- improve CSS selector generation speed (drop findr library in favor of custom solution)

```ts
new Tracker({
  css: cssScanOptions
})

interface cssScanOptions {
  /** turn this on if you have issues with emotionjs created styles */
  scanInMemoryCSS?: boolean
  /** how often to scan tracked stylesheets (with "empty" rules) */
  checkCssInterval?: number
  /**
  Useful for cases where you expect limited amount of mutations

  i.e when sheets are hydrated on client after initial render.

  if you want to observe for x seconds, do (x*1000)/checkCssInterval = checkLimit

  applied to each stylesheet individually.
  */
  checkLimit?: number
}
```

## 16.2.1

- easier inliner options:
```ts
inlineCss: InlineCssMode

enum InlineCssMode {
  /** default behavior -- will parse and cache the css file on backend */
  Disabled = 0,
  /** will attempt to record the linked css file as AdoptedStyleSheet object */
  Inline = 1,
  /** will fetch the file, then simulated AdoptedStyleSheets behavior programmaticaly for the replay */
  InlineFetched = 2,
  /** will fetch the file, then save it as plain css inside <style> node */
  PlainFetched = 3,
}
```

## 16.2.0

- css batching and inlining via (!plain mode will cause fake text nodes in style tags occupying 99*10^6 id space, can conflict with crossdomain iframes!)

```ts
{
  inlineRemoteCss: boolean
  inlinerOptions?: {
    forceFetch?: boolean,
    forcePlain?: boolean,
  }
}
```

## 16.1.4

- bump proxy version to .3

## 16.1.3

- same as previous, more strict checks for body obj

## 16.1.2

- bump networkProxy version (prevent reusage of body streams, fix for sanitizer network body checks)

## 16.1.1

- fixing debug logs from 16.1.0

## 16.1.0

- new `privateMode` option to hide all possible data from tracking
- update `networkProxy` to 1.1.0 (auto sanitizer for sensitive parameters in network requests)
- reduced the frequency of performance tracker calls
- reduced the number of events when the user is idle

## 16.0.3

- better handling for local svg spritemaps

## 16.0.2

- fix attributeSender key generation to prevent calling native methods on objects

## 16.0.1

- drop computing ts digits
- drop logLevel for "! node is already observed" message (not critical)
- prevent crashes on buffer upload if msg value is wrapped in proxy via other frameworks
- add support for singleton (moved from 15.x.x)

## 16.0.0

- **[breaking]** new string dictionary message format

## 15.1.0

- move domparser for sprites under observer code for better SSR support
- introduce singleton approach for tracker
```js
import { tracker } from '@openreplay/tracker'

// configure it once
tracker.configure({ ...options })

// use it anywhere
// .../main/app.tsx
import { tracker } from '@openreplay/tracker'
tracker.start()
```

## 15.0.7

- fix for svg sprite handling

## 15.0.6

- fix for batch sending to prevent proxy wrappers

## 15.0.5

- update medv/finder to 4.0.2 for better support of css-in-js libs
- fixes for single tab recording
- add option to disable network completely `{ network: { disabled: true } }`
- fix for batching during offline recording syncs

## 15.0.4

- support for spritemaps (svg with `use` tags)
- improvements for missing resources tracking

## 15.0.3

- fixing `failuresOnly` option for network

## 15.0.2

- fixing crossdomain access check

## 15.0.1

- update dependencies
- fix for cjs build process

## 15.0.0

- new webvitals messages source (new msg type)
- new structure for string dictionary (new msg type)

## 14.0.14

- more improvements for crossdomain iframe tracking

## 14.0.13

- fixes for restart logic
- fixed top context check in case of crossdomain placement
- fixed crossdomain restart logic (when triggered via assist)
- keep allowstart option on manual stop

## 14.0.11 & .12

- fix for node maintainer stability around `#document` nodes (mainly iframes field)

## 14.0.10

- adjust timestamps for messages from tracker instances inside child iframes (if they were loaded later)
- restart child trackers if parent tracker is restarted
- fixes for general stability of crossdomain iframe tracking
- refactored usage of memory for everything regarding dom nodes to prevent possible memory leaks (i.e switched Map/Set to WeakMap/WeakSet where possible)
- introduced configurable Maintainer to drop nodes that are not in the dom anymore from memory;

```
interface MaintainerOptions {
    /**
    * Run cleanup each X ms
    *
    * @default 30 * 1000
    * */
  interval: number
    /**
    * Maintainer checks nodes in small batches over 50ms timeouts
    *
    * @default 2500
    * */
  batchSize: number
    /**
    * @default true
    * */
  enabled: boolean
}

new Tracker({
    ...yourOptions,
    nodes: {
        maintainer: {
            interval: 60 * 1000,
            batchSize: 2500,
            enabled: true
        }
    }
})
```

- added `startCallback` option callback to tracker.start options (returns `{ success: false, reason: string } | { success: true, sessionToken, userUUID, sessionID }`)

## 14.0.9

- more stable crossdomain iframe tracking (refactored child/parent process discovery)
- checks for bad start error

## 14.0.8

- use separate library to handle network requests ([@openreplay/network-proxy](https://www.npmjs.com/package/@openreplay/network-proxy))
- fixes for window.message listeners

## 14.0.7

- check for stopping status during restarts
- restart if token expired during canvas fetch

## 14.0.6

- support feature off toggle for feature flags and usability testing
- additional checks for canvas snapshots

## 14.0.5

- remove canvas snapshot interval if canvas is gone

## 14.0.4

- remove reject from start

## 14.0.3

- send integer instead of float for normalizedX/Y coords (basically moving from 0-100 to 0-10000 range)

## 14.0.2

- fix logger check

## 14.0.0 & .1

- titles for tabs
- new `MouseClick` message to introduce heatmaps instead of clickmaps
- crossdomain iframe tracking functionality
- updated graphql plugin and messages

## 13.0.2

- more file extensions for canvas

## 13.0.1

- moved canvas snapshots to webp, additional option to utilize useAnimationFrame method (for webgl)
- simpler, faster canvas recording manager

## 13.0.0

- `assistOnly` flag for tracker options (EE only feature)

## 12.0.12

- fix for potential redux plugin issues after .11 ...

## 12.0.11

- better restart on unauth (new token assign for long sessions)
- more safeguards around arraybuffer and dataview types for network proxy

## 12.0.10

- improved logs for node binding errors, full nodelist clear before start, getSessionInfo method

## 12.0.9

- moved logging to query

## 12.0.8

- better logging for network batches

## 12.0.7

- fixes for window.open reinit method

## 12.0.6

- allow network sanitizer to return null (will ignore network req)

## 12.0.5

- patch for img.ts srcset detector

## 12.0.4

- patch for email sanitizer (supports + now)
- update fflate version for better compression
- `disableCanvas` option to disable canvas capture
- better check for adopted stylesheets in doc (old browser support)

## 12.0.3

- fixed scaling option for canvas (to ignore window.devicePixelRatio and always render the canvas as 1)

## 12.0.2

- fix for canvas snapshot check

## 12.0.1

- pause canvas snapshotting when its offscreen

## 12.0.0

- offline session recording and manual sending
- conditional recording with 30s buffer
- websockets tracking hook

## 11.0.5

- add method to restart canvas tracking (in case of context recreation)
- scan dom tree for canvas els on tracker start

## 11.0.4

- some additional security for canvas capture (check if canvas el itself is obscured/ignored)

## 11.0.3

- move all logs under internal debugger
- fix for XHR proxy ORSC 'abort' state

## 11.0.1 & 11.0.2

- minor fixes and refactoring

## 11.0.0

- canvas support
- some safety guards for iframe components
- user testing module

## 10.0.2

- fix default ignore headers

## 10.0.1

- network proxy api is now default turned on

## 10.0.0

- networkRequest message changed to include `TransferredBodySize`
- tracker now attempts to create proxy for beacon api as well (if its in scope of the current env)
- safe wrapper for angular apps
- better browser lag handling (and some performance improvements as a bonus)

## 9.0.11

- new `resetTabOnWindowOpen` option to fix window.open issue with sessionStorage being inherited (replicating tabId bug), users still should use 'noopener=true' in window.open to prevent it in general...
- do not create BC channel in iframe context, add regeneration of tabid incase of duplication

## 9.0.10

- added `excludedResourceUrls` to timings options to better sanitize network data

## 9.0.9

- Fix for `{disableStringDict: true}` behavior

## 9.0.8

- added slight delay to iframe handler (rapid updates of stacked frames used to break player)

## 9.0.7

- fix for `getSessionURL` method

## 9.0.6

- added `tokenUrlMatcher` option to network settings, allowing to ingest session token header to custom allowed urls

## 9.0.5

- same fixes but for fetch proxy

## 9.0.2 & 9.0.3 & 9.0.4

- fixes for "setSessionTokenHeader" method

## 9.0.1

- Warning about SSR mode
- Prevent crashes due to network proxy in SSR

## 9.0.0

- Option to disable string dictionary `{disableStringDict: true}` in Tracker constructor
- Introduced Feature flags api
- Fixed input durations recorded on programmable autofill
- change InputMode from enum to const Object

## 8.1.2

- option to disable string dictionary `{disableStringDict: true}` in Tracker constructor

## 8.1.1

[collective patch]

- Console and network are now using proxy objects to capture calls (opt in for network), use ` { network: { useProxy: true } }` to enable it
- Force disable Multitab feature for old browsers (2016 and older + safari 14)

## 8.0.0

- **[breaking]** support for multi-tab sessions

## 7.0.4

- option to disable string dictionary `{disableStringDict: true}` in Tracker constructor

## 7.0.3

- Prevent auto restart after manual stop

## 7.0.2

- fixed header sanitization for axios causing empty string in some cases

## 7.0.1

- fix time inputs capturing
- add option `{ network: { captureInIframes: boolean } }` to disable network tracking inside iframes (default true)
- added option `{ network: { axiosInstances: AxiosInstance[] } }` to include custom axios instances for better tracking

## 7.0.0

- **[breaking]** added gzip compression to large messages
- fix email regexp to significantly improve performance

## 6.0.2

- fix network tracking for same domain iframes created by js code

## 6.0.1

- fix webworker writer re-init request
- remove useless logs
- tune mouse thrashing detection
- fix iframe handling
- optimise node counting for dom drop

## 6.0.0

**(Compatible with OpenReplay v1.11.0+ only)**

- **[breaking]:** Capture mouse thrashing, input hesitation+duration, click hesitation
- Capture DOM node drop event (>30% nodes removed)
- Capture iframe network requests
- Detect cached requests to img, css and js resources; send transferred size
- added `{ mouse: { disableClickmaps: boolean } }` to disable calculating el. selectors
- added `{ mouse: { minSelectorDepth?: number; nthThreshold?: number; maxOptimiseTries?: number }` for selector finding optimizations

## 5.0.2

- fixed inline css loading in specific cases when assets gets around min flush size

## 5.0.1

- Re-init worker after device sleep/hybernation
- Default text input mode is now Obscured
- Use `@medv/finder` instead of our own implementation of `getSelector` for better clickmaps experience

## 5.0.0

**(Compatible with OpenReplay v1.10.0+ only)**

- **[breaking]:** string dictionary to reduce session size
- Added "tel" to supported input types
- Added `{ withCurrentTime: true }` to `tracker.getSessionURL` method which will return sessionURL with current session's timestamp
- Added Network module that captures fetch/xhr by default (with no plugin required)
- Use `timeOrigin()` instead of `performance.timing.navigationStart` in ResourceTiming messages
- Added app restart when service worker died after inactivity (mobile safari)

## 4.1.8

- recalculate timeOrigin on start to prevent wrong timestamps on "sleeping" sessions

## 4.1.7

- resend metadata on start

## 4.1.6

- remove log that potentially caused crashed during slow initial render
