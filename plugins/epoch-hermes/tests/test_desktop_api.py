"""Desktop backend (dashboard/plugin_api.py): real Hermes Kanban in a temp HERMES_HOME, a fake Epoch.

Needs Hermes on the path (fastapi + hermes_cli); skipped otherwise.
"""
from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import textwrap
import time
import uuid
from contextlib import closing
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("hermes_cli.kanban_db")
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

PLUGIN_DIR = Path(__file__).resolve().parent.parent

FAKE = textwrap.dedent('''
    import json, os, sys
    argv = sys.argv[1:]
    with open(os.environ["LOG"], "a") as f:
        f.write(json.dumps({"argv": argv, "data_dir": os.environ.get("EPOCH_DATA_DIR"),
                            "telemetry": os.environ.get("EPOCH_TELEMETRY")}) + "\\n")
    mode = os.environ.get("MODE", "")
    if mode == "old" and "--distribution" in argv:
        print(json.dumps({"ok": False, "error": {"message": "error: unknown option '--seed'"}})); sys.exit(1)
    if mode == "boom":
        print("kaboom", file=sys.stderr); sys.exit(2)
    task = json.loads(argv[argv.index("--tasks") + 1])[0]
    ml = float(task["most_likely"])
    data = {"p10": ml * .8, "p50": str(ml), "p80": ml * 1.2, "p90": ml * 1.3, "p95": ml * 1.4,
            "estimatedCost": 4036142.14,
            "riskEvents": [{"description": "Task ran over 1.5x its PERT expected time", "probability": 0.27, "impactDays": 0.31},
                           "junk", {"description": 5}]}
    if "--distribution" in argv:
        data["distribution"] = {"edges": [ml * .5, ml, ml * 1.5, ml * 2], "counts": [10, 70, 20], "p50Bin": 1, "p90Bin": 2}
        if mode == "badhist":
            data["distribution"] = {"edges": [3, 2, 1], "counts": [1, "x"]}
    print(json.dumps({"ok": True, "data": data}))
''')


@pytest.fixture
def env(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(home))
    monkeypatch.delenv("HERMES_KANBAN_DB", raising=False)
    monkeypatch.delenv("HERMES_KANBAN_BOARD", raising=False)
    monkeypatch.delenv("EPOCH_DATA_DIR", raising=False)
    fake = tmp_path / "fake.py"
    fake.write_text(FAKE)
    log = tmp_path / "calls.jsonl"
    ledger = tmp_path / "ledger"
    ledger.mkdir()

    name = f"epoch_desktop_api_{uuid.uuid4().hex[:8]}"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "dashboard" / "plugin_api.py")
    api = importlib.util.module_from_spec(spec)
    sys.modules[name] = api
    spec.loader.exec_module(api)
    api._cache.clear()
    # Isolate the entry point from registered copies loaded by other tests in this process.
    # The router still loads the real source and resolves settings through its cold-start path.
    api.PLUGIN_DIR = tmp_path / "epoch"
    api.PLUGIN_DIR.mkdir()
    (api.PLUGIN_DIR / "__init__.py").write_bytes((PLUGIN_DIR / "__init__.py").read_bytes())
    plugin = api._plugin()
    assert plugin._ctx is None
    config = home / "config.yaml"

    def set_mode(mode=""):
        config.write_text(json.dumps({"plugins": {"entries": {"epoch": {"settings": {
            "epoch_command": f"env LOG={log} MODE={mode} {sys.executable} {fake}",
            "epoch_data_dir": str(ledger),
        }}}}}))
        api._cache.clear()

    set_mode()
    app = FastAPI()
    app.include_router(api.router, prefix="/api/plugins/epoch")

    from hermes_cli import kanban_db as kdb
    from hermes_cli import kanban_db_connect as kbc

    def card(title, body="", board=None):
        conn = kbc.connect(board=board)
        try:
            return kdb.create_task(conn, title=title, body=body)
        finally:
            conn.close()

    def calls():
        return [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []

    with TestClient(app) as client:
        yield type("E", (), dict(client=client, card=staticmethod(card), calls=staticmethod(calls),
                                 ledger=ledger, api=api, plugin=plugin, set_mode=staticmethod(set_mode)))
    sys.modules.pop(name, None)
    sys.modules.pop(api._PRIVATE, None)


def tid(t):
    return t if isinstance(t, str) else t.id


def test_tasks_lists_open_cards_with_hints(env):
    a = tid(env.card("Ship export epoch: 8/16/40h"))
    b = tid(env.card("No hint here"))
    c = tid(env.card("Bad hint", "epoch: 9/2/1"))
    r = env.client.get("/api/plugins/epoch/tasks").json()
    by = {t["id"]: t for t in r["tasks"]}
    assert set(by) >= {a, b, c}
    assert by[a]["hint"] == {"optimistic": 8.0, "most_likely": 16.0, "pessimistic": 40.0}
    assert by[b]["hint"] is None and by[b]["hint_error"] is None
    assert by[c]["hint"] is None and by[c]["hint_error"]
    assert r["tasks"][0]["id"] == a  # cards with a hint lead
    assert r["errors"] == []


def test_cold_start_reads_all_active_boards_without_advancing_overdue_tasks(env, monkeypatch):
    from hermes_cli import kanban_db as db, kanban_db_boards as boards, kanban_db_connect as connect

    home_card = tid(env.card("Default epoch: 1/2/3h"))
    boards.create_board("North_Ops")
    overdue = tid(env.card("Scheduled card", "epoch: 2/4/6h", board="north_ops"))
    boards.create_board("retired")
    retired = tid(env.card("Archived-board card", board="retired"))
    boards.remove_board("retired")
    with closing(connect.connect(board="north_ops")) as conn:
        # Older Hermes releases park the task and retain the reason. Timer-aware releases
        # also parse the reason into an overdue deadline the dispatcher could wake.
        assert db.schedule_task(conn, overdue, reason="SCHEDULED_UNTIL=2000-01-01T00:00:00Z")
        task = db.get_task(conn, overdue)
        if hasattr(task, "scheduled_until"):
            assert 0 < task.scheduled_until < time.time()

    path = db.kanban_db_path(board="north_ops")

    def snapshot():
        with closing(sqlite3.connect(path)) as conn:
            status = conn.execute("SELECT status FROM tasks WHERE id = ?", (overdue,)).fetchone()[0]
            events = conn.execute("SELECT COUNT(*) FROM task_events").fetchone()[0]
            return status, events

    def unexpected(*args, **kwargs):
        pytest.fail("Desktop reads must not initialize Kanban or advance its scheduler")

    monkeypatch.setattr(connect, "connect", unexpected)
    monkeypatch.setattr(db, "recompute_ready", unexpected)
    before = snapshot()
    response = env.client.get("/api/plugins/epoch/tasks")
    assert response.status_code == 200
    data = response.json()
    assert not data["errors"] and not data["truncated"]
    assert data["total_count"] == 2
    assert {t["id"]: t["board"] for t in data["tasks"]} == {home_card: "default", overdue: "north_ops"}
    scheduled = next(t for t in data["tasks"] if t["id"] == overdue)
    assert scheduled["status"] == "scheduled"
    assert scheduled["hint"] == {"optimistic": 2, "most_likely": 4, "pessimistic": 6}

    response = env.client.get("/api/plugins/epoch/forecast", params={"board": " North_Ops ", "task_id": overdue})
    assert response.status_code == 200
    forecast = response.json()
    assert forecast["ok"] and forecast["board"] == "north_ops" and forecast["status"] == "scheduled"
    assert forecast["percentiles_days"]["p50"] == 0.5
    assert snapshot() == before
    assert env.plugin._ctx is None
    assert env.client.get("/api/plugins/epoch/forecast",
                          params={"board": "retired", "task_id": retired}).status_code == 404


def test_fresh_home_is_empty_without_creating_default_board(env):
    from hermes_cli import kanban_db as db

    path = db.kanban_db_path(board="default")
    response = env.client.get("/api/plugins/epoch/tasks")
    assert response.status_code == 200
    assert response.json() == {"tasks": [], "errors": [], "truncated": False, "total_count": 0,
                               "iterations": env.plugin.DEFAULTS["iterations"]}
    assert not path.exists()


def test_tasks_report_exact_global_truncation_and_keep_hinted_cards(env):
    from hermes_cli import kanban_db_boards as boards

    boards.create_board("ops")
    for i in range(202):
        env.card(f"Unestimated card {i}")
    keep = tid(env.card("Highest priority epoch: 1/2/3h", board="ops"))
    data = env.client.get("/api/plugins/epoch/tasks").json()
    assert data["truncated"] is True
    assert data["total_count"] == 203
    assert len(data["tasks"]) == 200
    assert data["tasks"][0]["id"] == keep
    assert data["errors"] == []


def test_corrupt_board_is_reported_without_hiding_other_boards(env):
    from hermes_cli import kanban_db as db, kanban_db_boards as boards

    healthy = tid(env.card("Healthy epoch: 1/2/3h"))
    boards.create_board("ops")
    db.kanban_db_path(board="ops").write_text("not a SQLite database")
    data = env.client.get("/api/plugins/epoch/tasks").json()
    assert [t["id"] for t in data["tasks"]] == [healthy]
    assert data["errors"] == ["ops: file is not a database"]


def test_task_read_errors_surface_instead_of_missing_hints(env, monkeypatch):
    from hermes_cli import kanban_db as db

    card = tid(env.card("Hint in body", "epoch: 2/4/6h"))

    def busy(*args, **kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(db, "list_tasks", busy)
    data = env.client.get("/api/plugins/epoch/tasks").json()
    assert data["tasks"] == [] and data["errors"] == ["default: database is locked"]

    monkeypatch.setattr(db, "get_task", busy)
    data = env.client.get("/api/plugins/epoch/forecast", params={"task_id": card}).json()
    assert data["ok"] is False and data["errors"] == [f"default / {card}: database is locked"]
    assert env.calls() == []


def test_tasks_are_not_hidden_behind_done_cards(env):
    from hermes_cli import kanban_db as kdb
    from hermes_cli import kanban_db_connect as kbc
    conn = kbc.connect()
    try:
        for i in range(env.api.MAX_TASKS + 5):
            done = kdb.create_task(conn, title=f"old {i}")
            conn.execute("UPDATE tasks SET status = 'done' WHERE id = ?", (tid(done),))
        conn.commit()
    finally:
        conn.close()
    fresh = tid(env.card("Newest open card epoch: 1/2/3h"))
    ids = [t["id"] for t in env.client.get("/api/plugins/epoch/tasks").json()["tasks"]]
    assert fresh in ids and len(ids) == 1


def test_forecast_runs_in_a_throwaway_data_dir(env):
    a = tid(env.card("Ship export epoch: 8/16/40h"))
    r = env.client.get("/api/plugins/epoch/forecast", params={"board": "default", "task_id": a}).json()
    assert r["ok"] is True
    assert r["percentiles_days"]["p50"] == 2.0  # 16h / 8, string coerced
    assert r["distribution"]["counts"] == [10, 70, 20]
    assert "estimatedCost" not in json.dumps(r)
    assert r["risks"] == [{"description": "Task ran over 1.5x its PERT expected time",
                           "probability": 0.27, "impact_days": 0.31}]  # the CLI says impactDays
    call, = env.calls()
    assert "--distribution" in call["argv"] and call["argv"][call["argv"].index("--seed") + 1] == "42"
    assert call["data_dir"] != str(env.ledger) and not Path(call["data_dir"]).exists()  # gone after the run
    assert call["telemetry"] == "0"
    assert list(env.ledger.iterdir()) == []  # viewing never writes the real ledger


def test_forecast_is_cached_per_triple(env):
    a = tid(env.card("One epoch: 1/2/3h"))
    b = tid(env.card("Two epoch: 1/2/3h"))
    for t in (a, b, a):
        assert env.client.get("/api/plugins/epoch/forecast", params={"task_id": t}).json()["ok"]
    assert len(env.calls()) == 1


def test_old_epoch_falls_back_without_distribution(env):
    env.set_mode("old")
    a = tid(env.card("Ship epoch: 8/16/40h"))
    r = env.client.get("/api/plugins/epoch/forecast", params={"task_id": a}).json()
    assert r["ok"] and r["distribution"] is None and r["needs_epoch_0_8"] and r["seed"] is None
    assert len(env.calls()) == 2


def test_malformed_histogram_is_dropped(env):
    env.set_mode("badhist")
    a = tid(env.card("Ship epoch: 8/16/40h"))
    r = env.client.get("/api/plugins/epoch/forecast", params={"task_id": a}).json()
    assert r["ok"] and r["distribution"] is None


def test_epoch_failure_is_an_error_not_a_crash(env):
    env.set_mode("boom")
    a = tid(env.card("Ship epoch: 8/16/40h"))
    r = env.client.get("/api/plugins/epoch/forecast", params={"task_id": a})
    assert r.status_code == 200 and r.json()["ok"] is False and "exited 2" in r.json()["error"]


def test_forecast_without_hint_says_how(env):
    a = tid(env.card("No hint"))
    r = env.client.get("/api/plugins/epoch/forecast", params={"task_id": a}).json()
    assert r["ok"] is False and "epoch:" in r["error"]
    assert env.calls() == []


def test_forecast_carries_the_estimate_posted_on_claim(env):
    """The page compares the live spread with the P50/P90 Epoch posted when the card was claimed."""
    a = tid(env.card("Ship epoch: 8/16/40h"))
    bindings = env.ledger / env.plugin.BINDINGS_FILE
    url = "/api/plugins/epoch/forecast"
    assert env.client.get(url, params={"task_id": a}).json()["posted"] is None  # never estimated
    bindings.write_text(json.dumps({
        f"default:{a}:1": {"estimate_comment_body": "P50 4.0h · P90 6.5h"},
        f"-:{a}:2": {"estimate_comment_body": "P50 9.0h · P90 9.5h"},
    }))
    assert env.client.get(url, params={"task_id": a}).json()["posted"] == {
        "board": "default", "p50_hours": 4.0, "p90_hours": 6.5}
    bindings.write_text(json.dumps({"ops:%s:2" % a: {"estimate_comment_body": "P50 9.0h · P90 9.5h"}}))
    assert env.client.get(url, params={"task_id": a}).json()["posted"] is None  # another board's card


@pytest.mark.parametrize("params,code", [
    ({"task_id": ""}, 400), ({"task_id": "../../etc/passwd"}, 400), ({"task_id": "t_1", "board": "a/b"}, 400),
    ({"task_id": "t_1", "board": "-"}, 400), ({"task_id": "x" * 200}, 400), ({"task_id": "t_doesnotexist"}, 404),
])
def test_forecast_rejects_bad_refs(env, params, code):
    assert env.client.get("/api/plugins/epoch/forecast", params=params).status_code == code


def test_history_joins_estimates_with_actuals(env):
    est = [
        {"id": "e1", "tool": "monte_carlo_schedule", "inputs": {"tasks": json.dumps([{"name": "Webhook retries"}])},
         "outputs": {"p50": "1.5", "p90": 2.4}},
        {"id": "e2", "tool": "monte_carlo_schedule", "inputs": {"tasks": [{"name": "A"}, {"name": "B"}]},
         "outputs": {"p50": 3}},
        {"id": "e3", "tool": "reference_class_estimate", "outputs": {"p50": 1}},
        {"id": "e4", "tool": "monte_carlo_schedule", "outputs": {"p50": 1}},  # no actual
    ]
    (env.ledger / "estimates.jsonl").write_text("\n".join(json.dumps(e) for e in est) + "\nnot json\n")
    fb = [{"estimateId": "e1", "actualHours": 16, "reportedAt": "2026-11-02"},
          {"estimateId": "e2", "actualHours": 4, "reportedAt": "2026-11-05"},
          {"estimateId": "e3", "actualHours": 4, "reportedAt": "2026-11-06"},
          {"estimateId": "e1x", "actualHours": -1}]
    (env.ledger / "feedback.jsonl").write_text("\n".join(json.dumps(f) for f in fb) + "\n")
    items = env.client.get("/api/plugins/epoch/history").json()["items"]
    assert [i["name"] for i in items] == ["A +1", "Webhook retries"]
    assert items[1] == {"name": "Webhook retries", "p50_days": 1.5, "p90_days": 2.4, "actual_days": 2.0,
                        "reported_at": "2026-11-02"}
    assert items[0]["p90_days"] is None


def test_history_and_badges_survive_missing_or_corrupt_files(env):
    assert env.client.get("/api/plugins/epoch/history").json() == {"items": []}
    assert env.client.get("/api/plugins/epoch/badges").json() == {"tasks": {}}
    (env.ledger / env.plugin.BINDINGS_FILE).write_text("{not json")
    assert env.client.get("/api/plugins/epoch/badges").json() == {"tasks": {}}
    (env.ledger / env.plugin.BINDINGS_FILE).write_text("[1,2]")
    assert env.client.get("/api/plugins/epoch/badges").json() == {"tasks": {}}


def test_badges_take_the_newest_run(env):
    bindings = {
        "default:t_a:1": {"estimate_comment_body": "[epoch:estimate ref=x] Epoch estimate: P50 4.0h · P90 6.5h"},
        "default:t_a:3": {"estimate_comment_body": "Epoch estimate: P50 5.0h · P90 7.5h"},
        "ops:t_b:2": {"estimate_comment_body": "P50 1.0h · P90 2.0h"},
        "default:t_c:1": {"ref": "x"},
        "junk": {"estimate_comment_body": "P50 1.0h · P90 2.0h"},
        "default:t_d:1": "not a dict",
    }
    (env.ledger / env.plugin.BINDINGS_FILE).write_text(json.dumps(bindings))
    got = env.client.get("/api/plugins/epoch/badges").json()["tasks"]
    assert got == {"t_a": {"board": "default", "p50_hours": 5.0, "p90_hours": 7.5},
                   "t_b": {"board": "ops", "p50_hours": 1.0, "p90_hours": 2.0}}


def test_badges_normalize_board_before_deduplicating_and_keep_posted_estimate(env):
    from hermes_cli import kanban_db_boards as boards

    boards.create_board("north_ops")
    task = tid(env.card("Ship epoch: 8/16/40h", board="north_ops"))
    bindings = {
        f"north_ops:{task}:1": {"estimate_comment_body": "P50 3.0h · P90 5.0h"},
        f"North_Ops:{task}:2": {"estimate_comment_body": "P50 4.0h · P90 6.5h"},
    }
    (env.ledger / env.plugin.BINDINGS_FILE).write_text(json.dumps(bindings))
    expected = {"board": "north_ops", "p50_hours": 4.0, "p90_hours": 6.5}
    assert env.client.get("/api/plugins/epoch/badges").json()["tasks"] == {task: expected}
    forecast = env.client.get("/api/plugins/epoch/forecast", params={"board": "north_ops", "task_id": task})
    assert forecast.json()["posted"] == expected


def test_badges_ignore_invalid_board_slugs(env):
    bindings = {
        "default:t_a:1": {"estimate_comment_body": "P50 1.0h · P90 2.0h"},
        "bad/slug:t_a:2": {"estimate_comment_body": "P50 3.0h · P90 4.0h"},
        "bad/slug:t_b:1": {"estimate_comment_body": "P50 5.0h · P90 6.0h"},
    }
    (env.ledger / env.plugin.BINDINGS_FILE).write_text(json.dumps(bindings))
    assert env.client.get("/api/plugins/epoch/badges").json()["tasks"] == {
        "t_a": {"board": "default", "p50_hours": 1.0, "p90_hours": 2.0},
    }


def test_badge_regex_matches_what_the_plugin_posts(env):
    settings = env.api._settings(env.plugin)
    out = env.plugin._monte_carlo("Ship", {"optimistic": 8.0, "most_likely": 16.0, "pessimistic": 40.0}, "hint", settings)
    m = env.api._BODY_PCT_RE.search(out["summary"])
    assert m and env.api._to_hours(*m.group(1, 2)) == 16.0 and env.api._to_hours(*m.group(3, 4)) == 20.8


def test_sub_hour_estimates_badge_in_minutes(env):
    settings = env.api._settings(env.plugin)
    out = env.plugin._monte_carlo("Typo", {"optimistic": 0.1, "most_likely": 0.25, "pessimistic": 0.5}, "hint", settings)
    assert "P50 15m" in out["summary"] and "0.0h" not in out["summary"]
    bindings = {"default:t_m:1": {"estimate_comment_body": out["summary"]},
                "default:t_n:1": {"estimate_comment_body": "P50 45m · P90 1.5h"}}
    (env.ledger / env.plugin.BINDINGS_FILE).write_text(json.dumps(bindings))
    got = env.client.get("/api/plugins/epoch/badges").json()["tasks"]
    assert got["t_m"]["p50_hours"] == 0.25
    assert got["t_n"] == {"board": "default", "p50_hours": 0.75, "p90_hours": 1.5}


def test_same_task_id_on_two_boards_gets_no_badge(env):
    """Desktop decorates by card id only, so a task id bound on two boards is ambiguous:
    no badge beats the other board's estimate on the wrong card."""
    bindings = {
        "alpha:same-task:1": {"estimate_comment_body": "P50 1.0h · P90 2.0h"},
        "beta:same-task:2": {"estimate_comment_body": "P50 99.0h · P90 120.0h"},
        "alpha:solo:1": {"estimate_comment_body": "P50 3.0h · P90 4.0h"},
    }
    (env.ledger / env.plugin.BINDINGS_FILE).write_text(json.dumps(bindings))
    got = env.client.get("/api/plugins/epoch/badges").json()["tasks"]
    assert got == {"solo": {"board": "alpha", "p50_hours": 3.0, "p90_hours": 4.0}}
