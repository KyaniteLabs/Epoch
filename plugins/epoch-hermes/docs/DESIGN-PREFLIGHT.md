# Design preflight: the Epoch Desktop page

This receipt covers the signature visual of the Hermes Desktop page (`desktop/plugin.js`): the spread ribbon beside the forecast headline, the type around it, and the marks of its decision engine (section 9): the NOW line, the deadline cursor and the schedule-risk drivers.

## 1. Purpose

Epoch tells a person how long a Kanban card will probably take, and how long it could take in the worst case.

## 2. Title, stone and purpose

| Item | Value | Evidence |
|---|---|---|
| Title | Epoch, set in Chakra Petch Bold | `assets/BRANDING.md` |
| Signature visual | The spread ribbon: 50 ticks, each 2% of the simulated runs, over a band cut at P10, P50, P90 and P95 | `Ribbon` in `desktop/plugin.js`; `tests/test_pane_events.mjs` checks the five cuts and the 50 ticks |
| Purpose fit | The ribbon is the headline sentence drawn: the needle is "likely done in", the strong band's far edge is "9 in 10 runs finish within" | Both read the same percentiles |

## 3. Rejected metaphors

- A dial or clock face for "chance done by". It shows one number, not the spread, and repeats the hourglass.
- A second histogram in the header. It competes with the chart under it instead of reading the headline.
- Hollow tail zones on the ribbon. They read as empty boxes (first render, 2026-12-30).

## 4. Material reference

- The brass hourglass with turquoise sand: the plugin's own `icon.png` (the same bytes as `branding/epoch-512.png`).
- The Kyanite eyebrow rule (a short accent bar over a tracked, uppercase mono label) names the card above the headline.

## 5. Family icon law and form

The ribbon is a data view, not the icon, so it does not replace the hourglass mark. The mark is the shipped `icon.png` itself, served by the backend (`GET /icon.json`, a data URL, because Desktop's `ctx.rest` carries JSON only) and asked for once a session: 28 px in the header, 48 px in the empty panel, never a drawing of itself. It is not on the Kanban badge: the host paints a plugin's badge as text and a tone, so the settings preview shows the badge as the card will. Until the image lands its slot keeps the size, and a page that cannot get it shows the wordmark alone, never a broken image.

How to read the ribbon: each tick is 2% of the runs. The light band from P10 to P50 holds 4 runs in 10, the strong band from P50 to P90 another 4, and the red sliver from P90 to P95 1 run in 20. The faint tails are the rest. Hovering a zone states its range and its share.

## 6. Typography

- Display: Chakra Petch Bold, the wordmark face, subset to 155 glyphs. It sets the wordmark, the headline numbers and the percentile values (`Epoch Display` in the page's CSS).
- Mono: Share Tech Mono, subset and renamed "Epoch Mono" because its licence reserves the name "Share". It sets units, axes, labels and the comparisons under the percentiles.
- Body text stays in the Desktop's own font, so the page follows the app.
- Sources, licences and the rebuild command: `desktop/fonts/README.md`, `desktop/fonts/OFL.txt`, `THIRD-PARTY-NOTICES.md`.
- Rejected: IBM Plex Mono, legible but generic and a weak pair for the squared brand face; the system mono, the status quo, with no identity.

## 7. Platform conventions

| Surface | Convention | Status |
|---|---|---|
| Hermes Desktop plugin pane | Colours from the pane's `--ui-*` tokens and fonts embedded in the page | Uses the pane's own markup |
| Hermes Kanban access | Hooks call public `ctx.dispatch_tool` with `kanban_show` and `kanban_comment`. The Desktop uses Hermes' internal Kanban modules to read multiple boards through read-only SQLite, including before tool discovery. | `hermes plugins validate` passes with 0 errors and 1 Catalog Rule 9 warning, documented in the [plugin README](../README.md). |
| Layout | With data the page fills 1440×900: the chart takes the height left under the forecast, the tiles and two bounded cards, in Card mode and in Queue Rollup | measured by `scripts/desktop-preview`: 0 px under the last row, chart 264 px (card) and 250 px (rollup) |
| States | A branded empty panel with the hint syntax as the next action; no chart settings until there is a chart; board errors in place with the cause, the fix and Retry; placeholders in the shape of the loaded page; an unhinted card offered a hint chip instead of an error | `tests/test_pane_events.mjs`, `scripts/desktop-preview/render.mjs` |
| Queue Rollup | A `Card \| Queue Rollup` switch in the header swaps the card picker for a board picker and 1–8 workers; the same four rows render, with ranked drivers under the chart | `/rollup` is read-only; `render.mjs` measures the `rollup` state in both themes |

Screenshots (sample data, headless Chrome, 1440×900): `desktop-light.png`, `desktop-dark.png`, `desktop-empty.png`, `desktop-rollup-dark.png`. Regenerate with `node plugins/epoch-hermes/scripts/desktop-preview/render.mjs`.

## 8. UI colour

Contrast of text on the card tint, computed from the preview's token values (`scripts/desktop-preview/index.html`):

| Pair | Light | Dark |
|---|---|---|
| Primary text | 13.31:1 | 11.80:1 |
| Secondary text (labels, units) | 6.64:1 | 7.55:1 |
| Accent numbers | 5.00:1 | 5.53:1 |
| Red text (a cause, a later estimate) | 5.65:1 | 5.73:1 |
| Green text (a sooner estimate) | 4.82:1 | 6.50:1 |

The red and green text colours lean 20% toward the theme's text colour. The app's status tokens alone measure 4.39:1 and 3.74:1 on the light card.

The headless preview measures the minimum contrast of the default histogram bars against the card tint and whatever sits under them: the P50–P90 shading, and the overrun tint a deadline cursor adds. Both bar groups meet the 3:1 non-text contrast threshold in the preview themes.

| Histogram bars | Light | Dark |
|---|---|---|
| In-range | 3.50:1 | 3.99:1 |
| Tail | 3.22:1 | 3.55:1 |

**Assumption:** the preview's dark seeds stand in for a Desktop dark theme, which the app sets at runtime, so the ratios move a little with the theme a person picks.

## 9. The decision engine's marks

Three marks answer the two questions the page now asks: where is this card today (NOW), will it be done by a deadline (the cursor), and what drives a queue (the driver bars).

- **NOW** is the one red line on the chart (`--ui-red`, 2.5 px) with a `NOW 1.6d` label in the red text tone, and a red chip on the line under the headline. Red reads as time burnt, and no other line on the chart is red. Past the chart's range the line pins to the right edge and the label keeps the true elapsed time with a plus.
- **The deadline cursor** is a dashed line in the primary text colour with a small filled handle and a `by 3.0d` label, so it never reads as the solid P50 marker or the faint percentile dashes. The side past it is tinted red at 8%, enough to see, light enough that the bars over it still clear 3:1. The readout is a two-tone pill: the on-time share on an accent tint, the overrun share on a red tint, both with primary text. Before a deadline is set the pill is an unlit prompt: "Click the chart to ask: will we hit a deadline?"
- **Driver bars** reuse the risk meter (`--ui-red`), because schedule risk is a risk. Each row is one line: share in the display face, the title with its bar underneath, and the card's own P50–P90 on the right. A share under half a percent reads `<1%`, never `0%`.

Measured the same way as above, against the card tint and whatever sits under each mark (the preview's `render.mjs` composites the band and the overrun tint under every mark):

| Mark | Light | Dark |
|---|---|---|
| NOW line, label and chip (least of the three) | 4.38:1 | 4.92:1 |
| Deadline cursor, handle and label (least of the three) | 10.43:1 | 9.64:1 |
| Readout pill text, on both shades | 9.85:1 | 8.55:1 |
| Driver bars | 4.38:1 | 4.92:1 |

The cursor is also a keyboard slider: `role="slider"`, `tabIndex="0"`, `aria-label`, `aria-valuemin`, `aria-valuemax`, `aria-valuenow` and `aria-valuetext`. Its step is chosen in the display unit (a tenth of a day on a card, an hour on a two-day card shown in hours) so the value a key lands on is exactly the value the readout prints; a screen reader never hears one number over another.

**Rejected:** a clock or countdown for elapsed time (a dial hides the spread); shading the whole on-time side of the chart as well as the overrun side (two heavy tints fought the bars); a second header row for the rollup's board and worker controls (crowded the header; they replace the card picker instead); a two-line driver row (six rows pushed the page past 900 px, so the last row of the page is now bounded and a long list scrolls inside its card); a board picker that stretches like the card picker (a short slug in a 440 px field unbalanced the rollup header, so it keeps its own width, capped at 240 px); tile comparisons counted over only the rows shown (the P90 tile read "5 of 5" beside a diagnosis that read "5/6 inside P90", so both now count the ledger's runs).

**Layout consequence.** The page grid's last row is bounded (`minmax(150px, 29%)`) so that the chart keeps its height and a long driver or history list scrolls inside its card rather than the page. The NOW line is set tight (12.5 px mono, 1.35 line height) so it costs the chart nothing; with data the chart still measures 264 px on a 1440×900 pane, and 250 px in Queue Rollup.

Screenshots (sample data, headless Chrome, 1440×900): `desktop-light.png`, `desktop-dark.png`, `desktop-empty.png`, `desktop-rollup-dark.png`. The card shots show a running card with its NOW marker, the conditional remaining line, a deadline cursor at 3.0d and the calibration diagnosis; the rollup shot shows Queue Rollup with two workers, the deadline cursor at 7.0d and the driver ranking. Regenerate with `node plugins/epoch-hermes/scripts/desktop-preview/render.mjs`; `--all` also renders the measured-only states (`error`, `skeleton`, `settings`, `nohint`, `unhinted`, light `rollup`) to a scratch folder.

**Harness note.** Computed styles hand back CSS Color 4 strings (`oklab(...)` for a `color-mix`). The preview parses `rgb()`, `color(srgb …)` and `oklab()` into plain sRGBA before painting a swatch, so a measurement can never silently compare a colour with itself.
