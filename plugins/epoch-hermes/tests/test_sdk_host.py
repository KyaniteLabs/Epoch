"""The plugin's contract through the public SDK's own offline harness.

Runs against the real ``hermes_sdk`` (``TestHost`` + ``FakeServices``): setup, strict tool
argument parsing, hook delivery, slash-command dispatch and the event service, exactly as Hermes
drives them. Skipped where only ``sdk_stub`` stands in for the SDK.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from conftest import FakeBoard, calls, load_plugin

pytest.importorskip("hermes_sdk.testing", reason="the real hermes_sdk is not importable")

from hermes_sdk.hooks import DispatchTick, TaskClaimed, TaskCompleted, kanban  # noqa: E402
from hermes_sdk.testing import FakeServices, TestHost  # noqa: E402
from hermes_sdk.tools import ArgumentError  # noqa: E402

FAKE = f"{sys.executable} {Path(__file__).resolve().parent / 'fake_epoch.py'}"
CLAIM = {"profile_name": "default", "board": None, "task_id": "t_1", "run_id": 1}
COMPLETE = {**CLAIM, "summary": "done"}


def _board_for(plugin, board):
    """The plugin's board seam answered by the in-memory board, plus the outbox reader."""
    plugin._board_call = lambda tool, args: board.dispatch(tool, args)


def _outbox(host):
    return host.services.state.get("outbox") or {}


# ------------------------------------------------------------------ declaration


def test_declares_the_published_surface():
    plugin = load_plugin().plugin
    assert plugin.declarations() == {
        "provides_tools": ["epoch_estimate", "epoch_show"],
        "provides_middleware": [],
        "provides_hooks": ["kanban_task_claimed", "kanban_task_completed", "on_kanban_dispatch_tick"],
    }
    assert [(t.name, t.toolset) for t in plugin.tools] == [("epoch_estimate", "epoch"), ("epoch_show", "epoch")]
    assert {s.hook: s.hook.event for s in plugin.subscriptions} == {
        kanban.task.claimed: TaskClaimed, kanban.task.completed: TaskCompleted,
        kanban.dispatch.tick: DispatchTick}
    (command,) = [e for e in plugin.extensions if e.name == "epoch"]
    assert command.args_hint == "<subcommand> [flags]" and command.description == "Run Epoch time-estimation CLI."


def test_setup_binds_the_activation_and_cleanup_releases_it():
    plugin = load_plugin()
    assert plugin._services is None
    with TestHost(plugin.plugin, services=FakeServices(), plugin_id="epoch") as host:
        assert plugin._services is host.services.to_services()
    assert plugin._services is None  # unloaded: nothing may keep using the disposed services


# ------------------------------------------------------------------ epoch_estimate


def test_epoch_estimate_runs_the_cli_and_invalidates_the_desktop(tmp_path):
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        out = host.call_tool("epoch_estimate", {"title": "Private title", "body": "epoch: 1/2/3h"})
    result = json.loads(out)
    assert result["method"] == "monte_carlo" and result["feedbackRef"]
    assert "P50" in result["summary"] and "P90" in result["summary"]
    assert host.services.events.emitted == [("data.updated", {})]
    assert calls(tmp_path)[0]["argv"][0] == "monte-carlo-schedule"


def test_epoch_estimate_explicit_hours_and_hint_fallback(tmp_path):
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        explicit = json.loads(host.call_tool("epoch_estimate", {
            "title": "t", "optimistic": 1, "most_likely": 2, "pessimistic": 3}))
        hinted = json.loads(host.call_tool("epoch_estimate", {"title": "t", "body": "epoch: 2/4/10h"}))
    assert explicit["method"] == hinted["method"] == "monte_carlo"
    assert explicit["feedbackRef"] != hinted["feedbackRef"]


@pytest.mark.parametrize("arguments", [
    {"optimistic": 1, "most_likely": 2, "pessimistic": 3},  # title is required
    {"title": "t", "optimistic": -1, "most_likely": 2, "pessimistic": 3},  # hours must be > 0
    {"title": "t", "optimistic": True, "most_likely": 2, "pessimistic": 3},  # not numbers
    {"title": "t", "optimistic": "2", "most_likely": 2, "pessimistic": 3},
    {"title": "t", "extra": 1},  # strict: no unknown inputs
    {"title": "t", "ctx": "forged"},  # supplied by Hermes
])
def test_epoch_estimate_refuses_invalid_arguments_before_running(tmp_path, arguments):
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        with pytest.raises(ArgumentError) as refused:
            host.call_tool("epoch_estimate", arguments)
    assert "epoch_estimate: invalid arguments" in str(refused.value)
    assert calls(tmp_path) == []  # the Epoch CLI never ran


def test_epoch_estimate_partial_triple_is_a_visible_error_not_a_guess(tmp_path):
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        out = json.loads(host.call_tool("epoch_estimate", {"title": "t", "optimistic": 1}))
    assert "needs all of optimistic/most_likely/pessimistic; missing most_likely, pessimistic" in out["error"]
    assert calls(tmp_path) == []


def test_epoch_show_emits_a_bounded_view_event():
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(), plugin_id="epoch") as host:
        assert "bars" in host.call_tool("epoch_show", {"view": "bars", "item_id": "t_42"})
        with pytest.raises(ArgumentError):
            host.call_tool("epoch_show", {"view": "pie"})
    assert host.services.events.emitted == [("view.set", {"view": "bars", "item_id": "t_42"})]


# ------------------------------------------------------------------ kanban hooks


def test_kanban_task_claimed_estimates_and_comments(tmp_path):
    plugin = load_plugin()
    board = FakeBoard()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        _board_for(plugin, board)
        tid = board.create("Private card", "epoch: 1/2/3h")
        rid = board.claim(tid)
        assert host.fire_hook(kanban.task.claimed, {**CLAIM, "task_id": tid, "run_id": rid}) == [None]
        assert plugin.wait_for_inflight(15)
        bodies = board.bodies(tid)
        assert len(bodies) == 1 and "P50" in bodies[0] and f"[epoch:estimate run={rid} " in bodies[0]
        assert _outbox(host) == {}  # the job reached a terminal state
        assert host.services.events.emitted == [("data.updated", {})]


def test_kanban_task_completed_records_the_wall_clock_actual(tmp_path):
    plugin = load_plugin()
    board = FakeBoard()
    with TestHost(plugin.plugin, services=FakeServices(
            settings={"epoch_command": FAKE, "epoch_data_dir": str(tmp_path)}), plugin_id="epoch") as host:
        _board_for(plugin, board)
        tid = board.create("Private card", "epoch: 1/2/3h")
        rid = board.claim(tid)
        host.fire_hook(kanban.task.claimed, {**CLAIM, "task_id": tid, "run_id": rid})
        assert plugin.wait_for_inflight(15)
        board.complete(tid, rid, seconds=7200)
        host.fire_hook(kanban.task.completed, {**COMPLETE, "task_id": tid, "run_id": rid})
        assert plugin.wait_for_inflight(15)
    records = [c for c in calls(tmp_path) if c["argv"][0] == "batch-record-actuals"]
    assert len(records) == 1 and records[0]["entries"][0]["actual_hours"] == 2.0
    assert records[0]["entries"][0]["calibration_provenance"] == "auto_wallclock"
    assert sum("[epoch:actual" in b for b in board.bodies(tid)) == 1


def test_hook_payload_fields_are_the_sdk_event_fields():
    """The hook reads ``event.task_id`` / ``board`` / ``run_id``: exactly what ``hermes_sdk.jobs`` carries."""
    event = TaskClaimed(profile_name="dispatcher", board="ops", task_id="t_9", assignee="coder", run_id=4)
    assert (event.task_id, event.board, event.run_id) == ("t_9", "ops", 4)
    assert TaskCompleted(profile_name="coder", task_id="t_9", run_id=4, summary="done").summary == "done"


# ------------------------------------------------------------------ /epoch


@pytest.fixture
def slash(tmp_path, monkeypatch):
    plugin = load_plugin()
    ran = []
    monkeypatch.setattr(plugin, "run_epoch", lambda args, *a, **k: ran.append(list(args)) or {"ok": True, "data": {}})
    return plugin, ran


def test_epoch_command_runs_a_pure_calculator_locally(slash):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(surface="cli"), plugin_id="epoch") as host:
        out = host.run_command("epoch", "pert-estimate --optimistic 1 --most-likely 2 --pessimistic 3")
    assert json.loads(out)["ok"] is True
    assert ran == [["pert-estimate", "--optimistic", "1", "--most-likely", "2", "--pessimistic", "3"]]
    assert host.services.events.emitted == [("data.updated", {})]


def test_epoch_command_refuses_ledger_writes_from_a_gateway(slash):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(surface="telegram"), plugin_id="epoch") as host:
        out = host.run_command("epoch", "record-actual --estimate-id x --actual-hours 2")
        assert host.services.events.emitted == []
    assert "writes the local Epoch ledger and is disabled on gateway platforms" in out
    assert ran == []


def test_epoch_command_gateway_refusal_is_an_opt_in(slash):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(
            surface="telegram", settings={"allow_write_slash_on_gateway": True}), plugin_id="epoch") as host:
        assert json.loads(host.run_command("epoch", "record-actual --estimate-id x --actual-hours 2"))["ok"]
    assert ran == [["record-actual", "--estimate-id", "x", "--actual-hours", "2"]]


def test_epoch_command_refuses_ledger_reads_from_a_gateway(slash):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(surface="discord"), plugin_id="epoch") as host:
        out = host.run_command("epoch", "get-pending-estimates")
    assert "reads the local Epoch ledger" in out and ran == []


@pytest.mark.parametrize("raw", ["serve", "self-improve", "telemetry enable", "data purge", "share-data --output /tmp/x"])
def test_epoch_command_refuses_server_and_data_mutations_everywhere(slash, raw):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(surface="cli"), plugin_id="epoch") as host:
        out = host.run_command("epoch", raw)
    assert "not available from Hermes" in out or "cannot write files" in out
    assert ran == []


def test_epoch_command_usage_and_status(slash):
    plugin, ran = slash
    with TestHost(plugin.plugin, services=FakeServices(surface="cli"), plugin_id="epoch") as host:
        assert "Usage: /epoch" in host.run_command("epoch", "")
        assert "Capabilities -> Plugins" in host.run_command("epoch", "status")
    assert ran == []


# ------------------------------------------------------------------ events


def test_events_emit_is_the_only_desktop_channel():
    plugin = load_plugin()
    with TestHost(plugin.plugin, services=FakeServices(), plugin_id="epoch") as host:
        assert plugin._broadcast_pane_event("data.updated", {}) is True
        assert plugin._broadcast_pane_event("view.set", {"view": "cdf"}) is True
        # Bounded by contract: nothing else may cross, whatever the caller asks for.
        assert plugin._broadcast_pane_event("data.updated", {"text": "private"}) is False
        assert plugin._broadcast_pane_event("view.set", {"view": "nope"}) is False
        assert plugin._broadcast_pane_event("task.text", {"body": "private"}) is False
    assert host.services.events.emitted == [("data.updated", {}), ("view.set", {"view": "cdf"})]
    assert plugin._broadcast_pane_event("data.updated", {}) is False  # no activation, no channel
