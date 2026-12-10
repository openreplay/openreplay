# OpenReplay trackers: notes for agents

Web session replay and product analytics SDKs. Most work happens in `tracker/`
(`@openreplay/tracker`). `tracker-flutter/` has its own AGENTS.md.

## Layout

```
tracker/                  @openreplay/tracker: replay, events, analytics SDK
tracker-assist/           @openreplay/tracker-assist: live co-browsing, calls, remote control
harness/                  headless Chromium checks of the tracker (own lockfile), see harness/README.md
tracker-wizard/           @openreplay/wizard: `npx` setup CLI that installs and configures the tracker
tracker-{axios,fetch,graphql,mobx,ngrx,profiler,redux,vuex,zustand}/
                          plugins, each a standalone package (not workspace members)
tracker-reactnative/      @openreplay/react-native
tracker-flutter/          Flutter SDK, see its AGENTS.md
tracker-testing-playground/  CRA sandbox
```

Outside this folder:

- `../mobs/`: message schema (`messages.rb`) and codegen templates for tracker, player and backend.
- `../player/`: replays what the tracker records. Check it when changing what or how something is sent.
- `../networkProxy/`: `@openreplay/network-proxy`, fetch/XHR/beacon capture used by `modules/network.ts`. Versioned and released on its own.
- `../frontend/app/components/Onboarding/install.ts`: builds the install snippet shown in the dashboard from tracker options.

`tracker` and `tracker-assist` form a bun workspace. Install from this folder so the root
`bun.lock` and its `overrides` apply. `bunfig.toml` has a 7-day `minimumReleaseAge`, so new
dependency versions resolve only a week after they're published.

```sh
bun install --frozen-lockfile
```

## @openreplay/tracker

### Entry points (`tracker/src/main`)

| file | role |
|---|---|
| `entry.ts` | package `.` export: `Tracker` class (default), `tracker` singleton, `App`, `SanitizeLevel`, `Analytics` |
| `singleton.ts` | `tracker.configure()` / `tracker.start()`, the API most apps use; mirrors the class methods |
| `index.ts` | `Tracker` class (`./class` export): merges options, wires modules into `App`, analytics, crossdomain |
| `app/index.ts` | `App`: lifecycle (start, stop, discard, cold start), session, worker, `send()`, callbacks |

Modules hook into `App` with `attachStartCallback`, `attachStopCallback`,
`attachResanitizeCallback`, `nodes.attachNodeCallback`, `ticker.attach` and send with `app.send()`.

### Core (`app/`)

- `observer/`: **two DOM cores.** `next_observer.ts` + `nodes/next_nodes.ts` are the default (`nextObserver` unset or true, needs `WeakRef`). `observer.ts`, `top_observer.ts`, `iframe_observer.ts`, `shadow_root_observer.ts` + `nodes/index.ts` run with `nextObserver: false`. Same recording format; a change to what the DOM sends must go into both.
- `sanitizer.ts`: masking levels (Plain, Obscured, Hidden) from `data-openreplay-*` attributes, `domSanitizer` and `privateMode`. All masking goes through `app.sanitizer` (`sanitize`, `wipe`, `inputMask`, `isObscured`, `isHidden`, ...).
- `captureSanitizer.ts`: the user's `captureSanitizer` hook, run after the built-in masking.
- `untaintedDom.ts`: native `parentNode` / `nextSibling` / `firstChild` getters. Pages and frameworks patch them (Stencil slots, LWC, MooTools), so tree walks in observer and sanitizer code use these.
- `canvas.ts`, `session.ts`, `ticker.ts`, `logger.ts`, `guards.ts`.

### Modules (`modules/`)

One file per feature, `export default function (app: App, options)`, wired in `index.ts`.

- **DOM and styles:** `cssrules`, `constructedStyleSheets`, `cssSourceText`, `fonts`, `img`, `webAnimations`, `attributeSender` (attribute string dictionary)
- **User input:** `input` (values, masks), `mouse` (moves, clicks, labels, selectors, thrashing), `scroll`, `scrollDepth`, `selection`, `focus`
- **Page:** `viewport` (location, title, size, visibility), `tabs`, `connection`
- **Dev data:** `console`, `exception`, `network` (through network-proxy), `timing`, `performance`, `longAnimationTask`
- **Server-driven:** `conditionsManager` (conditional recording), `tagWatcher` / `tagMatcher` (tagged elements)
- **`analytics/`:** product analytics SDK, see below
- **`privacy/`:** draft consent and policy controller. Nothing imports it yet. See `PRIVACY_MODULE.md` there.

### Analytics SDK (`modules/analytics/`)

Product analytics, separate from replay messages. It POSTs batches to `<ingest>/v1/sdk/i`.

- `events.ts`: `track` / `sendEvent`, super properties (`register`, `register_once`, `unregister`).
- `people.ts`: `identify`, `set`, `set_once`, `increment`, `deleteUser`. `append` / `union` (and `appendValues` / `appendUniqueValues`) are deprecated aliases of `set`: the backend has no list properties.
- `constantProperties.ts`: properties kept in local and session storage. `batcher.ts`: queue and send.
- Inside the tracker: enabled by `analytics: { active: true }` and exposed as `tracker.analytics`. It uses the tracker's session token and timestamps, and `identify` and `setUserID` sync both ways. SaaS installs always send to `api.openreplay.com`.
- Standalone: `import { Analytics } from '@openreplay/tracker'` keeps its own token (`__or_sdk_analytics_token`).
- Tests are in `modules/analytics/tests/`.

### Workers and messages

- `src/webworker/`: encodes, batches and sends (`BatchWriter`, `QueueSender`, `PrimitiveEncoder`), plus issue detectors (`detectors/`: dead click, click rage, CPU, memory).
- `src/canvasworker/`: canvas frame encoding.
- Rollup builds both workers separately and inlines them as strings (`global.WEBWORKER_BODY`, `global.CANVAS_WORKER_BODY`). They can't import main-thread code; shared types go in `src/common/` (`interaction.ts` is the main/worker protocol).
- **Never edit `*.gen.ts`** (`app/messages.gen.ts`, `common/messages.gen.ts`, `webworker/MessageEncoder.gen.ts`). Change `mobs/messages.rb` or the `mobs/templates/tracker~tracker~...` templates, then run `cd mobs && ./generate.sh`. It regenerates every target (backend Go, player, Flutter, connectors), so a new message also needs backend and player support.
- `TRACKER_VERSION` is replaced at build time from `package.json`.

## Commands (in `tracker/tracker`)

```sh
bun run test                                   # jest + jsdom: src/tests, analytics/tests, worker unit tests
bun x tsc --noEmit -p src/main/tsconfig.json   # typecheck (plain `npx tsc` doesn't resolve with bun's layout)
bun run build:fast && bun run test:types       # public d.ts check (tests-dts/); run after touching exported types or options
bun run build                                  # dist/lib (esm) + dist/cjs
```

- `bun run lint` is broken: ESLint 9 finds no flat config.
- `.prettierrc.json` exists, but many files are not formatted. Format only the lines you change; don't reformat whole files.
- `prepublishOnly` runs test, build, `test:types`, the CommonJS require check and `attw`.
- For real-browser checks (both DOM cores, replay through the player, perf against `--baseline=dev`), use `harness/` (`node cli.mjs core --replay`, `e2e`, `perf`).

## Docs: when to update

| what | update when |
|---|---|
| `tracker/docs/api.md` | any public method, option, default or `data-openreplay-*` attribute changes |
| `tracker/docs/usage.md` | setup or common recipes change (masking, consent, frameworks) |
| `tracker/CHANGELOG.md` | any user-visible change |
| JSDoc on the `Options` interfaces and public methods | the option or method changes (it becomes the published d.ts) |
| `frontend/.../Onboarding/install.ts` | an option shown in the install snippet is renamed or its default changes |
| `tracker-assist/CHANGELOG.md` | assist changes |
| `tracker-reactnative/docs/api.md`, `docs/usage.md` | any `@openreplay/react-native` method, option, default or component changes (they ship in that package too) |
| this file | layout, commands or the rules below change |

- `docs/usage.md` and `docs/api.md` ship in the npm package (`files`, `./docs/*` export) and are written for AI agents. `singleton.ts` JSDoc points to them. Take facts from the source: docs.openreplay.com is maintained separately and is out of date in places.
- The top `CHANGELOG.md` section is the version in `package.json`. If `npm view @openreplay/tracker version` is lower, that version is unreleased: add your entry to it. Otherwise open a new section and bump the version. Write entries for users: the effect and the option names, not internals.
- `CONTRIBUTING.md` is partly outdated (it mentions a `featureFlags.ts` module that no longer exists).

## Things that break quietly

- **The public d.ts must not import `@openreplay/network-proxy` types.** That package's d.ts uses extensionless relative imports and fails `test:types` (NodeNext, no `skipLibCheck`). That's why `network.ts` declares its own `AxiosInstance`.
- **Privacy fixes need every path that sends the same data:** both DOM cores, text nodes, attributes, input values, selection text, click and input labels, URLs and titles. For example, a `<textarea>`'s text node is skipped because React rewrites it on every keystroke and it would leak the value.
- **Tests mock `app.sanitizer` with partial objects** (`inputModule`, `moduleFixes`, `viewport`, `console`, `timing`, `canvas` tests). If a module calls a new sanitizer method, add it to those mocks.
- **Use `app.localStorage` / `app.sessionStorage`, not `window.*`.** The options can replace them, and storage access throws in sandboxed iframes, so wrap it in `try`.
- **Crossdomain:** a cross-origin iframe runs its own tracker and talks to the parent by `postMessage`. A protocol change needs the new version on both sides; say so in the CHANGELOG.
- **`stop()` and `discard()` can run during an async `start()`.** Start paths check that they weren't cancelled before they go on recording.

## Branches

PRs target `dev`.
