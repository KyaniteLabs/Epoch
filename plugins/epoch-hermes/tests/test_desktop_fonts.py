"""The Desktop page's bundled typefaces: embedded, licensed and noticed (issue 331, rule 14)."""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

import pytest

PLUGIN = Path(__file__).resolve().parent.parent
FONTS = PLUGIN / "desktop" / "fonts"
PAGE = PLUGIN / "desktop" / "plugin.js"


def test_the_page_embeds_exactly_the_font_files():
    result = subprocess.run([sys.executable, str(PLUGIN / "scripts" / "desktop_fonts.py"), "check"],
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_both_faces_ship_as_bundled_subsets_and_nothing_is_fetched():
    js = PAGE.read_text(encoding="utf-8")
    block = js[js.index("// @fonts-begin"):js.index("// @fonts-end")]
    assert re.findall(r"^  \['([^']+)', (\d+), '[A-Za-z0-9+/=]{1000,}'\],$", block, re.M) == [
        ("Epoch Display", "700"), ("Epoch Mono", "400")]
    assert "src:url(data:font/woff2;base64,${data}) format('woff2')" in js
    assert sorted(p.name for p in FONTS.glob("*.woff2")) == ["epoch-display-700.woff2", "epoch-mono-400.woff2"]
    assert not re.search(r"https?://[^)'\"]*\.(?:woff2?|ttf|otf)", js)
    for path in FONTS.glob("*.woff2"):
        assert path.read_bytes()[:4] == b"wOF2", path


def test_licences_travel_with_the_fonts():
    ofl = (FONTS / "OFL.txt").read_text(encoding="utf-8")
    notice = (PLUGIN / "THIRD-PARTY-NOTICES.md").read_text(encoding="utf-8")
    for text in (ofl, notice):
        assert "Copyright 2018 The Chakra Petch Project Authors" in text
        assert "Carrois Type Design" in text and "Reserved Font Name 'Share'" in text
        assert "SIL OPEN FONT LICENSE Version 1.1" in text and "PERMISSION & CONDITIONS" in text


def test_the_subset_never_takes_the_reserved_name():
    """Share Tech Mono reserves "Share"; the page and the build script name their subset something else."""
    js, script = PAGE.read_text(encoding="utf-8"), (PLUGIN / "scripts" / "desktop_fonts.py").read_text(encoding="utf-8")
    assert "'Epoch Mono'" in js and "'Share" not in js
    assert 'Face("Epoch Mono", 400, "epoch-mono-400.woff2", SHARE_URL, "Epoch Mono")' in script


@pytest.mark.parametrize("selector,token", [
    (".ep-word{", "--ep-display"), (".ep-lead h2 b{", "--ep-display"), (".ep-q .v{", "--ep-display"),
    (".ep-q .v i{", "--ep-mono"), (".ep-chart text{", "--ep-mono"), (".ep-ribbon text{", "--ep-mono"),
])
def test_display_face_sits_on_the_wordmark_headline_and_numbers_and_mono_on_units_and_axes(selector, token):
    css = PAGE.read_text(encoding="utf-8")
    rule = css[css.index(selector):css.index("}", css.index(selector))]
    assert f"var({token})" in rule, rule
