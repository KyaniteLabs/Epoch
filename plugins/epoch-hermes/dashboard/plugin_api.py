"""Epoch Desktop backend, mounted at /api/plugins/epoch/.

GET /tasks                      open Kanban cards on the listed boards, and the `epoch: o/m/p` hint each carries
GET /forecast?board=&task_id=   Monte Carlo for one card's hint, with the histogram when Epoch is >= 0.8
GET /history                    estimate vs actual for runs this plugin recorded in its ledger
GET /badges                     P50/P90 per task id, read from the estimates this plugin posted

Every board read goes through Hermes' public plugin surface, ``ctx.dispatch_tool`` (``kanban_list``
and ``kanban_show``), the same calls the hooks make; nothing here imports a Hermes internal. A
forecast runs against a throwaway EPOCH_DATA_DIR, so looking at a chart never adds a row to the
ledger; /history and /badges only read the ledger and the run bindings.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import tempfile
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException

PLUGIN_DIR = Path(__file__).resolve().parent.parent
PLUGIN_ID = "epoch"
SEED = 42
DEFAULT_BOARD = "default"
# Every Hermes board column except `done`. kanban_list takes one status per call and refuses a name
# it does not know, so a busy board's open cards never fall off behind its finished ones.
OPEN_STATUSES = ("triage", "todo", "scheduled", "ready", "running", "blocked", "review")
LIST_LIMIT = 200  # kanban_list's ceiling per call
MAX_TASKS = 300
HISTORY_KEEP = 12
HISTORY_TAIL_BYTES = 4 * 1024 * 1024  # read_history looks only at the newest few MB of each ledger file
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
_BOARD_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
# Hours ("4.0h"), or whole minutes below an hour ("25m").
_BODY_PCT_RE = re.compile(r"P50 ([\d.]+)([hm])\s*·\s*P90 ([\d.]+)([hm])")
_PRIVATE = "_epoch_hermes_desktop_backend"
_cache: "OrderedDict[tuple, Dict[str, Any]]" = OrderedDict()
_cache_lock = threading.Lock()

router = APIRouter()


def _plugin():
    """The loaded Epoch plugin module (its registered ``_ctx`` resolves settings), else a private copy."""
    target = (PLUGIN_DIR / "__init__.py").resolve()
    fallback = None
    for module in list(sys.modules.values()):
        filename = getattr(module, "__file__", None)
        if not filename:
            continue
        try:
            if Path(filename).resolve() != target:
                continue
        except OSError:
            continue
        if getattr(module, "_ctx", None) is not None:
            return module
        fallback = fallback or module
    return fallback if fallback is not None else _private()


def _private():
    """A private copy of the plugin module, for a host that has not loaded the plugin itself."""
    spec = importlib.util.spec_from_file_location(_PRIVATE, (PLUGIN_DIR / "__init__.py").resolve())
    mod = importlib.util.module_from_spec(spec)
    sys.modules[_PRIVATE] = mod
    try:
        spec.loader.exec_module(mod)
    except BaseException:
        sys.modules.pop(_PRIVATE, None)
        raise
    return mod


def _iterations(mod, settings: Dict[str, Any]) -> int:
    """The configured simulation count, or the default when the setting is not a number."""
    try:
        return int(settings.get("iterations") or mod.DEFAULTS["iterations"])
    except (TypeError, ValueError):
        return int(mod.DEFAULTS["iterations"])


def _settings(mod) -> Dict[str, Any]:
    if getattr(mod, "_ctx", None) is not None:
        return mod.snapshot_settings()
    out = dict(mod.DEFAULTS)
    try:
        from hermes_cli.config import load_config_readonly  # type: ignore

        entry = ((load_config_readonly() or {}).get("plugins") or {}).get("entries", {}).get(PLUGIN_ID) or {}
        for key, val in (entry.get("settings") or {}).items():
            if key in out and val is not None:
                out[key] = val
    except Exception:  # noqa: BLE001 - outside Hermes the defaults stand
        pass
    return out


class KanbanUnavailable(RuntimeError):
    """Hermes has no kanban tools this plugin can call."""


def _call(mod, tool: str, args: Dict[str, Any]) -> Dict[str, Any]:
    """One kanban tool call through the registered plugin's ``ctx.dispatch_tool``."""
    if getattr(getattr(mod, "_ctx", None), "dispatch_tool", None) is None:
        raise KanbanUnavailable("plugin not registered")
    try:
        return mod._kanban(tool, args)
    except mod.BoardError as exc:
        text = str(exc)
        if text.startswith(f"{tool} unavailable") or "Unknown tool" in text:
            raise KanbanUnavailable(text) from exc
        raise


def _reason(tool: str, exc: Exception) -> str:
    """A tool error without its ``tool: `` prefixes (Hermes and the plugin each add one)."""
    text, prefix = str(exc), f"{tool}: "
    while text.startswith(prefix):
        text = text[len(prefix):]
    return text[:300]


def _binding_boards(bindings_path: Path) -> List[str]:
    try:
        data = json.loads(bindings_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict):
        return []
    return [key.split(":", 1)[0] for key, val in data.items()
            if isinstance(val, dict) and key.count(":") >= 2]


def _boards(mod, settings: Dict[str, Any]) -> List[str]:
    """``default``, then every other board Epoch has posted an estimate on or the ``boards`` setting names.

    Hermes has no public way to list boards. A board therefore appears here once Epoch has estimated
    one of its cards, or as soon as a person adds its slug to ``boards``. A listed board that does not
    exist is reported by name under ``errors`` (see ``list_open_tasks``), never dropped."""
    data_dir = mod._epoch_data_dir(settings)
    found = [DEFAULT_BOARD, *_binding_boards(data_dir / mod.BINDINGS_FILE),
             *re.split(r"[,\s]+", str(settings.get("boards") or ""))]
    boards: List[str] = []
    for board in found:
        if board and board not in boards and _BOARD_RE.match(board):
            boards.append(board)
    return boards


def _hint_fields(mod, title: str, body: str = "") -> Dict[str, Any]:
    hint, problem = mod.find_hint(title or "", body or "")
    return {"hint": hint, "hint_error": problem}


def _body(mod, board: str, task_id: str) -> str:
    """A card's body. kanban_list rows carry the title only, and a hint may sit in the body."""
    try:
        task = _call(mod, "kanban_show", {"task_id": task_id, "board": board}).get("task")
    except mod.BoardError:  # noqa: BLE001 - listed a moment ago and unreadable now: the title decides
        return ""
    return str((task or {}).get("body") or "")


def list_open_tasks(mod, boards: Optional[List[str]] = None) -> Dict[str, Any]:
    tasks: List[Dict[str, Any]] = []
    errors: List[str] = []
    for board in boards or [DEFAULT_BOARD]:
        rows: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        for status in OPEN_STATUSES:
            try:
                listed = _call(mod, "kanban_list", {"board": board, "status": status, "limit": LIST_LIMIT})
            except mod.BoardError as exc:
                # A status this Hermes no longer names is skipped; its cards cannot be listed either way.
                if "status must be" in str(exc):
                    continue
                errors.append(f"{board}: {_reason('kanban_list', exc)}")
                break
            for t in listed.get("tasks") or []:
                if isinstance(t, dict) and isinstance(t.get("id"), str):
                    rows[t["id"]] = t
        else:
            for t in rows.values():
                # The title decides first. Only a card whose title carries no hint attempt needs its body.
                fields = _hint_fields(mod, t.get("title"))
                if fields["hint"] is None and fields["hint_error"] is None:
                    fields = _hint_fields(mod, t.get("title"), _body(mod, board, t["id"]))
                tasks.append({"board": board, "id": t["id"], "title": t.get("title") or t["id"],
                              "status": t.get("status"), "priority": t.get("priority") or 0, **fields})
    tasks.sort(key=lambda t: (t["hint"] is None, -int(t["priority"] or 0), t["title"].lower()))
    return {"tasks": tasks[:MAX_TASKS], "errors": errors}


def _get_task(mod, board: str, task_id: str) -> Optional[Dict[str, Any]]:
    return _call(mod, "kanban_show", {"task_id": task_id, "board": board}).get("task")


def _num(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def _valid_distribution(d: Any) -> Optional[Dict[str, Any]]:
    """The 0.8 histogram, or None when it is missing or malformed (never trust its shape)."""
    if not isinstance(d, dict):
        return None
    edges = [_num(x) for x in d.get("edges") or []]
    counts = d.get("counts") or []
    if len(edges) < 2 or len(counts) != len(edges) - 1 or None in edges:
        return None
    if any(b < a for a, b in zip(edges, edges[1:])):
        return None
    if not all(isinstance(c, int) and not isinstance(c, bool) and c >= 0 for c in counts):
        return None
    return {"edges": edges, "counts": counts}


def run_forecast(mod, settings: Dict[str, Any], title: str, triple: Dict[str, float]) -> Dict[str, Any]:
    """One Monte Carlo run for a triple (hours), in a throwaway data dir. Cached per triple."""
    iterations = _iterations(mod, settings)
    key = (triple["optimistic"], triple["most_likely"], triple["pessimistic"], iterations,
           str(settings.get("epoch_command")))
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    task = {"name": (title or "task")[:80],
            **{k: round(v / mod.WORKDAY_HOURS, 6) for k, v in triple.items()}}
    base = ["monte-carlo-schedule", "--tasks", json.dumps([task]), "--iterations", str(iterations)]
    with tempfile.TemporaryDirectory(prefix="epoch-desktop-") as scratch:
        run_settings = {**settings, "epoch_data_dir": scratch}
        res = mod.run_epoch(base + ["--seed", str(SEED), "--distribution"], run_settings)
        old_cli = False
        if not res.get("ok") and re.search(r"unknown option|distribution|seed", mod._error_text(res), re.I):
            old_cli = True
            res = mod.run_epoch(base, run_settings)
    if not res.get("ok") or not isinstance(res.get("data"), dict):
        return {"ok": False, "error": mod._error_text(res)[:300]}
    d = res["data"]
    pct = {k: _num(d.get(k)) for k in ("p10", "p50", "p80", "p90", "p95")}
    dist = _valid_distribution(d.get("distribution"))
    risks = []
    for r in d.get("riskEvents") or []:
        if isinstance(r, dict) and isinstance(r.get("description"), str):
            risks.append({"description": r["description"][:200], "probability": _num(r.get("probability")),
                          "impact_days": _num(r.get("impactDays", r.get("impact")))})
    out = {"ok": True, "iterations": iterations, "seed": SEED if not old_cli else None,
           "percentiles_days": pct, "distribution": dist, "risks": risks[:6],
           "needs_epoch_0_8": dist is None}
    with _cache_lock:
        _cache[key] = out
        while len(_cache) > 64:
            _cache.popitem(last=False)
    return out


def _jsonl(path: Path) -> List[Dict[str, Any]]:
    """Rows from the last ``HISTORY_TAIL_BYTES`` of a JSONL file (a partial first line is dropped)."""
    rows: List[Dict[str, Any]] = []
    try:
        with path.open("rb") as fh:
            size = fh.seek(0, 2)
            start = max(0, size - HISTORY_TAIL_BYTES)
            fh.seek(start)
            if start:
                fh.readline()  # lands mid-line: skip to the next whole line
            for raw in fh:
                try:
                    row = json.loads(raw.decode("utf-8", "replace"))
                except ValueError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        pass
    return rows


def read_history(data_dir: Path, keep: int = HISTORY_KEEP) -> List[Dict[str, Any]]:
    """Monte Carlo estimates that have a recorded actual, newest first (days)."""
    actuals: Dict[str, Dict[str, Any]] = {}
    for row in _jsonl(data_dir / "feedback.jsonl"):
        ref, hours = row.get("estimateId"), _num(row.get("actualHours"))
        if isinstance(ref, str) and hours is not None and hours > 0:
            actuals[ref] = {"hours": hours, "at": str(row.get("reportedAt") or "")}
    out = []
    for row in _jsonl(data_dir / "estimates.jsonl"):
        ref = row.get("id")
        if row.get("tool") != "monte_carlo_schedule" or ref not in actuals:
            continue
        o = row.get("outputs") or {}
        p50, p90 = _num(o.get("p50")), _num(o.get("p90"))
        if p50 is None:
            continue
        tasks = (row.get("inputs") or {}).get("tasks")
        name = "Estimate"
        if isinstance(tasks, str):
            try:
                tasks = json.loads(tasks)
            except ValueError:
                tasks = None
        if isinstance(tasks, list) and tasks:
            first = tasks[0] if isinstance(tasks[0], dict) else {}
            name = str(first.get("name") or "Estimate")[:80]
            if len(tasks) > 1:
                name += f" +{len(tasks) - 1}"
        a = actuals[ref]
        out.append({"name": name, "p50_days": p50, "p90_days": p90,
                    "actual_days": round(a["hours"] / 8.0, 4), "reported_at": a["at"]})
    out.sort(key=lambda r: r["reported_at"], reverse=True)
    return out[:keep]


def read_badges(bindings_path: Path) -> Dict[str, Dict[str, Any]]:
    """task id -> P50/P90 hours from the newest run's posted estimate.

    Desktop's card decorator only sees the card id, never its board. A task id bound on two
    boards is therefore ambiguous and gets no badge, rather than showing another board's
    estimate on the wrong card."""
    try:
        data = json.loads(bindings_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    best: Dict[str, tuple] = {}
    boards: Dict[str, set] = {}
    if not isinstance(data, dict):
        return {}
    for key, val in data.items():
        if not isinstance(val, dict) or key.count(":") < 2:
            continue
        board, rest = key.split(":", 1)
        task_id, run = rest.rsplit(":", 1)
        m = _BODY_PCT_RE.search(str(val.get("estimate_comment_body") or ""))
        if not m:
            continue
        boards.setdefault(task_id, set()).add(board)
        try:
            run_n = int(run)
        except ValueError:
            run_n = -1
        if task_id not in best or run_n > best[task_id][0]:
            best[task_id] = (run_n, {"board": board, "p50_hours": _to_hours(m.group(1), m.group(2)),
                                     "p90_hours": _to_hours(m.group(3), m.group(4))})
    return {k: v[1] for k, v in best.items() if len(boards.get(k, ())) == 1}


def _to_hours(value: str, unit: str) -> float:
    return float(value) / 60 if unit == "m" else float(value)


def _check_ref(board: str, task_id: str) -> None:
    if not _BOARD_RE.match(board or "") or not _TASK_ID_RE.match(task_id or ""):
        raise HTTPException(status_code=400, detail="bad board or task id")


@router.get("/tasks")
def tasks():
    mod = _plugin()
    settings = _settings(mod)
    iterations = _iterations(mod, settings)
    try:
        return {**list_open_tasks(mod, _boards(mod, settings)), "iterations": iterations}
    except KanbanUnavailable:  # no kanban tools in this Hermes: show an empty list and say why
        return {"tasks": [], "errors": ["Kanban is not available in this Hermes"], "degraded": True,
                "iterations": iterations}


@router.get("/forecast")
def forecast(board: str = "default", task_id: str = ""):
    _check_ref(board, task_id)
    mod = _plugin()
    settings = _settings(mod)
    try:
        task = _get_task(mod, board, task_id)
    except KanbanUnavailable:
        raise HTTPException(status_code=503, detail="Kanban is not available in this Hermes")
    except mod.BoardError as exc:
        text = _reason("kanban_show", exc)
        if "not found" in text:
            raise HTTPException(status_code=404, detail="no such card")
        raise HTTPException(status_code=502, detail=f"board {board}: {text}")
    if not isinstance(task, dict) or not task.get("id"):
        raise HTTPException(status_code=404, detail="no such card")
    head = {"board": board, "task_id": task["id"], "title": task.get("title") or task["id"],
            "status": task.get("status")}
    fields = _hint_fields(mod, head["title"], str(task.get("body") or ""))
    if not fields["hint"]:
        return {**head, **fields, "ok": False,
                "error": "This card has no three-point hint. Add `epoch: 2/4/10h` to its title or body."}
    # The estimate Epoch posted when this card was claimed, for the page's "since claim" comparison.
    posted = read_badges(mod._epoch_data_dir(settings) / mod.BINDINGS_FILE).get(task_id)
    return {**head, **fields, **run_forecast(mod, settings, head["title"], fields["hint"]),
            "posted": posted if posted and posted.get("board") == board else None}


@router.get("/history")
def history():
    mod = _plugin()
    return {"items": read_history(mod._epoch_data_dir(_settings(mod)))}


@router.get("/badges")
def badges():
    mod = _plugin()
    return {"tasks": read_badges(mod._epoch_data_dir(_settings(mod)) / mod.BINDINGS_FILE)}
