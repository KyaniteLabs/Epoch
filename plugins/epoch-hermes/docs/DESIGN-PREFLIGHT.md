# Design preflight: the Epoch Desktop page

This receipt covers the signature visual of the Hermes Desktop page (`desktop/plugin.js`): the spread ribbon beside the forecast headline, and the type around it.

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

- The brass hourglass with turquoise sand: `branding/epoch-512.png`.
- The Kyanite eyebrow rule (a short accent bar over a tracked, uppercase mono label) names the card above the headline.

## 5. Family icon law and form

The ribbon is a data view, not the icon, so it does not replace the hourglass mark. The mark sits in the header, in the empty panel and on the Kanban badge, at 11 to 40 px.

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
| Layout | With data the page fills 1440×900: the chart takes the height left under the forecast, the tiles and two cards | measured by `scripts/desktop-preview`: 0 px under the last row |
| States | A branded empty panel with the hint syntax as the next action; no chart settings until there is a chart; board errors in place with the cause, the fix and Retry; placeholders in the shape of the loaded page | `tests/test_pane_events.mjs`, `scripts/desktop-preview/render.mjs` |

Screenshots (sample data, headless Chrome, 1440×900): `desktop-light.png`, `desktop-dark.png`, `desktop-empty.png`. Regenerate with `node plugins/epoch-hermes/scripts/desktop-preview/render.mjs`.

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

The headless preview measures the minimum contrast of the default histogram bars against the card tint and the P50–P90 shading wherever they overlap. Both bar groups meet the 3:1 non-text contrast threshold in the preview themes.

| Histogram bars | Light | Dark |
|---|---|---|
| In-range | 3.86:1 | 4.29:1 |
| Tail | 3.47:1 | 3.77:1 |

**Assumption:** the preview's dark seeds stand in for a Desktop dark theme, which the app sets at runtime, so the ratios move a little with the theme a person picks.
