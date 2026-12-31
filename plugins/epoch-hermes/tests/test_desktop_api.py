"""Desktop backend (dashboard/plugin_api.py): real Hermes Kanban in a temp HERMES_HOME, a fake Epoch.

Needs Hermes on the path (fastapi + hermes_cli); skipped otherwise.
"""
from __future__ import annotations

import base64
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
    assert plugin._services is None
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
    assert env.plugin._services is None
    assert env.client.get("/api/plugins/epoch/forecast",
                          params={"board": "retired", "task_id": retired}).status_code == 404


def test_fresh_home_is_empty_without_creating_default_board(env):
    from hermes_cli import kanban_db as db

    path = db.kanban_db_path(board="default")
    response = env.client.get("/api/plugins/epoch/tasks")
    assert response.status_code == 200
    data = response.json()
    assert data["tasks"] == [] and data["errors"] == [] and not data["truncated"] and data["total_count"] == 0
    assert data["iterations"] == env.plugin.DEFAULTS["iterations"]
    assert data["boards"] == ["default"]  # advertised, even before initialization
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
    empty = {"matched_count": 0, "median_ratio": None, "p90_valid_count": 0, "p90_hit_count": 0,
             "correction_factor": 1.0, "direction": "collecting"}
    assert env.client.get("/api/plugins/epoch/history").json() == {"items": [], "calibration_summary": empty}
    (env.ledger / "estimates.jsonl").write_text("{not json\n[1,2]\n")
    (env.ledger / "feedback.jsonl").write_text("not json\n")
    assert env.client.get("/api/plugins/epoch/history").json() == {"items": [], "calibration_summary": empty}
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


# ---------------------------------------------------------------- running cards and the ledger

def _running_card(env, title, hours_ago):
    """A claimed card with a live run that started ``hours_ago`` hours ago (the real claim path)."""
    from hermes_cli import kanban_db as db, kanban_db_connect as connect

    conn = connect.connect()
    try:
        task_id = tid(db.create_task(conn, title=title))  # create_task answers with the id
        conn.execute("UPDATE tasks SET status = 'ready' WHERE id = ?", (task_id,))
        conn.commit()
        assert db.claim_task(conn, task_id) is not None
        conn.execute("UPDATE task_runs SET started_at = started_at - ? WHERE id = ?",
                     (int(hours_ago * 3600), db.get_task(conn, task_id).current_run_id))
        conn.commit()
    finally:
        conn.close()
    return task_id


def _ledger(env, runs):
    """Matched (estimate, actual) pairs: ``runs`` are (p50 days, p90 days or None, actual hours)."""
    est = [{"id": f"e{i}", "tool": "monte_carlo_schedule", "inputs": {"tasks": [{"name": f"Run {i}"}]},
            "outputs": {"p50": p50, **({} if p90 is None else {"p90": p90})}} for i, (p50, p90, _) in enumerate(runs)]
    fb = [{"estimateId": f"e{i}", "actualHours": actual, "reportedAt": f"2026-11-{i + 1:02d}"}
          for i, (_, _, actual) in enumerate(runs)]
    (env.ledger / "estimates.jsonl").write_text("\n".join(json.dumps(e) for e in est) + "\n")
    (env.ledger / "feedback.jsonl").write_text("\n".join(json.dumps(f) for f in fb) + "\n")


def test_elapsed_hours_marks_only_cards_with_a_live_run(env):
    plain = tid(env.card("No run epoch: 1/2/3h"))  # status running, but no run has ever started
    live = _running_card(env, "Live epoch: 2/4/6h", hours_ago=5)
    paused = tid(env.card("Paused epoch: 1/2/3h"))
    from hermes_cli import kanban_db_connect as connect
    with closing(connect.connect()) as conn:
        conn.execute("UPDATE tasks SET status = 'review', started_at = ? WHERE id = ?", (int(time.time()) - 7200, paused))
        conn.commit()
    by = {t["id"]: t for t in env.client.get("/api/plugins/epoch/tasks").json()["tasks"]}
    # Created running but never claimed: no run to time. This Hermes leaves the card unstamped (null);
    # an older one stamps its creation, which is then a fraction of a second old.
    assert by[plain]["elapsed_hours"] is None or by[plain]["elapsed_hours"] < 0.2
    assert (by[plain]["started_at"] is None) == (by[plain]["elapsed_hours"] is None)
    assert by[paused]["started_at"] is None and by[paused]["elapsed_hours"] is None  # ran before, not running now
    assert isinstance(by[live]["started_at"], int) and 4.9 < by[live]["elapsed_hours"] < 5.1
    url = "/api/plugins/epoch/forecast"
    plain_forecast = env.client.get(url, params={"task_id": plain}).json()
    assert plain_forecast["elapsed_hours"] is None or plain_forecast["elapsed_hours"] < 0.2
    assert env.client.get(url, params={"task_id": paused}).json()["started_at"] is None
    forecast = env.client.get(url, params={"task_id": live}).json()
    assert forecast["started_at"] == by[live]["started_at"] and 4.9 < forecast["elapsed_hours"] < 5.1
    assert forecast["ok"] and forecast["percentiles_days"]["p50"] == 0.5  # the forecast itself is unchanged


def test_calibration_summary_gate_direction_and_clamp(env):
    def summary(runs):
        _ledger(env, runs)
        return env.client.get("/api/plugins/epoch/history").json()["calibration_summary"]

    assert summary([]) == {"matched_count": 0, "median_ratio": None, "p90_valid_count": 0, "p90_hit_count": 0,
                           "correction_factor": 1.0, "direction": "collecting"}
    # Two runs are under Epoch's three-pair gate: the ratio is reported, the factor stays neutral.
    assert summary([(2, 3, 3.2), (1, 1.5, 1)]) == {"matched_count": 2, "median_ratio": 0.16, "p90_valid_count": 2,
                                                  "p90_hit_count": 2, "correction_factor": 1.0, "direction": "collecting"}
    # Eight runs at a 1.26x median: tight. Two carry no P90 and never count toward the P90 rate;
    # of the six that do, five finished inside it (21.6h = 2.7d is past a 2.5d P90).
    tight = summary([(1, 1.5, 10.08), (2, 3, 20.16), (4, 6, 40.32), (1, None, 10.4), (2, None, 19.2),
                     (3, 4.5, 30.4), (1, 1.3, 8.8), (2, 2.5, 21.6)])
    assert tight == {"matched_count": 8, "median_ratio": 1.26, "p90_valid_count": 6, "p90_hit_count": 5,
                     "correction_factor": 1.26, "direction": "tight"}
    assert summary([(1, 1.5, 0.8), (2, 2.5, 1.6), (3, 3.5, 2.4)])["direction"] == "wide"
    assert summary([(1, 1.5, 0.8), (2, 2.5, 1.6), (3, 3.5, 2.4)])["correction_factor"] == 0.1  # Epoch's floor
    assert summary([(1, 1.5, 8.32), (2, 2.5, 16.64), (3, 3.5, 24.96)])["direction"] == "calibrated"
    assert summary([(1, 1.5, 40), (2, 2.5, 80), (3, 3.5, 120)])["correction_factor"] == 3.0  # Epoch's ceiling
    # The P90 rate counts only runs with a usable P90 (at or above P50); 8h = 1d and 20h = 2.5d are inside.
    mixed = summary([(1, 1.5, 8), (1, 1.5, 16), (2, 2.5, 20), (1, 0.5, 8), (2, -1, 8), (3, None, 8), (2, 2.5, 24)])
    assert (mixed["p90_valid_count"], mixed["p90_hit_count"]) == (4, 2)


def test_unhinted_forecast_offers_a_reference_class_once_three_runs_exist(env):
    card = tid(env.card("No hint"))
    url = "/api/plugins/epoch/forecast"
    first = env.client.get(url, params={"task_id": card}).json()
    assert first["ok"] is False and first["reference_class"] is None and "epoch:" in first["error"]
    assert first["calibration_summary"]["direction"] == "collecting"
    _ledger(env, [(1, 1.5, 8), (2, 2.5, 16), (1, 1.5, 4), (3, 3.5, 24), (2, 2.5, 12), (1, 1.5, 2)])
    offered = env.client.get(url, params={"task_id": card}).json()
    assert offered["ok"] is False and env.calls() == []  # nothing was forecast, nothing ran
    # Actual hours 2, 4, 8, 12, 16, 24: the P25, P50 and P90 of what finished runs took.
    assert offered["reference_class"] == {"count": 6, "optimistic": 5.0, "most_likely": 10.0, "pessimistic": 20.0}
    rc = offered["reference_class"]
    assert env.plugin.find_hint(f"epoch: {rc['optimistic']}/{rc['most_likely']}/{rc['pessimistic']}h", "")[0] == {
        "optimistic": 5.0, "most_likely": 10.0, "pessimistic": 20.0}  # the chip is a hint Epoch parses
    _ledger(env, [(1, 1.5, 8), (2, 2.5, 16)])
    assert env.client.get(url, params={"task_id": card}).json()["reference_class"] is None  # two is under the gate
    _ledger(env, [(1, 1.5, 8)] * 4)
    flat = env.client.get(url, params={"task_id": card}).json()["reference_class"]
    assert flat == {"count": 4, "optimistic": 8.0, "most_likely": 8.0, "pessimistic": 10.0}  # a flat history gets a range


# ---------------------------------------------------------------- queue rollup

ROLLUP = "/api/plugins/epoch/rollup"


def test_rollup_serial_vs_parallel_makespans_shrink_with_workers(env):
    for i in range(6):
        env.card(f"Card {i} epoch: 2/4/8h")
    runs = {w: env.client.get(ROLLUP, params={"workers": w}).json() for w in (1, 2, 4, 8)}
    for w, r in runs.items():
        assert r["ok"] and r["workers"] == w and r["board"] == "default"
        assert r["estimated_cards"] == 6 and r["unhinted_cards"] == 0 and r["errors"] == []
        assert r["iterations"] == 3000 and r["seed"] == 42 and sum(r["histogram"]["counts"]) == 3000
        assert len(r["histogram"]["edges"]) == 21 and r["histogram"]["edges"] == sorted(r["histogram"]["edges"])
        assert r["p10"] <= r["p50"] <= r["p80"] <= r["p90"] <= r["p95"]
        shares = [d["risk_share_pct"] for d in r["drivers"]]
        assert sum(shares) == pytest.approx(100, abs=0.5) and all(s >= 0 for s in shares)
    # In series the makespan is the sum, so six identical cards split the variance six ways. With
    # parallel workers a card's place in the priority order changes its share (a later card starts
    # last and ends the queue more often), so only their sum is fixed.
    assert all(12 < s < 22 for s in [d["risk_share_pct"] for d in runs[1]["drivers"]])
    # The same draws, scheduled by more workers: every percentile of the makespan shrinks or holds.
    for fewer, more in ((1, 2), (2, 4), (4, 8)):
        for k in ("p10", "p50", "p80", "p90", "p95"):
            assert runs[more][k] <= runs[fewer][k] + 1e-9, (fewer, more, k)
    # Serial: six cards whose PERT mean is 4.33h sum to about 26h. Eight workers finish with the slowest card.
    assert 2.8 < runs[1]["p50"] < 3.7 and runs[8]["p50"] < runs[1]["p50"] / 3
    assert env.client.get(ROLLUP).json()["p50"] == runs[1]["p50"]  # the default is one worker, and seeded


def test_rollup_ranks_the_wide_card_first_and_shares_sum_to_100(env):
    for i in range(5):
        env.card(f"Tight {i} epoch: 9/10/11h")
    wide = tid(env.card("Wide epoch: 1/2/40h"))
    drivers = env.client.get(ROLLUP, params={"workers": 2}).json()["drivers"]
    assert len(drivers) == 6
    assert drivers[0]["id"] == wide and drivers[0]["title"] == "Wide epoch: 1/2/40h"  # the card title, verbatim
    assert {d["board"] for d in drivers} == {"default"} and all(d["status"] for d in drivers)
    assert all(a["risk_share_pct"] >= b["risk_share_pct"] for a, b in zip(drivers, drivers[1:]))
    assert drivers[0]["risk_share_pct"] > 50 and all(d["risk_share_pct"] >= 0 for d in drivers)
    assert sum(d["risk_share_pct"] for d in drivers) == pytest.approx(100, abs=0.5)
    assert drivers[0]["spread"] > drivers[-1]["spread"]
    assert all(d["p90"] >= d["p50"] and d["spread"] == pytest.approx(d["p90"] - d["p50"], abs=0.001) for d in drivers)


def test_rollup_counts_unhinted_cards_without_simulating_them_as_zero(env):
    from hermes_cli import kanban_db_boards as boards

    hinted = [tid(env.card(f"Hinted {i} epoch: 2/4/8h")) for i in range(2)]
    bare = [tid(env.card(f"Bare {i}")) for i in range(3)]
    r = env.client.get(ROLLUP).json()
    assert (r["total_cards"], r["total_count"], r["estimated_cards"], r["unhinted_cards"]) == (5, 5, 2, 3)
    assert r["truncated"] is False
    assert {d["id"] for d in r["unhinted_list"]} == set(bare)
    assert all(set(d) == {"id", "title", "status"} for d in r["unhinted_list"])
    assert {d["id"] for d in r["drivers"]} == set(hinted)
    # The same two hinted cards alone draw the same chart: the bare cards add no zero-hour work.
    boards.create_board("ops")
    for i in range(2):
        env.card(f"Hinted {i} epoch: 2/4/8h", board="ops")
    alone = env.client.get(ROLLUP, params={"board": "ops"}).json()
    assert alone["unhinted_cards"] == 0 and alone["estimated_cards"] == 2
    assert (alone["p50"], alone["p90"]) == (r["p50"], r["p90"]) and alone["histogram"] == r["histogram"]


def test_rollup_reports_honest_truncation(env, monkeypatch):
    monkeypatch.setattr(env.api, "MAX_ROLLUP_CARDS", 5)
    for i in range(8):
        env.card(f"Card {i} epoch: 2/4/8h")
    r = env.client.get(ROLLUP).json()
    assert r["truncated"] is True and (r["total_count"], r["total_cards"]) == (8, 8)
    assert r["estimated_cards"] == 5 and len(r["drivers"]) == 5 and sum(r["histogram"]["counts"]) == 3000


def test_rollup_is_read_only_on_a_cold_start(env, monkeypatch):
    from hermes_cli import kanban_db as db, kanban_db_connect as connect

    card = tid(env.card("Cold epoch: 2/4/6h"))
    path = db.kanban_db_path(board="default")
    wal = path.with_name(path.name + "-wal")

    def snapshot():
        return path.read_bytes(), wal.read_bytes() if wal.exists() else None

    before = snapshot()

    def unexpected(*args, **kwargs):
        pytest.fail("Desktop reads must not initialize Kanban or advance its scheduler")

    monkeypatch.setattr(connect, "connect", unexpected)
    monkeypatch.setattr(db, "recompute_ready", unexpected)
    # SQLite itself rejects a write through the Desktop's connection.
    with pytest.raises(sqlite3.OperationalError, match="readonly"), closing(env.api._open_readonly(path, connect)) as conn:
        conn.execute("CREATE TABLE nope (x INTEGER)")
    response = env.client.get(ROLLUP, params={"board": " Default "})
    assert response.status_code == 200
    data = response.json()
    assert data["ok"] and data["board"] == "default" and data["estimated_cards"] == 1 and data["errors"] == []
    assert data["drivers"][0]["id"] == card
    # The board file is byte-for-byte what it was before the read. SQLite may create the WAL-mode
    # index files on a read-only open (as /tasks always has); an empty or absent write log means
    # nothing was written.
    main, log = snapshot()
    assert main == before[0] and log in (None, b"")
    # A board Hermes has not initialized yet is "no such board", and stays uninitialized.
    fresh = db.kanban_db_path(board="fresh")
    assert env.client.get(ROLLUP, params={"board": "fresh"}).status_code == 404
    assert not fresh.exists() and env.plugin._services is None


def test_rollup_validates_board_workers_and_statuses(env):
    from hermes_cli import kanban_db as db, kanban_db_boards as boards
    from hermes_cli import kanban_db_connect as connect

    open_card = tid(env.card("Open epoch: 2/4/8h"))
    done_card = tid(env.card("Done epoch: 2/4/8h"))
    with closing(connect.connect()) as conn:
        conn.execute("UPDATE tasks SET status = 'done' WHERE id = ?", (done_card,))
        conn.commit()
    boards.create_board("retired")
    env.card("Retired epoch: 2/4/8h", board="retired")
    boards.remove_board("retired")
    for params, code in [({"board": "a/b"}, 400), ({"board": "-"}, 400), ({"statuses": "bogus"}, 400),
                         ({"statuses": " , "}, 400), ({"board": "missing"}, 404), ({"board": "retired"}, 404),
                         ({"workers": "two"}, 422)]:
        assert env.client.get(ROLLUP, params=params).status_code == code, params
    assert env.client.get(ROLLUP, params={"workers": 0}).json()["workers"] == 1  # clamped into 1..8
    assert env.client.get(ROLLUP, params={"workers": -3}).json()["workers"] == 1
    assert env.client.get(ROLLUP, params={"workers": 99}).json()["workers"] == 8
    assert env.client.get(ROLLUP, params={"board": "North_Ops"}).status_code == 404  # normalized, then looked up
    default = env.client.get(ROLLUP).json()
    assert default["statuses"] == sorted(db.VALID_STATUSES - env.api.CLOSED_STATUSES)  # open cards only
    assert [d["id"] for d in default["drivers"]] == [open_card] and default["total_cards"] == 1
    done = env.client.get(ROLLUP, params={"statuses": "done"}).json()
    assert done["statuses"] == ["done"] and [d["id"] for d in done["drivers"]] == [done_card]


def test_rollup_applies_the_ledger_correction_and_conditions_running_cards(env):
    card = tid(env.card("Solo epoch: 8/16/40h"))
    base = env.client.get(ROLLUP).json()
    assert base["calibration_factor"] == 1.0 and base["calibration_summary"]["direction"] == "collecting"
    _ledger(env, [(1, 1.5, 10), (2, 2.5, 20), (3, 3.5, 30)])  # every run took 1.25x its likely estimate
    corrected = env.client.get(ROLLUP).json()
    assert corrected["calibration_factor"] == 1.25 and corrected["calibration_summary"]["direction"] == "tight"
    assert corrected["p50"] == pytest.approx(base["p50"] * 1.25, rel=0.01)
    assert corrected["p90"] == pytest.approx(base["p90"] * 1.25, rel=0.01)
    # A card 24h into an 8/16/40h hint has burnt past its median: what is left is the conditional tail.
    _ledger(env, [])
    live = _running_card(env, "Live epoch: 8/16/40h", hours_ago=24)
    driver = next(d for d in env.client.get(ROLLUP).json()["drivers"] if d["id"] == live)
    assert 0.1 < driver["p50"] < 0.6  # about 2.5h left, not the 18h of a fresh draw
    outrun = env.api.simulate_queue([{"id": "x", "optimistic": 8, "most_likely": 16, "pessimistic": 40,
                                      "elapsed_hours": 90}], 1)["percentiles_hours"]
    assert 0 < outrun["p10"] < outrun["p95"] < 32  # past the pessimistic bound, the span replays: never zero


def test_beta_table_draws_match_random_betavariate(env):
    """The rollup samples Beta shapes from a tabulated inverse CDF; it must draw what betavariate draws."""
    import random
    import statistics

    api = env.api
    for o, m, p in [(8, 16, 40), (9, 10, 11), (2, 2, 8), (4, 4, 4), (1, 2, 2), (2, 4, 8)]:
        shape = api._pert_shape(o, m, p)
        if shape is None:
            assert api._sample_card(random.Random(1), o, m, p, 0, 50) == [o] * 50
            continue
        inv = api._beta_quantiles(*shape)
        r1, r2 = random.Random(1), random.Random(1)
        mine = [api._draw(r1, inv) for _ in range(30000)]
        ref = [r2.betavariate(*shape) for _ in range(30000)]
        q = lambda xs, k: sorted(xs)[int(k * len(xs))]
        assert statistics.fmean(mine) == pytest.approx(statistics.fmean(ref), rel=0.02), (o, m, p)
        for k in (0.05, 0.25, 0.5, 0.75, 0.95):
            assert q(mine, k) == pytest.approx(q(ref, k), abs=0.02), (o, m, p, k)
    # Conditioned on T > elapsed, the table agrees with brute-force rejection sampling.
    shape = api._pert_shape(8, 16, 40)
    r = random.Random(5)
    brute = [t - 20 for t in (8 + 32 * r.betavariate(*shape) for _ in range(60000)) if t > 20]
    table = api._sample_card(random.Random(5), 8, 16, 40, 20, 60000)
    assert statistics.fmean(table) == pytest.approx(statistics.fmean(brute), rel=0.05)
    assert sorted(table)[30000] == pytest.approx(sorted(brute)[len(brute) // 2], rel=0.05)


def test_rollup_answers_a_twenty_card_board_in_well_under_its_budget(env):
    """Measured at ~25-40 ms for 20 cards on a developer machine (budget: 150 ms). The bound here is
    loose on purpose, so a slow CI runner cannot turn a timing check into a flaky test; it still
    catches an algorithmic regression, which would cost hundreds of milliseconds."""
    for i in range(20):
        env.card(f"Card {i} epoch: {1 + i % 3}/{4 + i % 5}/{10 + i}h")
    env.client.get(ROLLUP)  # warm: SQLite pages and the Beta tables
    for workers in (1, 4):
        started = time.perf_counter()
        r = env.client.get(ROLLUP, params={"workers": workers}).json()
        elapsed_ms = (time.perf_counter() - started) * 1000
        assert r["estimated_cards"] == 20 and len(r["drivers"]) == 20
        assert elapsed_ms < 600, f"{workers} workers took {elapsed_ms:.0f} ms"


# ---------------------------------------------------------------- icon

ICON = "/api/plugins/epoch/icon"
ICON_CACHE = "private, max-age=3600"  # behind the gateway's auth, so never public; it changes only with a plugin update
DATA_URL = "data:image/png;base64,"


def test_icon_serves_the_shipped_file_as_png(env):
    shipped = (PLUGIN_DIR / "icon.png").read_bytes()
    assert shipped.startswith(b"\x89PNG\r\n\x1a\n")
    r = env.client.get(ICON)
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/png"
    assert r.headers["cache-control"] == ICON_CACHE
    assert r.content == shipped
    # The path is fixed: a query string asking for another file changes nothing.
    again = env.client.get(ICON, params={"path": "../../etc/passwd", "file": "plugin.yaml"})
    assert again.status_code == 200 and again.content == shipped


def test_icon_json_carries_the_same_bytes_as_a_data_url(env):
    r = env.client.get(ICON + ".json")
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/json"
    assert r.headers["cache-control"] == ICON_CACHE
    body = r.json()
    assert body["media_type"] == "image/png"
    assert body["src"].startswith(DATA_URL)
    assert base64.b64decode(body["src"][len(DATA_URL):]) == (PLUGIN_DIR / "icon.png").read_bytes()


def test_icon_needs_neither_kanban_nor_epoch(env, monkeypatch):
    """The mark answers on a cold start: it loads no plugin module and asks no Kanban module."""
    def unplugged(*_):
        raise AssertionError("the icon route reached the plugin or Kanban")

    monkeypatch.setattr(env.api, "_plugin", unplugged)
    monkeypatch.setattr(env.api, "_kanban_modules", unplugged)
    for path in (ICON, ICON + ".json"):
        assert env.client.get(path).status_code == 200


def test_missing_icon_is_a_404_that_names_the_file(env, monkeypatch):
    monkeypatch.setattr(env.api, "ICON_FILE", env.api.PLUGIN_DIR / "no-such-icon.png")
    for path in (ICON, ICON + ".json"):
        r = env.client.get(path)
        assert r.status_code == 404
        assert "icon.png" in r.json()["detail"]
