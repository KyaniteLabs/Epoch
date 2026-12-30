#!/usr/bin/env python3
"""Build or check the Desktop page's bundled web fonts.

The page embeds two OFL typefaces as WOFF2 subsets (``desktop/fonts/*.woff2``):

- Chakra Petch Bold, the Epoch wordmark face, recovered from ``assets/epoch-wordmark.svg``.
- Share Tech Mono, renamed "Epoch Mono": its licence reserves the name "Share", and a subset is a
  modified version.

``desktop/plugin.js`` carries the same bytes as base64 between the ``@fonts-begin`` and
``@fonts-end`` markers, so the fonts load with the page and never from the network.

    python plugins/epoch-hermes/scripts/desktop_fonts.py check   # stdlib only: embedded == files
    python plugins/epoch-hermes/scripts/desktop_fonts.py build   # needs fonttools[woff] (+ network)
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import re
import sys
import urllib.request
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1]
REPO = PLUGIN.parents[1]
FONTS = PLUGIN / "desktop" / "fonts"
PLUGIN_JS = PLUGIN / "desktop" / "plugin.js"
WORDMARK = REPO / "assets" / "epoch-wordmark.svg"
# Latin, digits and the punctuation the page uses. Arrows are left out: the mono has no glyphs for them.
UNICODES = ("U+0020-007E,U+00B7,U+00D7,U+2013,U+2014,U+2018,U+2019,U+201C,U+201D,U+2026,U+2192-2193,"
            "U+2212,U+2248,U+2264,U+2265,U+25B2,U+25BC")
SHARE_URL = "https://raw.githubusercontent.com/google/fonts/main/ofl/sharetechmono/ShareTechMono-Regular.ttf"
SHARE_SHA256 = "9ceab1f87414829af259c0f537573ae03ef7dd3147c0b27a36a1a0beb6732677"


class Face:
    """One ``@font-face``: its CSS family and weight, the file it is kept in, and where it comes from."""

    def __init__(self, family: str, weight: int, filename: str, origin, renamed_to: str | None = None):
        self.family, self.weight, self.filename, self.origin, self.renamed_to = family, weight, filename, origin, renamed_to

    def source(self) -> bytes:
        if isinstance(self.origin, Path):
            svg = self.origin.read_text(encoding="utf-8")
            match = re.search(r"url\(data:font/ttf;base64,([A-Za-z0-9+/=]+)\)", svg)
            if not match:
                raise SystemExit(f"{self.origin} no longer embeds the Chakra Petch font")
            return base64.b64decode(match.group(1))
        with urllib.request.urlopen(self.origin, timeout=60) as response:  # noqa: S310 - pinned https URL
            data = response.read()
        if hashlib.sha256(data).hexdigest() != SHARE_SHA256:
            raise SystemExit(f"{self.origin} changed; review it, then update SHARE_SHA256")
        return data

    def line(self, data: bytes) -> str:
        return f"  ['{self.family}', {self.weight}, '{base64.b64encode(data).decode()}'],"


FACES = (
    Face("Epoch Display", 700, "epoch-display-700.woff2", WORDMARK),
    Face("Epoch Mono", 400, "epoch-mono-400.woff2", SHARE_URL, "Epoch Mono"),
)
BEGIN, END = "// @fonts-begin", "// @fonts-end"
LINE = re.compile(r"  \['([^']+)', (\d+), '([A-Za-z0-9+/=]+)'\],")


def _rename(font, family: str) -> None:
    """Give a modified font a name of its own; the copyright, version and licence lines stay."""
    table, postscript = font["name"], family.replace(" ", "") + "-Regular"
    values = {1: family, 2: "Regular", 3: f"{postscript}; subset", 4: f"{family} Regular", 6: postscript}
    keep = {0, 5, 13, 14}
    for record in list(table.names):
        if record.nameID in values:
            table.setName(values[record.nameID], record.nameID, record.platformID, record.platEncID,
                          record.langID)
    table.names = [r for r in table.names if r.nameID in keep or r.nameID in values]


def subset(source: bytes, renamed_to: str | None) -> bytes:
    from fontTools import subset
    from fontTools.ttLib import TTFont

    font = TTFont(io.BytesIO(source))
    options = subset.Options()
    options.flavor, options.hinting, options.desubroutinize = "woff2", False, True
    options.layout_features = ["*"]
    # Keep the copyright, version and licence records: the OFL notice travels inside the font.
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    cutter = subset.Subsetter(options=options)
    cutter.populate(unicodes=subset.parse_unicodes(UNICODES))
    cutter.subset(font)
    if renamed_to:
        _rename(font, renamed_to)
    out = io.BytesIO()
    font.flavor = "woff2"
    font.save(out)
    return out.getvalue()


def block_range(js: str) -> tuple[int, int]:
    match = re.search(re.escape(BEGIN) + r".*?" + re.escape(END), js, re.S)
    if not match:
        raise SystemExit(f"{PLUGIN_JS} has no {BEGIN} ... {END} block")
    return match.start(), match.end()


def build() -> int:
    FONTS.mkdir(parents=True, exist_ok=True)
    lines = []
    for face in FACES:
        data = subset(face.source(), face.renamed_to)
        (FONTS / face.filename).write_bytes(data)
        lines.append(face.line(data))
        print(f"{face.filename}: {len(data)} bytes")
    js = PLUGIN_JS.read_text(encoding="utf-8")
    start, end = block_range(js)
    head = js[start:].split("\n", 1)[0]  # the marker line and whatever comment follows it on it
    PLUGIN_JS.write_text(js[:start] + head + "\nconst FONTS = [\n" + "\n".join(lines) + "\n]\n" + END
                         + js[end:], encoding="utf-8")
    print(f"embedded {len(lines)} faces in {PLUGIN_JS.relative_to(REPO)}")
    return 0


def check() -> int:
    """Exit 1 unless plugin.js embeds exactly the bytes of ``desktop/fonts/*.woff2``."""
    js = PLUGIN_JS.read_text(encoding="utf-8")
    start, end = block_range(js)
    embedded = LINE.findall(js[start:end])
    ok = [(f, int(w)) for f, w, _ in embedded] == [(f.family, f.weight) for f in FACES]
    for (family, _w, data), face in zip(embedded, FACES):
        a = hashlib.sha256(base64.b64decode(data)).hexdigest()
        b = hashlib.sha256((FONTS / face.filename).read_bytes()).hexdigest()
        if a != b:
            ok = False
            print(f"{family}: plugin.js and desktop/fonts/{face.filename} differ; run `desktop_fonts.py build`")
    return 0 if ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("build", "check"), nargs="?", default="check")
    return {"build": build, "check": check}[parser.parse_args().command]()


if __name__ == "__main__":
    sys.exit(main())
