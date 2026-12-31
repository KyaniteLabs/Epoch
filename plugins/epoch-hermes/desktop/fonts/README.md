# Desktop fonts

Two WOFF2 subsets ship with the Hermes Desktop page. `desktop/plugin.js` embeds the same bytes as base64, so the page never fetches a font.

| File | In the page's CSS | Face | Glyphs | Bytes |
|---|---|---|---|---|
| `epoch-display-700.woff2` | `Epoch Display` | Chakra Petch Bold, the Epoch wordmark face (from `assets/epoch-wordmark.svg`) | 155 | 6,480 |
| `epoch-mono-400.woff2` | `Epoch Mono` | Share Tech Mono, renamed because its licence reserves the name "Share" | 119 | 4,616 |

Both are under the SIL Open Font License 1.1: see [`OFL.txt`](OFL.txt) and [`../../THIRD-PARTY-NOTICES.md`](../../THIRD-PARTY-NOTICES.md).

## Rebuild

The subsets keep Latin text, digits and the punctuation the page uses (see `UNICODES` in the script), with no hinting.

```bash
uvx --from "fonttools[woff]" python plugins/epoch-hermes/scripts/desktop_fonts.py build   # rewrites the files and the page
python plugins/epoch-hermes/scripts/desktop_fonts.py check                              # stdlib only: the page embeds these files
```
