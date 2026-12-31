"""Agent-to-Desktop events contain only bounded view state, never task text.

Events leave through ``services.events.emit``; Hermes prefixes them with the plugin id
(``plugin.epoch.<event>``), so the records here carry the bare event name.
"""
import json
import os
import subprocess
import sys
import textwrap
from types import SimpleNamespace

import pytest

from conftest import PLUGIN_DIR, FakeBoard, FakeCtx, _FakeEvents, _FakePolicy, _FakeSettings, call_tool, fake_cmd, load_plugin


@pytest.fixture
def broadcasts(plugin, tmp_path, monkeypatch):
    """Every event the plugin emits, plus an activation for tests that build none.

    That activation answers every setting with the default except ``epoch_command``, which never
    resolves to a real ``npx``.
    """
    calls = []
    monkeypatch.setattr(_FakeEvents, "SINK", calls)
    ctx = FakeCtx(FakeBoard(), {})
    plugin._services = SimpleNamespace(settings=_FakeSettings(ctx), events=_FakeEvents(), policy=_FakePolicy(),
                                       state=None, data_dir=tmp_path, profile_home=tmp_path)
    return calls


UPDATED = [("data.updated", {})]


@pytest.mark.parametrize("body,method", [("epoch: 1/2/3h", "monte_carlo"), ("", "reference_class")])
def test_estimate_emits_only_invalidation(plugin, make_ctx, tmp_path, broadcasts, body, method):
    make_ctx({"default": {"epoch_command": fake_cmd(tmp_path)}})
    result = json.loads(plugin._tool({"title": "Private title", "body": body}))
    assert result["method"] == method
    assert broadcasts == UPDATED


def test_failed_estimate_does_not_emit(plugin, make_ctx, broadcasts):
    make_ctx({"default": {"epoch_command": "epoch-not-installed"}})
    plugin._tool({"title": "Private"})
    plugin._tool({"title": "Private", "optimistic": -1})
    assert broadcasts == []


def test_hooks_refresh_bindings_and_actuals(plugin, board, make_ctx, tmp_path, broadcasts):
    make_ctx({"default": {"epoch_command": fake_cmd(tmp_path)}})
    tid = board.create("Private card", "epoch: 1/2/3h")
    rid = board.claim(tid)
    assert plugin.claimed_job(tid, None, rid) == "estimated"
    assert broadcasts == UPDATED
    broadcasts.clear()
    board.complete(tid, rid, seconds=7200)
    assert plugin.completed_job(tid, None, rid) == "recorded"
    assert broadcasts == UPDATED


@pytest.mark.parametrize("command,emits", [
    ("pert-estimate --optimistic 1 --most-likely 2 --pessimistic 3", True),
    ("record-actual --estimate-id synthetic --actual-hours 2", True),
    ("data status", False), ("telemetry status", False), ("serve", False),
])
def test_slash_refreshes_successful_writes(plugin, monkeypatch, broadcasts, command, emits):
    monkeypatch.setattr(plugin, "run_epoch", lambda *args: {"ok": True, "data": {}})
    plugin._slash(command)
    assert broadcasts == (UPDATED if emits else [])


def test_failed_slash_does_not_emit(plugin, monkeypatch, broadcasts):
    monkeypatch.setattr(plugin, "run_epoch", lambda *args: {"ok": False, "error": "unavailable"})
    plugin._slash("pert-estimate --optimistic 1 --most-likely 2 --pessimistic 3")
    assert broadcasts == []


@pytest.mark.parametrize("view", ["bars", "cdf", "dots"])
def test_declared_show_selects_real_view(plugin, make_ctx, broadcasts, view):
    ctx = make_ctx({"default": {}})
    tool = ctx.tools["epoch_show"]
    assert tool["schema"]["parameters"]["properties"]["view"]["enum"] == ["bars", "cdf", "dots"]
    out = call_tool(plugin, "epoch_show", view=view, item_id="t_42")
    assert view in out and "t_42" in out and "open and enabled" in out
    assert broadcasts == [("view.set", {"view": view, "item_id": "t_42"})]


def test_show_without_item(plugin, broadcasts):
    assert "bars" in plugin._show({"view": "bars"})
    assert broadcasts == [("view.set", {"view": "bars"})]


@pytest.mark.parametrize("args", [
    None, [], "bars", {}, {"view": []}, {"view": "unknown"}, {"view": "x" * 1000},
    {"view": "bars", "item_id": ""}, {"view": "bars", "item_id": "x" * 81},
    {"view": "bars", "item_id": "/home/private"}, {"view": "bars", "item_id": 1},
    {"view": "bars", "item_id": None}, {"view": "bars", "item_id": "t_a\n"},
    {"view": "bars", "text": "private"},
])
def test_show_rejects_invalid_input(plugin, broadcasts, args):
    assert "error" in plugin._show(args).lower()
    assert broadcasts == []


def test_show_id_boundary(plugin, broadcasts):
    plugin._show({"view": "dots", "item_id": "t" * 80})
    assert broadcasts == [("view.set", {"view": "dots", "item_id": "t" * 80})]


def test_invalid_events_never_reach_the_event_service(plugin, broadcasts):
    for name, payload in [("unknown", {}), ("data.updated", {"text": "private"}),
                          ("view.set", {"view": "other"}), ("view.set", [])]:
        assert not plugin._broadcast_pane_event(name, payload)
    assert broadcasts == []


def test_inactive_plugin_is_safe():
    """No activation (a private copy a dashboard host loaded): nothing is emitted, nothing breaks."""
    mod = load_plugin()
    mod.run_epoch = lambda *args: {"ok": True, "data": {"p50": 1, "p90": 2}}
    assert json.loads(mod._tool({"title": "Private", "body": "epoch: 1/2/3h"}))["method"] == "monte_carlo"
    assert "open and enabled" in mod._show({"view": "bars"}) and "not delivered" in mod._show({"view": "bars"})
    assert "Capabilities -> Plugins" in mod._slash("status")
    assert "error" in mod._tool({"optimistic": 1})


def test_real_sdk_host_emits_without_touching_stdout():
    """Under the real SDK: an activation emits through ``services.events`` and prints nothing."""
    try:
        import hermes_sdk.testing  # noqa: F401
    except ModuleNotFoundError:
        pytest.skip("real Hermes SDK is not importable")
    script = textwrap.dedent(f"""
        import importlib.util, sys
        from hermes_sdk.testing import FakeServices, TestHost
        before = sys.stdout
        spec = importlib.util.spec_from_file_location(
            "epoch_hermes_under_test", {str(PLUGIN_DIR)!r} + "/__init__.py",
            submodule_search_locations=[{str(PLUGIN_DIR)!r}])
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        with TestHost(module.plugin, services=FakeServices(), plugin_id="epoch") as host:
            out = host.call_tool("epoch_show", {{"view": "bars"}})
            assert "bars" in out, out
            assert host.services.events.emitted == [("view.set", {{"view": "bars"}})]
        assert sys.stdout is before
    """)
    source = os.environ.get("HERMES_AGENT_SRC", "")
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(filter(None, (source, os.environ.get("PYTHONPATH", "")))))
    subprocess.run([os.environ.get("HERMES_PYTHON", sys.executable), "-c", script], env=env, check=True,
                   timeout=60)


@pytest.mark.parametrize("failure", [RuntimeError, SystemExit])
def test_event_service_failure_does_not_break_estimates(plugin, make_ctx, tmp_path, monkeypatch, failure):
    ctx = make_ctx({"default": {"epoch_command": fake_cmd(tmp_path)}})

    def fail(*args):
        raise failure("transport unavailable")
    monkeypatch.setattr(ctx.services.events, "emit", fail)
    assert json.loads(plugin._tool({"title": "Private", "body": "epoch: 1/2/3h"}))["method"] == "monte_carlo"
    assert "open and enabled" in plugin._show({"view": "cdf"}) and "not delivered" in plugin._show({"view": "cdf"})
