# Epoch for Hermes (native plugin)

Epoch tells you how long a task will probably take, and how long it could take in the worst case, based on your own past tasks.

P50/P90 estimates on your Hermes Kanban board, calibrated against the actuals you record. They are forecasts, not commitments.

![Epoch for Hermes Kanban](docs/banner.png)

> **Disclosure.** This plugin shells out to `npx -y @kyanitelabs/epoch@0.9.0` (downloads Epoch
> from npm on first run; needs **Node >= 22** and `npx` on `PATH`). The child process gets a
> **scrubbed environment**: only the variables listed under "Environment passed to Epoch" below.
> The hooks also run Hermes' own public `hermes kanban` CLI, one short-lived process per board
> read or comment, with only a task id, a board slug and the plugin's comment body; see
> "Hermes Kanban access" below.
> Your parent environment, API keys and Hermes secrets are never passed through. The ledger and run bindings live under
> `<HERMES_HOME>/plugin-data/epoch/` (the root Hermes home, shared by every profile) unless you set
> `epoch_data_dir`. Epoch telemetry is **forced off** for every plugin run (`EPOCH_TELEMETRY=0`,
> which overrides `epoch telemetry enable`). Apart from the npm download there is no network
> access, and no API key. The task title (first 80 chars) and its `epoch:` hint go only to the
> local CLI. Hook work runs on a short-lived background thread.

> **Host dependency (Catalog Rule 9).** The Desktop backend uses Hermes' internal
> `kanban_db_boards`, `kanban_db` and `kanban_db_connect` modules to discover active
> boards and read card titles, bodies and run start times through SQLite in read-only mode. Reads work
> before tool discovery and leave card status and events untouched. The picker shows
> up to 200 open cards, displays the total when more are available, and reports read
> failures with Retry. The plugin is declared with the public `hermes_sdk` (`plugin = Plugin()`:
> `@plugin.tool`, `@plugin.on(kanban.task.claimed)`, `@plugin.command("epoch")`, `@plugin.setup`)
> and imports nothing else from Hermes. `hermes plugins validate --require-sdk` passes with 0
> errors and 1 Catalog Rule 9 warning, the one above for the Desktop dependency.

| Surface | What it does |
|---|---|
| `kanban_task_claimed` hook | Estimates the task and posts a comment. An `epoch: 2/4/10h` line (optimistic/most-likely/pessimistic in hours; `min`, `d` = 8h days and `w` = 5-day weeks also work; without a unit, qualifiers such as `roughly`, `approx` or `maybe` may be followed by commentary (`roughly blocked`), while unsupported units (`sprints`) and unqualified prose (`for the API`) are refused) in the title or body gives a Monte Carlo P50/P90 (plus P80/P95); otherwise a reference-class point estimate. A malformed or out-of-order hint is named in the comment and ignored, never silently dropped. Runs in the background, never delays worker spawn. |
| `kanban_task_completed` hook | Records that run's wall-clock hours (`run.ended_at - run.started_at`) against the run's own Epoch `feedbackRef` with `calibration_provenance: auto_wallclock`, so Epoch's wall-clock sanity gate applies: the run must take 0.05–12h and stay within 10× of the estimate in either direction, so a run more than 10× faster than its estimate is rejected too. Rejected actuals are explained on the card. |
| `/epoch <subcommand> [flags]` | Epoch CLI subcommands, e.g. `/epoch pert-estimate --optimistic 2 --most-likely 4 --pessimistic 10`. `serve`, `self-improve`, `share-data`, any `--output` path and telemetry/data mutations are refused (only `telemetry status`, `data where` and `data status` run). Ledger writes (`record-actual`, `batch-record-actuals`, `auto-actuals`, `mine-git`, `calibrate-estimates`) are refused on gateway platforms (Telegram, Discord, …) unless `allow_write_slash_on_gateway: true`. Estimate commands still append their estimate to the local ledger from any platform; that is how a later actual finds it. |
| `epoch_estimate` tool | Agent-callable estimate. Explicit `optimistic`/`most_likely`/`pessimistic` hours (all three, `0 < o <= m <= p`) override any text hint; invalid values are rejected. |
| `epoch_show` tool | Opens the enabled Desktop page with `view: "bars"` (Distribution), `"cdf"` (Chance done by), or `"dots"` (50 dots), optionally focusing a Kanban card by `item_id`. |

## Install

```bash
hermes plugins install KyaniteLabs/Epoch/plugins/epoch-hermes   # or symlink into ~/.hermes/plugins/epoch
hermes plugins enable epoch
```

Enable it in every profile that runs a Kanban dispatcher or worker. Requires Hermes >= 1.1.0,
the first release that ships `hermes_sdk`; Node >= 22 and `npx` on PATH; and the `hermes`
launcher on PATH (or beside the interpreter Hermes runs on), which the hooks need for board
reads and comments. A Hermes release before 1.1.0 refuses this version at install
(`requires_hermes: ">=1.1.0"`), so those homes stay safely on 0.8.0. No API key or secret. The
first claim may take a few seconds while
`npx` downloads Epoch; an npm `min-release-age` policy can block the pinned version until it ages
(the job stays in the outbox and retries). Settings (all optional) under `plugins.entries.epoch.settings` in
`config.yaml`:

| Setting | Default | |
|---|---|---|
| `epoch_command` | `npx -y @kyanitelabs/epoch@0.9.0` | Set to `epoch` if installed globally. |
| `epoch_data_dir` | unset → `<HERMES_HOME>/plugin-data/epoch` | Epoch ledger + run bindings (passed as `EPOCH_DATA_DIR`). The default resolves to the root Hermes home even under `profiles/<name>`, so dispatcher and worker share it. Set `~/.epoch` to reuse a standalone Epoch ledger. An `EPOCH_DATA_DIR` env var is honored when this is unset. |
| `comment_on_claim` | `true` | Post the estimate comment. |
| `record_actuals` | `true` | Record wall-clock actuals on completion. |
| `iterations` | `5000` | Monte Carlo iterations. |
| `timeout_seconds` | `60` | Per Epoch CLI call. |
| `shutdown_wait_seconds` | `20` | How long an exiting process waits for in-flight Epoch work. |
| `allow_write_slash_on_gateway` | `false` | Allow `/epoch` ledger-writing commands from gateway platforms. |
| `allow_ledger_read_on_gateway` | `false` | Allow `/epoch` commands that read the ledger (`get-pending-estimates`, `accuracy-trend`, `feedback-health`, `data status`, `reference-class-estimate`, ...) from gateway platforms. Off by default because the ledger holds task text from every profile. Gateways always allow the pure calculators (`pert-estimate`, `parse-duration`, ...). Local use (CLI, TUI, Desktop) is unaffected. |

### Environment passed to Epoch

Only these variables reach the `npx` child, and only when set in the parent: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `SYSTEMROOT`, `COMSPEC`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `NODE_EXTRA_CA_CERTS`, `NVM_DIR`, `NVM_BIN`, `VOLTA_HOME`, `FNM_DIR`, `npm_config_cache`, `npm_config_registry`, `npm_config_prefix`, `npm_config_userconfig` (and their upper-case forms), `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and lower-case), `SSL_CERT_FILE`, `SSL_CERT_DIR`.
Epoch itself adds `EPOCH_DATA_DIR`, `EPOCH_TELEMETRY=0`, `NO_COLOR`, `NO_UPDATE_NOTIFIER`,
`npm_config_update_notifier=false` and `npm_config_fund=false`. `NODE_OPTIONS` is always dropped,
because it can preload code into Node. The registry, cache, CA and proxy variables stay because
`npx` needs them to download Epoch; proxy URLs may carry credentials, and `HOME` lets npm read
your `~/.npmrc`, so keep secrets out of those if you do not want npm to see them.

## What it looks like

On claim, an estimate lands on the card:

![Estimate comment on claim](docs/kanban-claim-comment.png)

On completion, that run's wall-clock actual is recorded back to the ledger:

![Actual recorded on completion](docs/actual-recorded.png)

These are renders of verbatim comment text from a real run (epoch-hermes 0.7.0 plus
`npx @kyanitelabs/epoch@0.7.0` on a Hermes Kanban board).

### Desktop pane

The page reacts to agent tool calls via local Desktop events: successful estimates and recorded actuals refresh it, and `epoch_show` opens the page, switches chart view and optionally selects a card.
Events contain only refresh signals or bounded view/card ids; they carry no task text, file contents, paths or credentials.
Check that Epoch is on in Desktop Capabilities -> Plugins; enabling the pane is the one step a person does, then the agent can open it with `epoch_show`.
`/epoch status` repeats this guidance without claiming a Desktop listener is connected; older Hermes builds without the event bridge keep the estimation tools working.

Hermes Desktop gets an **Epoch** page (sidebar: Epoch). The header carries the plugin's own `icon.png` beside
the **Epoch** wordmark; a **Card | Queue Rollup** switch, the picker and Refresh sit on the right. Pick an open
Kanban card with an `epoch: o/m/p` hint and the page reads:

- **The forecast.** "Likely done in 2.5 days. 9 in 10 runs finish within 3.9 days." Beside it, the
  **spread ribbon** draws that sentence: each tick is 2% of the simulated runs, and the band is cut at
  P10, P50, P90 and P95, so the share of runs in each stretch can be seen. Hover a stretch for its range.
- **The NOW line, for a card that is running.** The backend reads the current run's start time (read-only)
  and returns `elapsed_hours`; the page draws a red **NOW** marker on the chart and, under the headline, what
  is left of the forecast from here: "Running 1.6d so far · likely 1.1d left · 9 in 10 finish within 2.4d more".
  That is the same histogram conditioned on `T > elapsed`, with the survival share read off the bin the card
  is in. Past every simulated run it says so instead of a number: "Running 12.5d — past all simulated runs
  (+8.9d past P95); inspect blockers or re-estimate." The elapsed time is read when the page refreshes.
- **The deadline cursor: "will we hit deadline X?"** Click or drag on the chart, or tab to it and step with
  the arrow keys (Shift steps further, Home and End jump to the edges, Escape or the Clear button clears it).
  The readout is the histogram's CDF at that point, computed on the page with no extra request:
  "By 3.0d: 68% chance done · 32% overrun risk". The side past the deadline is tinted. The cursor is a
  `role="slider"` with its value, minimum and maximum exposed, and a keyboard step is always a whole number
  in the display unit, so what a screen reader reads is what the readout shows.
- **Percentile tiles with a comparison.** P50 shows how far the live estimate has moved from the one
  posted on claim; P90 shows how many recorded runs finished within their own P90, counted over the
  whole ledger, so the tile and the diagnosis under the chart always count the same runs. With
  neither, a tile says how to read its percentile.
- **The chart**, in the height that is left: a histogram, a "chance done by" curve or 50 equally likely
  outcomes, all carrying the NOW marker and the deadline cursor. Chart settings (colour, bar style, markers,
  shading, units) open from the button on the chart and stay with you.
- **Risks and estimate-vs-actual** from your ledger. Estimate-vs-actual opens with a one-line **calibration
  diagnosis** in plain English, read-only from the ledger: "Past 8 runs took 1.26× your likely estimate (5/6
  inside P90) — Queue Rollup applies a 1.26× correction", or "Collecting baseline (2/3 runs recorded) — 1.00×
  correction". The correction is the median actual/P50 ratio once three matched pairs exist, clamped to
  Epoch's own [0.1, 3.0] at two decimals; before that it is neutral.

Cards that already have an estimate show a `P50 · P90` badge on the board.

| Light | Dark |
|---|---|
| ![Epoch Desktop pane, light](docs/desktop-light.png) | ![Epoch Desktop pane, dark](docs/desktop-dark.png) |

With no open cards, the page says so and makes the hint the next action; chart settings wait until
there is a chart. A board that cannot be read shows its cause, the fix and Retry in place. While the
forecast runs, placeholders hold the shape of the loaded page.

![Epoch Desktop pane, empty](docs/desktop-empty.png)

**Queue Rollup** answers the board-level question: pick a board and 1 to 8 parallel workers, and the page
reads "6 hinted cards finish in 6.0 days (P50) · 8.5 days (P90) with 2 workers". The backend's read-only
`GET /rollup` runs a seeded Monte Carlo (3,000 trials, seed 42) over the board's open hinted cards in Kanban
priority order (`priority DESC, created_at ASC`): each card's PERT Beta draw (`alpha = 1 + 4(m-o)/(p-o)`,
`beta = 1 + 4(p-m)/(p-o)`), scaled by the ledger's correction, handed in turn to the worker that frees up
first. A running card is conditioned on the time it has already spent; a card that has reached its
pessimistic bound has its hint's own span replayed from now, a stated guess, never a zero. Unhinted cards are
counted and named, never simulated as zero-hour work ("2 cards have no hint · not counted"), and a board is
capped at 200 cards with the true total shown. **Top schedule-risk drivers** ranks the cards by their share of
the makespan's variance (`Cov(T_i, M) / Var(M)`, clamped at zero and normalized; exact for one worker), and
clicking one opens that card in Card mode. The same chart carries the deadline cursor, and the whole request
answers in about 35 ms for a 20-card board (measured through the endpoint, any worker count).

Epoch's own `monte-carlo-schedule` samples a **triangular** distribution and applies no correction; the
single-card chart shows exactly that run. Queue Rollup uses the PERT Beta and the ledger's correction
described above, so the two charts differ in shape on purpose.

![Epoch Desktop pane, Queue Rollup, dark](docs/desktop-rollup-dark.png)

**A card with no hint is never a dead end.** Pick one and the page offers a hint to paste onto the card: once
three or more finished runs are in the ledger, a **reference-class estimate** (the P25, P50 and P90 of what
those runs actually took, labelled "from N completed runs", a starting point rather than a forecast); until
then a starter template. Either chip has a Copy button that works from the keyboard and says "Copied".

The renders use sample data: invented cards, a forecast the Epoch CLI produced with a fixed seed, and a
queue rollup the plugin's own simulation produced for those cards (design notes and measured contrast:
[`docs/DESIGN-PREFLIGHT.md`](docs/DESIGN-PREFLIGHT.md)). Viewing a chart never writes the ledger: each
forecast runs in a throwaway data dir with a fixed seed, so the same hint always draws the same chart, and
the rollup only reads. The full spread needs Epoch 0.8 or later; older Epochs show the
percentiles only. The page carries its own typefaces (Chakra Petch for the wordmark and numbers, a mono
for units and axes); see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

The page's backend lives in the plugin on the Hermes host (`/api/plugins/epoch/*`). The page itself
loads from `~/.hermes/desktop-plugins/epoch-hermes/plugin.js` (the folder takes the plugin's install name) on the machine running Desktop. When Desktop
connects to a remote Hermes, copy only `desktop/plugin.js` to that path on the Desktop machine; the
plugin, ledger and Epoch CLI stay on the Hermes host.

## How it works

- **Shared bindings, comments for display.** The dispatcher (claim) and the assignee's worker
  (complete) usually run in different profiles, and plugin state is per profile. The authoritative
  `run → feedbackRef` binding is written next to the ledger (default
  `<HERMES_HOME>/plugin-data/epoch/`, which every profile resolves to). Kanban comments still show
  `[epoch:estimate run=<run_id> ref=<feedbackRef>]` for humans, but forged or quoted markers are
  never trusted for recording. A late result from a reclaimed run is dropped, because the plugin
  re-checks that the claim still owns the task before it posts. Comment delivery is tracked
  separately from the ledger `recorded` flag and is claimed under the same bindings flock, so
  concurrent success/duplicate recorders and concurrent claim racers cannot double-post the audit
  comment. A crash after the board accepts the comment but before the local delivery flag flips
  can still retry (at-least-once for that crash window only); calibration data is never duplicated.
- **Either event order.** If a task finishes before its estimate is ready (a short task, or a
  slow first `npx`), the claim side records the actual after it stores the binding. Epoch accepts
  one actual per estimate, and the bindings store marks the run recorded, so each run is recorded
  once.
- **Process lifecycle.** Each job goes into a profile-local outbox (Hermes' plugin state) before
  it starts. Outbox updates hold a plugin-owned cross-process lock
  (`<profile>/plugin-data/epoch/.hermes-outbox.lock`) across the whole read-modify-write, so
  concurrent Hermes processes cannot lose an enqueue or double-claim a lease. When the process
  exits, the plugin waits up to `shutdown_wait_seconds`
  for in-flight work. Anything left over (for example, a one-shot CLI that exits or is killed)
  replays the next time the plugin loads in that profile, up to 5 attempts within 7 days.
- **Missed completions are caught.** The completion hook fires only in the profile that finished
  the run. If that profile does not enable the plugin, the run's actual would never be recorded.
  So at load, on new claims and on dispatcher ticks at most every 10 minutes, the plugin checks up to 25 unrecorded
  runs against the board, logs a WARNING for each one that completed, and records it.
- **Hermes Kanban access.** The SDK's `services.tools.call` reaches a tool only from inside a
  running tool call, and these hooks are not one, so the hooks read and comment on the board
  through Hermes' public `hermes kanban` CLI instead: `show --json` for a read, `comment` for the
  audit comment, one short-lived Hermes process each. That process gets `HERMES_HOME` pinned to
  the serving profile and a small allow-list (path, locale, temp, Python, the board's location and
  the profile identity); never API keys or the rest of the environment. The CLI's task record
  carries no `current_run_id`, so the plugin rebuilds it as the one run still `running`, and
  claims nothing when the record disagrees. A board operation costs about 0.4 s. The `hermes`
  launcher is found on `PATH`, else beside the interpreter Hermes runs on; without it the job
  stays in the outbox and is retried. Background threads run under `contextvars.copy_context()`,
  and the activation's `Services` are already bound to one profile, so the event's settings and
  state follow the job. The Desktop page uses Hermes' internal Kanban modules
  to read multiple boards through read-only SQLite, including on a cold start before tool discovery;
  the queue rollup and the run start times behind the NOW line go through the same read-only
  connections (SQLite itself rejects a write through them), and the calibration and reference-class
  reads only read the ledger. The page's brand mark is the plugin's own `icon.png`, served read-only
  (`GET /icon`, and `GET /icon.json` as a data URL, because Desktop's `ctx.rest` carries JSON only);
  those two routes read that one file and nothing else. `hermes plugins validate` passes with 0 errors
  and 1 documented Catalog Rule 9 warning.

## Demo

```bash
python plugins/epoch-hermes/scripts/demo.py
```

Drives the real `kanban_task_claimed` and `kanban_task_completed` hooks against an in-memory board and prints the P50/P90 card plus the wall-clock actual. It finishes in under 90 seconds. `HERMES_HOME` and the ledger are temporary directories created for that run. Where Hermes is not installed, the demo (and the unit tests) use `tests/sdk_stub.py`, a stand-in for the few `hermes_sdk` decorators and event types the plugin declares; every job that has Hermes runs the same tests against the real SDK. The script does not install Hermes, run `hermes update`, restart a gateway, or call `npx`. With `dist/index.js` built it uses that local CLI; otherwise it uses `tests/fake_epoch.py` and says so. Set `EPOCH_DEMO_COMMAND` to a local `epoch` binary to override.

The catalog PR text for Simon is [`docs/catalog-pr.md`](../../docs/catalog-pr.md). Kanban access uses the local Hermes host, and `requires_env` is empty.

## Tests

Needs `pytest` and `hypothesis` (the binding state-machine property test).

```bash
python -m pytest plugins/epoch-hermes/tests               # unit + fake-Epoch regression tests
HERMES_AGENT_SRC=/path/to/hermes-agent python -m pytest plugins/epoch-hermes/tests   # + real Hermes, separate processes
node --experimental-vm-modules plugins/epoch-hermes/tests/test_pane_events.mjs   # shipped Desktop ESM + REST races
node plugins/epoch-hermes/scripts/desktop-preview/render.mjs   # headless: screenshots + layout checks (needs Chrome)
python plugins/epoch-hermes/scripts/desktop_fonts.py check     # the page embeds desktop/fonts/*.woff2
```

## Privacy

Estimates and actuals live in Epoch's local ledger under `<HERMES_HOME>/plugin-data/epoch/`.
Plugin-driven Epoch runs always have telemetry off (`EPOCH_TELEMETRY=0`). Standalone Epoch
telemetry is opt-in (`epoch telemetry enable`) and the plugin never turns it on. Task text goes
only to the local Epoch CLI, which runs with a scrubbed environment.

The MCP server and skills for Claude/Cursor are in [`../epoch`](../epoch).

## Known issues

- Epoch 0.7.0 did not screen path flags in `/epoch` pass-through. `/epoch share-data --output <path>` or `/epoch community-export --output <path>` could write a local JSON export (anonymized estimate records) to that path, including from gateway platforms. No data left the machine. 0.9.0 refuses `share-data` and any `--output` or `-o` path from `/epoch`. 0.7.0 and 0.8.0 do not.

## Want it set up for you?

KyaniteLabs installs and configures Hermes Agent setups for a fixed price: <https://kyanitelabs.tech/hermes-setup>

## License

Apache-2.0. See [LICENSE](LICENSE). Epoch is an independent project by KyaniteLabs and is not endorsed by Nous Research.
