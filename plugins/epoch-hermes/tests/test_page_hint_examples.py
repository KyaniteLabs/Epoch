"""Every hint example the Desktop page shows is one the plugin's own parser accepts.

The page is JavaScript and the hint grammar is Python, so nothing else makes the two meet: an
empty state once advertised ``epoch: 30m/2h/1d``, which ``parse_hint`` refuses (a hint is a bare
triple followed by one unit for all three numbers).
"""
import re

import pytest

from conftest import PLUGIN_DIR, load_plugin

PAGE = PLUGIN_DIR / "desktop" / "plugin.js"


def page_examples():
    """Every ``epoch: …`` the page renders as an example: its template constant and its <code> chips."""
    source = PAGE.read_text(encoding="utf-8")
    found = re.findall(r"h\('code', null, '(epoch: [^']+)'\)", source)
    found += re.findall(r"const HINT = '(epoch: [^']+)'", source)
    assert len(found) >= 2, "no examples found in the page: update this extraction if the page changed shape"
    return sorted(set(found))


@pytest.mark.parametrize("example", page_examples())
def test_page_hint_example_is_accepted_by_the_parser(example, plugin):
    hint, problem = plugin.find_hint(f"Ship the importer {example}", "")
    assert problem is None and isinstance(hint, dict), f"the page shows {example!r}, which the plugin refuses: {problem}"
    assert 0 < hint["optimistic"] <= hint["most_likely"] <= hint["pessimistic"]


def test_a_per_number_unit_mix_is_refused(plugin):
    """The rule the page's examples follow: one unit for the whole triple, not one per number."""
    assert plugin.find_hint("Fix the importer epoch: 30m/2h/1d", "")[0] is None
    assert plugin.find_hint("Fix the importer epoch: 30/120/480m", "")[0] == {"optimistic": 0.5, "most_likely": 2.0, "pessimistic": 8.0}
