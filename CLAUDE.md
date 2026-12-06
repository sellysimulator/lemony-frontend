# Lemony_Frontend — agent orientation

## What this app is

**Lemony** (shown to players as **Lemonade Game**: page title, header, welcome screen) is a
**single-player** lemonade-stand business sim. A player signs in with
Google (Firebase Auth) or continues as a guest, configures a game, then plays it day by
day: **plan** (buy ingredient packs, set recipe and price) → **day** (watch customers visit
the stand in a 2D or 3D board) → **report** → next day, until **game over** with charts.
Finished games of signed-in players appear on their profile.

This repo is the **frontend**: React 19 + Vite + TypeScript + Tailwind 4 + Zustand +
`socket.io-client` + Firebase Auth, with chart.js and three.js / react-three-fiber. It is a
**thin client: the server computes every number.** The client sends a plan and renders
what comes back.

### Where it sits

```
Novus/
├── game_stack.md            shared template + security invariants (canonical copy)
├── Beery/, Selly/, Pulky/   sibling games built from the same template
├── Supply/                  the game catalog (branded Selly)
└── Lemony/
    ├── game_stack.md        generated copy — never edit in place
    ├── Lemony_Backend/      FastAPI + Socket.IO (github.com/sellysimulator/lemony-backend) → Render
    └── Lemony_Frontend/     ← this repo (github.com/sellysimulator/lemony-frontend) → Firebase Hosting
```

`Lemony/` is not a git repo; each half is its own repo. Backend talk: REST `/api/v1/*` via
axios (Bearer Firebase ID token for signed-in users), Socket.IO at `/socket.io`. In dev,
`vite.config.ts` proxies both to `localhost:8080` — run the backend there. Firebase
Hosting does **not** proxy WebSockets, so production needs `VITE_SOCKET_URL` pointing at
the Render host.

### Deliberate divergences from the template

Single-player: **no rooms, lobby, host view, aliases or `host_secret`.** Everything else is
kept on purpose — Firebase/guest identity, refresh-resumes-the-game, finished games stored
server-side for stats. Don't propose dropping auth, the backend or sockets; simplifying
other template pieces needs the user's explicit OK.

## Read these instead of re-deriving

- **`README.md`** — run commands and "How it fits together".
- **`../Lemony_Backend/README.md` "Game rules"** — the de facto game spec; there is no
  separate design doc.
- **`../Lemony_Backend/app/sockets/handlers/game.py` docstring** — socket contract table.
- **`src/components/config/docs/entries.tsx`** — player-facing help for every config
  knob; the "why" behind the rules, rendered with the server's figures for the draft.
- **`../game_stack.md`** — template plumbing and the `[HARD-WON]` lessons referenced in code
  comments.

## Architecture in one pass

- **Routing is auto-discovered.** Each `src/pages/*.tsx` exports `route: RouteDescriptor
  {path, guard, element}`; `src/routes/registry.ts` globs them. Guards: `public | auth |
  backend | auth+backend`. Add a screen by adding a page file; don't edit `App.tsx`. Only
  top-level `pages/*.tsx` is globbed.
- **A finished game's one results URL is `/results/:publicId`** (`pages/ResultsPage.tsx`,
  guard `public`; links built with `routes/resultsPath.ts`). It loads the server's stored copy
  (`rest.getGameResults` → `GET /games/id/{publicId}/results`, open, no expiry) and needs no
  sign-in, live game, socket or browser storage; a 404 reads "No finished game at this link."
  It renders `components/report/StoredGameResults` (the end screen's `SummaryTiles` +
  `GameCharts`), as the owner's `/profile/games/:gameId` (`ProfileGamePage`, by public id,
  `auth+backend`) does; that page links to the results page too. The reply names no player.
- **The game loop is one route** (`/play`, `PlayPage`), switching on `useGameStore().view`
  (`plan | day | report | over`). `viewForState` maps server phases (`planning | played |
  finished`) to views; a refresh mid-day opens that day's report (the server keeps no
  customers to replay).
- **Socket layer.** `src/api/socket.ts` (`autoConnect: false`; `auth` callback sends a
  fresh `{idToken, guestId}` on every connect) and `src/api/socketHandlers.ts` (all
  listeners and emits). `AuthContext` connects only after Firebase restores the session,
  and `reconnectSocket` leaves a visitor with no identity (not signed in, no guest id)
  unconnected: the server refuses a handshake without one. Signed in but `getIdToken()`
  failed → `{idToken: null, guestId: null}`, never the guest id; the server refuses it and
  `socketHandlers` retries every `SIGNED_IN_RETRY_MS` (5 s) while `isSignedIn()`. With
  storage blocked the guest id lives in memory (`storage.ts`), so a guest still has one.
  On every `connect` the client emits `resume_game` from localStorage. The reconnect loop
  never gives up (no `reconnectionAttempts`, `reconnectionDelayMax` 10 s). `store/connection.ts`
  holds the link (`connected`, `everConnected`); while a link that was up is down,
  `PlayPage` shows `ReconnectingNotice` ("Connection lost. Reconnecting…"). Whenever the
  socket is not connected `PlanDay`'s "Open the stand" is disabled and `submitDay` sends
  nothing (an emit sent while disconnected is buffered and replayed before `resume_game`,
  and the server would refuse it).
- **Signing in as a guest mid-game.** The live game belongs to the guest identity and does
  not carry over to the account (only finished games can be claimed, from the profile), so
  `Layout` and `ProfilePage` ask first (`window.confirm`, `auth/confirmGuestSignIn.ts`) while
  a guest holds an unfinished game.
- **Backend abuse limits** (`../Lemony_Backend/app/core/abuse.py`). REST 429/413/503 get the
  client's own words in `errorMessage` (429 quotes `Retry-After` when the browser can read
  it). Socket `RATE_LIMITED` is toasted in the client's words. A handshake refused by the
  connection cap ("Too many connections…") is not retried by socket.io-client, so
  `socketHandlers` retries it itself (backoff with jitter, `CAP_RETRY_*`, bounded, and only
  while `hasIdentity()`: no handshake without an identity); an auth refusal ("Connection
  rejected by server") is retried every 5 s only while signed in. A 429 on
  `POST /config/preview` is asked again after its `Retry-After` (`http.retryAfterMs`: the
  header's seconds kept within 1–60 s, 5 s when missing or unreadable), so Start is never
  left off for good. Events past the server's rate
  limits are dropped unanswered, so every awaited reply has a timeout: a `preview_plan` is
  sent once more after `PREVIEW_REPLY_TIMEOUT_MS`, then let go quietly (last reply kept);
  `submit_day`, `create_game` and `retry_persist` free their button after
  `REPLY_TIMEOUT_MS`.
- **Store** (`src/store/`): `gameStore` holds server payloads and is written only by socket
  handlers; UI writes presentational flags only. `playback` holds the day-playback clock.
  `alerts` is the toast queue.
- **Sequencing.** Every server event carries a per-game `seq`; `applySequenced` drops
  anything not newer than `lastSeq`. `game_created` resets it, and a state or day result
  about another game than the one held is taken whatever its seq (each game counts from
  its own start; no save status or summary carries over). A `NO_GAME` `error` (the game
  was replaced or abandoned elsewhere) resets the store and emits `resume_game`, which
  falls back to whatever this identity plays now. The one exception is
  `plan_preview`, a request-scoped reply: its listener bypasses the gate and never touches
  `lastSeq`; the store keeps only the latest `request_id`'s reply, and a refusal rides
  inside it (`error`) instead of going through the `error` listener.
- **History arrives once.** Only a full `game_state` (`full` true or missing) carries
  `days` and `summary`. `day_result` and the `game_state` after
  `ack_day` are daily: the store keeps the history it holds, appends `day_result.record`
  (skipping a day it already has) and takes the summary from `game_finished`. A daily
  event for a game the client doesn't hold sends `request_state` instead.
- **A day's customers arrive once.** `day_result.events` feeds the playback
  (`watch.events`: timeline, 2D/3D boards, `Hud`, `DecisionFeed`, `InventoryPanel`) and is
  never stored by the server. `events: null` (a day sent again) means "not available":
  `handleDayResult` opens that day's report instead (an on-screen playback of that day
  carries on), and so does `viewForState` for a resumed `played` day. No replay ever starts
  on an empty list it was not given live. Tests: `gameStore`, `socketHandlers`.
- **The client copies no formula: the server computes every figure.** What is left is
  display (formatting, `pct`, two-decimal `money()`), layout, chart axes and positions,
  sorting and counting. `src/game/timeline.ts` is pure playback positions from events + sim
  clock (and reads the server's sales/stock per event). Where each figure comes from:
  - Plan screen: `plan_preview` (asked, debounced 250 ms, on every plan or price change)
    gives spend, cash after, units, `can_add` per pack, cost and margin per cup, the price
    verdict (`price_error`) and the what-if curve; the state gives `packs` (prices),
    `popularity_factor` and `suggested_plan`. A server verdict gates a button only once a
    reply exists, so the screen still works if none comes (`submit_day` judges anyway).
  - Day report, end screen, profile: day records are server views (`cash_start`,
    `popularity_factor`, per type/hour `conversion`, `refused` per hour, `cups_open`); the
    summary has `conversion`, `total_perished_value`, `hour_totals`, `neutral_popularity`.
  - Playback: each event's `sales`, `stock`, `cups_left`, and the record's `inventory_open`.
  - Config screen and help: `POST /config/preview` (debounced 400 ms on every edit) gives
    the verdict, each ingredient's packs and spoilage (`ingredients`), every help figure
    (`help`) and the busiest day's customers (`customers_per_day`); `ConfigPage` puts it in
    `DocsConfigContext`, figures dim while stale, and a doc shows "Asking the server…" or
    the server's reason the config is invalid until it has them. `noClientFormulas.test.ts`
    fails if a removed copy comes back.
  - Customers a day: `ConfigPage`'s `CustomersPerDay` (top of the Customers section) shows
    "Up to N customers a day (limit L)" from `customers_per_day` and
    `limits.customers_per_day.max`; the help's traffic docs quote both (`CustomersCap`). The
    server sends the figure with `valid: false` only when that cap refused the config, so the
    line then turns red and repeats the server's message. The client never compares the two.
- **Limits come from the server.** `GET /config/defaults` and every game state carry
  `limits` (`Limits` in `types/game.ts`); `ConfigPage`, `PacksEditor`, `PlanDay` (packs of
  one size a day, price step) and the help read them. `customers_per_day` bounds no single
  field: it caps the busiest day the traffic fields add up to. Never hand-copy a bound (not even in
  prose: the home page no longer says "1 to 30 days").
- **Saving a finished game.** `GameOver` offers "Play again" only once the game is saved
  (`publicId`); after `game_persist_failed` (store `persistFailed`) it offers "Try saving
  again" (`retryPersist` → `retry_persist`). The server also refuses a new game while the
  last finished one is unsaved (`UNSAVED_GAME`, toasted). The server also retries a failed
  save in the background (2, 10, 30 s) and sends `game_persisted` / `game_persist_failed`. Once saved it links "Results page"
  (`/results/:publicId`) for guests and signed-in players alike; "Saved to your profile"
  goes to `/profile`, so the end screen links no other results URL.
- **Backend wake-up.** `BackendStatusContext` polls `src/api/health.ts` (requires body
  `{status:"ok"}` so an HTML 200 doesn't count) and `BackendWakeUp` covers Render cold
  starts.

## Commands

```bash
nvm use                  # Node 24.22.1 (.nvmrc; engines ^22.23.4 || ^24.22.1 || >=26.12.1)
npm ci
npm run dev              # :5173, proxies /api + /socket.io to :8080
npm run build            # tsc -b && vite build — this is the typecheck
npm run lint
npm test                 # vitest run + jsdom, src/__tests__/ (npm run test:watch to watch)
```

Verify with build, lint and tests. Visual checks (screenshots, headless browsers) are the
user's job — don't run them unless asked.

### react-doctor

`npx react-doctor@0.9.23 . --no-telemetry` should report nothing. `doctor.config.json` turns
off, the same in every Novus game: `no-high-complexity-react-function` and
`no-giant-component` (style metrics; splitting is a separate job), `prefer-dynamic-import`
(lazy chart chunks can fail to load after a deploy mid-session; small gain),
`js-set-map-lookups` and `js-index-maps` (tiny bounded collections),
`auth-token-in-web-storage` (the stored value is the game session token, which authorises
nothing; see the backend's invariants), and `only-export-components` under `src/pages/**`
(each page exports its `route`). Anything else is fixed, or suppressed on the line above with
a reason: `// react-doctor-disable-next-line react-doctor/<rule> -- <why>` (`{/* … */}` in
JSX). `--no-respect-inline-disables` lists what the suppressions hide.

## Contracts that span both repos

Change these together, backend first, and ship both halves in the same window. The
exception: when the backend stops sending a field this app reads (as when round events
dropped the history, or states dropped `last_day_events` and a duplicate `day_result` got
`events: null`), ship the frontend first, or an open tab on the old frontend crashes
until it is reloaded.

| What | Frontend | Backend |
|---|---|---|
| Socket events & payloads (incl. `retry_persist`, `game_persist_failed`, `day_result.events` null when not available) | `src/api/socketHandlers.ts`, `src/types/game.ts`, `src/store/gameStore.ts` | `app/sockets/handlers/game.py`, `connection.py` |
| Plan preview (`preview_plan` with `price` → `plan_preview`: curve, cost/margin per cup, spend, cash after, units, `can_add`, `price_error`, `at_price`) | `src/api/socketHandlers.ts`, `src/types/game.ts`, `src/store/gameStore.ts`, `src/components/plan/` | `app/core/preview.py`, `app/sockets/handlers/game.py` |
| Config preview (`POST /config/preview`: verdict, `customers_per_day`, `ingredients`, `help`) | `src/api/rest.ts`, `src/types/game.ts` (`ConfigPreview`), `pages/ConfigPage.tsx`, `components/config/PacksEditor.tsx`, `components/config/docs/` | `app/core/config_preview.py`, `plans.py`, `app/api/v1/config.py` |
| Config preview fixture | `src/__tests__/fixtures/config_preview.json` (byte-identical) | `tests/fixtures/config_preview.json` (= its reply for the defaults) |
| Derived record and summary figures (day views, event `sales`/`stock`/`cups_left`, state `packs`/`popularity_factor`/`suggested_plan`, profile `conversion`) | `src/types/game.ts`; shown by `PlanDay`, `DayReport`, `GameOver`, `charts/endgame/`, `day/`, `ProfilePage` | `app/core/engine.py` (`day_view`, `summarize`, `run_day`), `app/services/db_service.py`, `app/api/v1/users.py` |
| Limits (every bound, the price step, the cap on customers a day) | `src/types/game.ts` `Limits`; `ConfigPage`, `PacksEditor`, `PlanDay`, the help | `core/limits.py` `public_limits()` |
| Limits fixture | `src/__tests__/fixtures/limits.json` (byte-identical) | `tests/fixtures/limits.json` |
| Cost per cup (shown, never computed) | `PlanDay`, `DayReport`, the help | `core/engine.py` `cup_cost` |
| REST shapes (incl. `POST /config/preview`) | `src/api/rest.ts` | `app/schemas/user.py`, `app/api/v1/*` |
| Open results (`GET /games/id/{public_id}/results`: the stored summary without `config`/`started_at`, 404 when unknown) | `src/api/rest.ts` `getGameResults`, `pages/ResultsPage.tsx`, `components/report/GameOver.tsx` | `app/api/v1/games.py`, `db_service.public_results` |
| Timestamps (`created_at`, a stored game's `started_at` / `finished_at`): ISO-8601 UTC ending in `Z`, parsed with `new Date(value)` as is (never append a zone) | `pages/ProfilePage.tsx`, `pages/ProfileGamePage.tsx`, `src/api/rest.ts` | `app/schemas/types.py` (`utc_z`), `app/services/db_service.py` |
| Engine output (`GameState`, `DayRecord`, summary) | `src/types/game.ts` (hand-written, no codegen) | `app/core/engine.py` |
| Vocabulary constants (incl. refusal reasons) | `src/types/game.ts`, `src/utils/format.ts` `REASON_TEXT` | `core/defaults.py`, `core/demand.py` |

**Money:** only the server rounds (`core/money.py`); every money figure it sends is already
to the cent, and `utils/format.ts` `money()` just prints two decimals. Game formulas belong
to the user and live on the server: keep them there, and flag a suspected bug as an
explicit before/after proposal instead of rewriting it.

## Conventions

- Strict TS with `verbatimModuleSyntax` (`import type`) and `erasableSyntaxOnly` (no enums
  or parameter properties). Relative imports, no path alias.
- PascalCase components/pages (`*Page.tsx`), camelCase modules, components grouped by
  feature (`board2d`, `board3d`, `charts`, `config`, `day`, `plan`, `report`, `shared`).
- Errors from REST: `errorMessage(err, fallback)` in `src/api/http.ts` (handles FastAPI's
  422 array `detail`, and words 429/413/503 itself); never add per-call status handling. User-visible problems go through `useAlerts().push`.
- **All browser-storage keys live in `src/utils/storage.ts`**, every access wrapped in
  try/catch (`guest_id`, `lemony_game_id`, `lemony_session_token`, `board_view`). The one
  exception is `main.tsx`'s `sessionStorage` `vite_preload_reloaded` (the same key in every
  Novus game), set before React and the store exist.
- Styling: Tailwind v4 with tokens in `@theme` in `src/index.css` (`surface*`, `ink*`,
  `brand*`, `border`, `leaf`, `good`, `bad`, `warn`; Nunito). No tailwind config file, light
  theme only, reduced motion honoured. Use token classes, not raw colours. Flat fills only,
  no gradients (`noGradient.test.ts` fails on one), and colour is never the only signal.
  The 2D board's weather skies are the one exception to tokens: raw palette colours, with
  the weather also named in the corner chip.
- Safe area: `index.html` sets `viewport-fit=cover`, `body` pads its sides by the safe-area
  insets, and any `fixed` control on a viewport edge offsets by
  `max(<gutter>, env(safe-area-inset-<edge>))` (`AlertContainer` is the one today). Rule and
  reasons in `../game_stack.md`.
- Charts: the kit lives in `components/charts/`. `chartSetup.ts` has `registerCharts()`
  (no animation under reduced motion, `hitRadius: 12` on every point), the palettes, `barStyle`/`lineStyle` and
  `baseOptions({xLabel, yLabel, …})` with the canvas legend off. `ChartBox` takes a title,
  `caption`, `ariaLabel`, `controls`, `legend` and a `table` (a node, or `{head, rows}` via
  `tableFromRows`), and has an error boundary. `Legend` is the DOM legend (swatches, optional
  `role="switch"` toggles). `plugins/crosshairSync` shares one hover/keyboard index across a
  `createCrosshairGroup()`; `plugins/referenceRule` draws labelled horizontal rules from
  `options.plugins.referenceRule`, never as a dataset. Every chart has a single y-axis, an
  x-axis title and a table view (accessibility). End-screen charts are in `charts/endgame/`
  (builders in `config.ts`); the plan's what-if chart is `plan/WhatIfChart.tsx`.
- End screen (`GameCharts`, also on `ProfileGamePage` and `ResultsPage` through `StoredGameResults`): the cash waterfall runs each bar from
  the server's `cash_start` to its `cash_end`, never a running sum; spoilage is one panel per
  ingredient in its own units, never summed across ingredients, with
  `total_perished_value` in the caption; traffic by hour stacks Bought / Did not buy, then a
  day-by-hour success-rate grid as an HTML table; the weather strip stands in for a
  temperature chart, and every day-axis chart shares one crosshair group. Clicking a bubble
  on the price-vs-success chart calls `openDayReport(day)`, which opens that day's report
  with `events: []`, so `DayReport` hides "Replay day"; `StoredGameResults` passes no
  handler, so the bubbles of a stored game are not clickable. Day report: "Why people said no" as bars ranked by
  count, "By customer type" as bars in `PERSON_SERIES` colours with the success rate.

## Gotchas

- **`import './api/socketHandlers'` must stay the first import in `main.tsx`** so
  listeners register once, before render.
- **Never auto-connect the socket at module load** — it would handshake as a guest before
  Firebase restores the session. `[HARD-WON]`
- **`firebase.ts` uses `initializeAuth`, never `getAuth`.** `[HARD-WON]`
- **Firebase web config is committed** in `firebase.ts` (public identifiers, fine). There
  are no `VITE_FIREBASE_*` vars; `firebaseConfigured` is always true.
- **3D board** (`components/board3d/`) is lazy-loaded as its own ~1 MB chunk and falls
  back to 2D on WebGL failure. Skinned models (`child-v2.glb`) must be cloned with
  `SkeletonUtils.clone`. Models have no animation clips (walking is a procedural bob).
  `normalize()` rescales, grounds and strips baked floor meshes. All GLBs are preloaded
  (2.6 MB in all): textures are WebP at 512 px and geometry is meshopt-compressed, with
  positions, triangles, names and bounds exactly as in the originals (gltf-transform, run
  once outside the repo). drei's `useGLTF` bundles the meshopt decoder; don't use Draco or
  KTX2, whose decoders would come from a CDN. Models are CC-BY — add any new one to
  `board3d/credits.ts` (shown on `/credits`; `modelFiles` checks both lists). Anything holding a
  drei `<Html>` label goes inside `Scene`'s `AfterCanvasSetup`: mounted in the canvas's first
  commit (every 3D re-mount, models cached) a label lost its text and threw `removeChild`.
- **`DayView`'s rAF effect disables exhaustive-deps on purpose** (restarts only when the
  watched day changes).
- **Test coverage** (26 files, 252 tests) is mostly pure logic (timeline, sceneModel,
  gameStore, openDayReport, planPreview), plus component and handler tests (`fields`,
  `Select`, `PlanDay`, `playAgain`, `resultsPage` (`/results/:publicId` signed out through
  `App`, touching no storage; the end screen's link), `socketHandlers` (also the abuse-limit handling),
  `httpErrors`, `chartKit`, `endgameCharts`,
  `DayReport`, `WhatIfChart` (also the plan screen's server figures), `configLimits`: the
  help and config screen quote the served limits and show only the server's figures, from
  the recorded `config_preview.json`, including the customers-a-day figure and its refusal) and source scans (`noGradient` fails on any CSS
  gradient, `noClientFormulas` on any removed formula copy, `firebaseFile` pins the
  `firebase.ts` exports, `modelFiles` that every model is shipped and credited, `hostingFiles` the page title/description and `firebase.json`
  headers), plus `socketAuth` (the handshake identity), `reconnectingNotice` and `Layout`
  (the guest mid-game sign-in question; a failed sign-out is logged). Most components and `api/` are untested.

## Deploy

**Deploy order for the handoff-hardening release: backend before frontend.** The new
frontend sends `{idToken: null, guestId: null}` when a signed-in user's token can't be
fetched and relies on the new backend refusing it (the old one minted a guest); the new
backend still accepts the old frontend's signed-in and guest handshakes.

Firebase project `lemony-89f41` (site expected at `lemonysim.web.app`, per the backend's
CORS). `.github/workflows/firebase-hosting-merge.yml` builds and deploys `dist` on push to
`main`; `firebase-hosting-pull-request.yml` does preview channels. Both pin Node from
`.nvmrc`, then run lint, tests,
then build with `REQUIRE_BACKEND_ENV=1` and `VITE_*` from GitHub **repository variables**
(`vars.VITE_API_BASE_URL`, `vars.VITE_SOCKET_URL`, optional `vars.VITE_BOARD_VIEW`). The
`vite.config.ts` guard fails the build if a backend URL is empty or points at a Hosting
origin. Preview-channel origins are not in the backend's `CORS_ORIGINS`, so previews
render but can't reach the backend.

`firebase.json` serves site `lemonysim` with a `**` → `/index.html` SPA rewrite (deep
links and `health.ts`'s HTML-200 check rely on it), caches `/3dmodels/**` and the hashed
`/assets/**` for a year as `immutable`, sends `no-cache` for `/index.html` and every
extension-less route, and `nosniff` plus `Referrer-Policy: strict-origin-when-cross-origin`
everywhere (no `X-Frame-Options` or CSP: they could break Firebase Auth's handler on this
site). A tab left open across a deploy that asks for a chunk that is gone reloads once
(`vite:preloadError` in `main.tsx`, guarded by `sessionStorage` `vite_preload_reloaded`).
The Google sign-in screen's app name comes from the OAuth consent screen in the Google
Cloud / Firebase console, not from this repo. Model URLs carry no content hash, so **never replace a GLB in place — give the
changed model a new filename** (the current ones end in `-v2`) and update `MODEL_URL` in
`board3d/models.ts` and `credits.ts`, or returning players keep the old one.
