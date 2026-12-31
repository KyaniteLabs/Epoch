"""The board seam: one ``hermes kanban`` child per operation, mapped back to the tool contract.

``services.tools.call`` only works inside a running tool call, so the hooks reach the board
through Hermes' public CLI. These tests pin the argv, the environment and the ``show --json`` →
``kanban_show`` mapping; ``test_hermes_e2e.py`` runs the real CLI.
"""
from __future__ import annotations

import json
import subprocess

import pytest

from conftest import BareServices, load_plugin

SHOW = {"task": {"id": "t_1", "title": "T", "body": "", "status": "running"},
        "runs": [{"id": 1, "status": "running", "outcome": None, "started_at": 10, "ended_at": None}],
        "comments": [{"author": "a", "body": "b"}], "events": [], "parents": [], "children": []}


class FakeRun:
    """Stands in for ``_run_group`` and records every child the bridge starts."""

    def __init__(self, stdout="", stderr="", returncode=0):
        self.stdout, self.stderr, self.returncode = stdout, stderr, returncode
        self.calls = []

    def __call__(self, cmd, timeout, env):
        self.calls.append({"cmd": cmd, "timeout": timeout, "env": env})
        if isinstance(self.returncode, BaseException):
            raise self.returncode
        return subprocess.CompletedProcess(cmd, self.returncode, self.stdout, self.stderr)


@pytest.fixture
def bridge(plugin, monkeypatch, tmp_path):
    plugin._services = BareServices(state=None, data_dir=tmp_path / "data",
                                    settings={"timeout_seconds": 30})
    plugin._services.profile_home = tmp_path / "profile"
    plugin._launcher = "/opt/hermes/bin/hermes"
    run = FakeRun(stdout=json.dumps(SHOW))
    monkeypatch.setattr(plugin, "_run_group", run)
    return run


def test_show_runs_the_public_cli_with_a_minimal_environment(plugin, bridge, monkeypatch):
    monkeypatch.setenv("HOME", "/home/someone")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("HERMES_KANBAN_HOME", "/boards/shared")
    monkeypatch.setenv("HERMES_PROFILE", "coder")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-must-not-leak")
    monkeypatch.setenv("HERMES_HOME", "/home/someone/.hermes")  # replaced by the serving profile
    monkeypatch.setenv("NODE_OPTIONS", "--require /tmp/evil.js")
    shown = plugin.show_task("t_1", "ops")
    (child,) = bridge.calls
    assert child["cmd"] == ["/opt/hermes/bin/hermes", "kanban", "--board", "ops", "show", "t_1", "--json"]
    env = child["env"]
    assert env["PATH"] == "/usr/bin:/bin" and env["HOME"] == "/home/someone"
    assert env["HERMES_KANBAN_HOME"] == "/boards/shared" and env["HERMES_PROFILE"] == "coder"
    assert env["HERMES_HOME"] == str(plugin._services.profile_home)  # the serving profile, never the launch one
    assert set(env) <= set(plugin._BOARD_ENV_ALLOW) | {"HERMES_HOME"}
    for secret in ("OPENAI_API_KEY", "NODE_OPTIONS", "HERMES_SESSION_PLATFORM", "npm_config_registry"):
        assert secret not in env
    assert child["timeout"] == plugin.BOARD_TIMEOUT_SECONDS
    assert shown["task"]["title"] == "T" and shown["task"]["current_run_id"] == 1


def test_comment_passes_only_the_body_and_board(plugin, bridge):
    plugin.add_comment("t_1", None, "⏱ Epoch estimate P50 4h")
    (child,) = bridge.calls
    assert child["cmd"] == ["/opt/hermes/bin/hermes", "kanban", "comment", "t_1", "⏱ Epoch estimate P50 4h"]


def test_no_board_flag_for_the_default_board(plugin, bridge):
    plugin.show_task("t_1", None)
    assert "--board" not in bridge.calls[0]["cmd"]


@pytest.mark.parametrize("runs, expected", [
    ([{"id": 1, "status": "running"}], 1),
    ([{"id": 1, "status": "stale", "outcome": "stale"}, {"id": 2, "status": "running"}], 2),
    ([{"id": 1, "status": "done", "outcome": "completed"}], None),  # finished: no current run
    ([{"id": 1, "status": "running"}, {"id": 2, "status": "running"}], None),  # inconsistent: claim nothing
    ([], None),
    (None, None),
])
def test_current_run_is_the_one_run_still_running(plugin, runs, expected):
    assert plugin._as_tool_show({**SHOW, "runs": runs})["task"]["current_run_id"] == expected


def test_a_non_zero_exit_is_a_board_error_with_the_cli_message(plugin, bridge):
    bridge.returncode, bridge.stderr, bridge.stdout = 2, "kanban: task t_x not found", ""
    with pytest.raises(plugin.BoardError, match=r"kanban_show: kanban: task t_x not found"):
        plugin.show_task("t_x", None)


def test_a_timeout_is_a_board_error(plugin, bridge):
    bridge.returncode = subprocess.TimeoutExpired(["hermes"], 30)
    with pytest.raises(plugin.BoardError, match="timed out after 30s"):
        plugin.show_task("t_1", None)


def test_unparseable_show_output_is_a_board_error(plugin, bridge):
    bridge.stdout = "kanban: board unavailable"
    with pytest.raises(plugin.BoardError, match="no task record"):
        plugin.show_task("t_1", None)


def test_a_missing_launcher_is_reported_not_raised_into_hermes(plugin, bridge):
    plugin._launcher = None
    with pytest.raises(plugin.BoardError, match="hermes CLI was not found on PATH"):
        plugin.show_task("t_1", None)
    assert bridge.calls == []


def test_an_inactive_plugin_has_no_board(plugin):
    with pytest.raises(plugin.BoardError, match="plugin not active"):
        plugin.show_task("t_1", None)


def test_launcher_is_found_on_path_else_beside_the_interpreter(plugin, monkeypatch, tmp_path):
    monkeypatch.setattr(plugin.shutil, "which", lambda name: "/usr/local/bin/hermes")
    assert plugin._find_hermes() == "/usr/local/bin/hermes"
    monkeypatch.setattr(plugin.shutil, "which", lambda name: None)
    monkeypatch.setattr(plugin.sys, "executable", str(tmp_path / "bin" / "python"))
    assert plugin._find_hermes() is None
    suffix = ".exe" if plugin.os.name == "nt" else ""
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin" / f"hermes{suffix}").write_text("")
    assert plugin._find_hermes() == str(tmp_path / "bin" / f"hermes{suffix}")


def test_services_tools_call_is_not_used_for_the_board():
    """The SDK's tool call needs a live tool-call grant; hooks have none. Keep it out of the hooks."""
    src = (load_plugin().__file__ or "")
    text = __import__("pathlib").Path(src).read_text()
    assert "tools.call(" not in text and "dispatch_tool(" not in text
    assert "_BOARD_TOOLS" in text
