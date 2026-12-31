"""Epoch Desktop backend, mounted at /api/plugins/epoch/.

GET /tasks                      open Kanban cards on active boards, and the `epoch: o/m/p` hint each carries
GET /forecast?board=&task_id=   Monte Carlo for one card's hint, with the histogram when Epoch is >= 0.8
GET /history                    estimate vs actual for runs this plugin recorded in its ledger
GET /badges                     P50/P90 per task id, read from the estimates this plugin posted
GET /rollup?board=&workers=     a board's open, hinted cards through 1..8 parallel workers
GET /icon                       the plugin's own icon.png, as image/png
GET /icon.json                  the same image as a data URL, for a REST door that carries JSON only

The Desktop reads active boards through Hermes' internal Kanban modules using SQLite in
read-only mode. A forecast runs against a throwaway EPOCH_DATA_DIR. /history, /badges and
the ledger reads behind /rollup (calibration, reference class) only read the ledger and run
bindings. /icon and /icon.json read one fixed file beside this module and nothing else.
"""

from __future__ import annotations

import base64
import bisect
import heapq
import importlib.util
import json
import math
import random
import re
import sqlite3
import sys
import tempfile
import threading
import time
from collections import OrderedDict
from contextlib import closing
from operator import mul
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import JSONResponse

PLUGIN_DIR = Path(__file__).resolve().parent.parent
PLUGIN_ID = "epoch"
# The plugin's artwork: a fixed path beside this module, so no request value ever reaches disk.
ICON_FILE = PLUGIN_DIR / "icon.png"
ICON_HEADERS = {"Cache-Control": "private, max-age=3600"}  # behind the gateway's auth; changes only with a plugin update
SEED = 42
DEFAULT_BOARD = "default"
CLOSED_STATUSES = {"done", "archived", "cancelled", "canceled"}
MAX_TASKS = 200  # Bound the Desktop card picker; report the exact total across readable boards.
READ_ERRORS = (OSError, sqlite3.Error, ValueError)
HISTORY_KEEP = 12
HISTORY_TAIL_BYTES = 4 * 1024 * 1024  # read_history looks only at the newest few MB of each ledger file
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
# Hours ("4.0h"), or whole minutes below an hour ("25m").
_BODY_PCT_RE = re.compile(r"P50 ([\d.]+)([hm])\s*·\s*P90 ([\d.]+)([hm])")
_PRIVATE = "_epoch_hermes_desktop_backend"
_cache: "OrderedDict[tuple, Dict[str, Any]]" = OrderedDict()
_cache_lock = threading.Lock()
DAY_HOURS = 8.0  # mod.WORKDAY_HOURS, fixed here so a ledger read needs no plugin module
# A card is burning time only while a run is live; other statuses carry no elapsed time.
RUNNING_STATUSES = frozenset({"running", "in_progress"})
MAX_ROLLUP_CARDS = 200  # Bound the queue simulation; report the exact total when capped.
MAX_WORKERS = 8
ROLLUP_TRIALS = 3000
ROLLUP_SEED = 42
HISTOGRAM_BINS = 20  # the bin count of Epoch's monte-carlo-schedule --distribution
_PERCENTILES = (("p10", 0.10), ("p50", 0.50), ("p80", 0.80), ("p90", 0.90), ("p95", 0.95))
# Epoch's calibration gates (src/lib/calibration-factors.ts): a correction factor needs
# MIN_RECORDS_PER_FACTOR matched pairs, then is the median actual/estimate ratio clamped to
# [MIN_FACTOR, MAX_FACTOR] at two decimals. Below the gate the factor is neutral.
CALIBRATION_MIN_RECORDS = 3
CALIBRATION_MIN_FACTOR, CALIBRATION_MAX_FACTOR = 0.1, 3.0
CALIBRATED_BAND = 0.1  # a median ratio within this of 1.0 reads as calibrated, as the P50 tile does

router = APIRouter()


def _plugin():
    """The loaded Epoch plugin module (its bound ``_services`` resolves settings), else a private copy."""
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
        if getattr(module, "_services", None) is not None:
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
    if getattr(mod, "_services", None) is not None:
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


def _kanban_modules():
    # Catalog Rule 9: this dependency is confined to the read-only Desktop backend.
    from hermes_cli import kanban_db, kanban_db_boards, kanban_db_connect

    return kanban_db, kanban_db_boards, kanban_db_connect


def _open_readonly(db_path: Path, connect_module) -> sqlite3.Connection:
    # Hermes' connect() can create or migrate a DB on first use. Keep its busy timeout
    # policy, bounded by SQLite's five-second default so the picker can offer Retry.
    db_path.stat()
    timeout = min(5, connect_module._resolve_busy_timeout_ms() / 1000)
    conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=timeout)
    conn.row_factory = sqlite3.Row
    return conn


def _hint_fields(mod, title: str, body: str) -> Dict[str, Any]:
    hint, problem = mod.find_hint(title or "", body or "")
    return {"hint": hint, "hint_error": problem}


def _elapsed_hours(started_at: Any) -> Optional[float]:
    """Hours since ``started_at`` (epoch seconds), or None without a usable stamp."""
    try:
        started = float(started_at)
    except (TypeError, ValueError):
        return None
    if not started > 0 or started in (float("inf"), float("-inf")):
        return None
    return round(max(0.0, (time.time() - started) / 3600), 4)


def _run_fields(task: Any, started_at: Any) -> Dict[str, Any]:
    """``started_at`` and ``elapsed_hours`` for a card that is running now; both null otherwise."""
    elapsed = _elapsed_hours(started_at) if task is not None and task.status in RUNNING_STATUSES else None
    return {"started_at": int(started_at) if elapsed is not None else None, "elapsed_hours": elapsed}


def _run_started_ats(db, conn: sqlite3.Connection, tasks: List[Any]) -> Dict[str, Any]:
    """``{task_id: epoch seconds the current run started}`` for running cards, read-only.

    Hermes' own join comes first; a Hermes without it gets the same SELECT on the same
    read-only connection. A running card without a live run keeps its own ``started_at``.
    """
    running = [t for t in tasks if t.status in RUNNING_STATUSES]
    if not running:
        return {}
    ids = [t.id for t in running]
    try:
        join = getattr(db, "current_run_started_ats", None)
        if join is not None:
            starts: Dict[str, Any] = dict(join(conn, ids))
        else:
            marks = ",".join("?" for _ in ids)
            rows = conn.execute(
                "SELECT t.id AS task_id, r.started_at AS started_at FROM tasks t "
                f"JOIN task_runs r ON r.id = t.current_run_id WHERE t.id IN ({marks})", ids).fetchall()
            starts = {r["task_id"]: r["started_at"] for r in rows}
    except sqlite3.Error:
        starts = {}  # an unreadable run table still leaves the card's own started_at
    for t in running:
        own = getattr(t, "started_at", None)  # not every Hermes release exposes it on the row
        if _elapsed_hours(starts.get(t.id)) is None and own:
            starts[t.id] = own
    return {k: v for k, v in starts.items() if _elapsed_hours(v) is not None}


def list_open_tasks(mod) -> Dict[str, Any]:
    tasks: List[Dict[str, Any]] = []
    errors: List[str] = []
    boards_seen: List[str] = []
    try:
        db, boards, connect = _kanban_modules()
    except ImportError:
        return {"tasks": [], "errors": ["Kanban is not available in this Hermes"],
                "degraded": True, "truncated": False, "total_count": 0, "boards": []}
    try:
        active = boards.list_boards(include_archived=False)
    except READ_ERRORS as exc:
        active = []
        errors.append(f"Board discovery: {exc}")
    open_statuses = sorted(db.VALID_STATUSES - CLOSED_STATUSES)
    for entry in active:
        if entry.get("archived"):
            continue
        board = entry["slug"]
        boards_seen.append(board)
        try:
            path = db.kanban_db_path(board=board)
            try:
                conn = _open_readonly(path, connect)
            except FileNotFoundError:
                if board == DEFAULT_BOARD:
                    continue  # Hermes advertises the default board even before initialization.
                raise
            with closing(conn):
                conn.execute("BEGIN")  # Read all statuses in one SQLite snapshot.
                rows = [task for status in open_statuses for task in db.list_tasks(conn, status=status)]
                starts = _run_started_ats(db, conn, rows)
        except READ_ERRORS as exc:
            errors.append(f"{board}: {exc}")
            continue
        tasks.extend({"board": board, "id": t.id, "title": t.title or t.id, "status": t.status,
                      "priority": t.priority or 0, **_hint_fields(mod, t.title, t.body),
                      **_run_fields(t, starts.get(t.id))} for t in rows)
    tasks.sort(key=lambda t: (t["hint"] is None, -t["priority"], t["title"].lower()))
    count = len(tasks)
    return {"tasks": tasks[:MAX_TASKS], "errors": errors, "truncated": count > MAX_TASKS, "total_count": count,
            "boards": boards_seen}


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


# ---------------------------------------------------------------- queue rollup

_BETA_KNOTS = 1024
# Inverse-table knots in probability space, cosine-spaced so they crowd toward 0 and 1, where the
# Beta quantile function is steepest; a uniform grid over-reads the last percent or two of the tail.
_U_KNOTS = [(1.0 - math.cos(math.pi * k / _BETA_KNOTS)) / 2.0 for k in range(_BETA_KNOTS + 1)]
_beta_tables: "OrderedDict[Tuple[float, float], List[float]]" = OrderedDict()


def _pert_shape(o: float, m: float, p: float) -> Optional[Tuple[float, float]]:
    """PERT Beta parameters for a hint in hours, or None for a fixed duration (optimistic == pessimistic)."""
    if p <= o:
        return None
    m = min(max(m, o), p)
    return 1.0 + 4.0 * (m - o) / (p - o), 1.0 + 4.0 * (p - m) / (p - o)


def _beta_quantiles(alpha: float, beta: float) -> List[float]:
    """The inverse Beta(alpha, beta) CDF at the ``_U_KNOTS`` probabilities, cached per shape.

    The density is integrated on a uniform grid (trapezoids) and normalised, so no gamma or
    incomplete-beta function is needed, and a draw becomes a lookup with linear interpolation:
    well under a microsecond, where ``random.betavariate`` costs two. PERT shapes have alpha and
    beta >= 1, so the density is finite at both ends.
    """
    key = (round(alpha, 9), round(beta, 9))
    table = _beta_tables.get(key)
    if table is not None:
        return table
    n = _BETA_KNOTS
    # The ends are set by hand: x^(alpha-1) is 0 or 1 at x = 0, and the log would not evaluate.
    dens = [1.0 if alpha == 1.0 else 0.0]
    dens += [math.exp((alpha - 1.0) * math.log(i / n) + (beta - 1.0) * math.log1p(-i / n)) for i in range(1, n)]
    dens.append(1.0 if beta == 1.0 else 0.0)
    cdf = [0.0] * (n + 1)
    acc = 0.0
    for i in range(1, n + 1):
        acc += (dens[i - 1] + dens[i]) / 2.0  # the 1/n step cancels when the CDF is normalised
        cdf[i] = acc
    total = acc or 1.0
    table = []
    j = 0
    for u in _U_KNOTS:
        target = total * u
        while j < n and cdf[j + 1] < target:
            j += 1
        span = cdf[j + 1] - cdf[j]
        table.append((j + ((target - cdf[j]) / span if span > 0 else 0.0)) / n)
    table[0], table[n] = 0.0, 1.0
    if len(_beta_tables) >= 256:
        _beta_tables.clear()
    _beta_tables[key] = table
    return table


def _draw(rng: random.Random, inv: List[float], lo: float = 0.0, hi: float = 1.0) -> float:
    """One Beta draw from the inverse table: a uniform on [lo, hi), looked up with interpolation."""
    u = lo + rng.random() * (hi - lo)
    k = min(max(bisect.bisect_right(_U_KNOTS, u), 1), _BETA_KNOTS)
    width = _U_KNOTS[k] - _U_KNOTS[k - 1]
    return inv[k - 1] + ((u - _U_KNOTS[k - 1]) / width if width > 0 else 0.0) * (inv[k] - inv[k - 1])


def _cdf_at(inv: List[float], x: float) -> float:
    """The Beta CDF at ``x`` (0..1), read back off the same inverse table."""
    k = min(max(bisect.bisect_right(inv, x), 1), _BETA_KNOTS)
    width = inv[k] - inv[k - 1]
    return _U_KNOTS[k - 1] + ((x - inv[k - 1]) / width if width > 0 else 0.0) * (_U_KNOTS[k] - _U_KNOTS[k - 1])


def _sample_card(rng: random.Random, o: float, m: float, p: float, elapsed: float, trials: int) -> List[float]:
    """``trials`` seeded durations (hours) still to go on one card.

    A card that is not running draws its whole hint. A running card draws what is left of it: the
    same PERT Beta conditioned on ``T > elapsed``, which on the inverse table is a uniform draw on
    ``[F(elapsed), 1)`` with no rejection and no cap. Once a card has reached its pessimistic bound
    there is no mass left to condition on, so the hint's own optimistic-to-pessimistic span is
    replayed from now (the same Beta shape, shifted): a bounded, stated guess, never a zero.
    """
    shape = _pert_shape(o, m, p)
    if shape is None:
        if elapsed <= 0:
            return [o] * trials
        tail = max(0.25 * m, 0.5)  # a fixed-length hint that ran past its length: a quarter of it, at random
        return [rng.random() * tail for _ in range(trials)]
    inv = _beta_quantiles(*shape)
    span = p - o
    if elapsed >= p:
        return [span * _draw(rng, inv) for _ in range(trials)]
    lo = 0.0 if elapsed <= o else _cdf_at(inv, (elapsed - o) / span)
    shift = o - elapsed
    return [span * _draw(rng, inv, lo) + shift for _ in range(trials)]


def simulate_queue(cards: List[Dict[str, Any]], workers: int = 1, factor: float = 1.0,
                   trials: int = ROLLUP_TRIALS, seed: int = ROLLUP_SEED) -> Dict[str, Any]:
    """Seeded Monte Carlo of a Kanban queue: makespan percentiles, and which cards drive them.

    ``cards`` are hinted cards in Kanban priority order with ``optimistic``/``most_likely``/
    ``pessimistic`` hours and ``elapsed_hours`` (0 when not running). ``factor`` is the ledger's
    correction, applied to each hint first. Every card's durations are drawn once, so the same
    draws are scheduled whatever the worker count: with W workers a min-heap hands each card in
    turn to the worker that frees up first, and the makespan is when the last one finishes.

    A card's ``risk_share_pct`` is its covariance with the makespan, ``Cov(T_i, M) / Var(M)``,
    clamped at zero and normalized to 100% (which cancels ``Var(M)``): exact for one worker, where
    the makespan is the sum, and a critical-path sensitivity for more. Everything is in hours; the
    endpoint converts.
    """
    rng = random.Random(seed)
    samples = [_sample_card(rng, c["optimistic"] * factor, c["most_likely"] * factor,
                            c["pessimistic"] * factor, c.get("elapsed_hours") or 0.0, trials)
               for c in cards]
    makespans: List[float]
    if not samples:
        makespans = [0.0] * trials
    elif workers <= 1:
        makespans = list(map(sum, zip(*samples)))
    elif workers >= len(samples):
        makespans = list(map(max, zip(*samples)))
    else:
        makespans = []
        free = [0.0] * workers
        for t in range(trials):
            for w in range(workers):
                free[w] = 0.0
            for s in samples:
                heapq.heapreplace(free, free[0] + s[t])
            makespans.append(max(free))
    mean_m = sum(makespans) / trials
    drivers = []
    for card, s in zip(cards, samples):
        mean_t = sum(s) / trials
        cov = sum(map(mul, s, makespans)) / trials - mean_t * mean_m
        ordered = sorted(s)
        p50, p90 = _quantile(ordered, 0.5), _quantile(ordered, 0.9)
        drivers.append({"id": card["id"], "title": card.get("title") or card["id"], "status": card.get("status"),
                        "weight": max(cov, 0.0), "p50_hours": p50, "p90_hours": p90})
    total_weight = sum(d["weight"] for d in drivers)
    for d in drivers:
        d["risk_share_pct"] = round(100.0 * d["weight"] / total_weight, 1) if total_weight > 0 else 0.0
        del d["weight"]
    drivers.sort(key=lambda d: -d["risk_share_pct"])  # ranked; ties keep Kanban priority order
    ordered_m = sorted(makespans)
    return {"percentiles_hours": {k: _quantile(ordered_m, q) for k, q in _PERCENTILES},
            "histogram": _histogram(ordered_m), "drivers": drivers}


def _histogram(ordered: List[float]) -> Optional[Dict[str, Any]]:
    """Epoch's ``--distribution`` shape: HISTOGRAM_BINS equal bins from min to max, edges at 4 dp."""
    if not ordered:
        return None
    lo, hi = ordered[0], ordered[-1]
    width = (hi - lo) / HISTOGRAM_BINS
    edges = [round(hi if i == HISTOGRAM_BINS else lo + width * i, 4) for i in range(HISTOGRAM_BINS + 1)]
    counts = [0] * HISTOGRAM_BINS
    for v in ordered:
        idx = 0 if hi == lo else min(HISTOGRAM_BINS - 1, int((v - lo) / (hi - lo) * HISTOGRAM_BINS))
        counts[idx] += 1
    return {"edges": edges, "counts": counts}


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


def _matched_runs(data_dir: Path) -> List[Dict[str, Any]]:
    """Every Monte Carlo estimate that has a recorded actual, newest first.

    One read feeds the estimate-vs-actual card, the calibration summary and the reference-class
    fallback, so all three always agree on what the ledger holds.
    """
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
        out.append({"name": name, "p50_days": p50, "p90_days": p90, "actual_hours": a["hours"],
                    "actual_days": round(a["hours"] / DAY_HOURS, 4), "reported_at": a["at"]})
    out.sort(key=lambda r: r["reported_at"], reverse=True)
    return out


_HISTORY_KEYS = ("name", "p50_days", "p90_days", "actual_days", "reported_at")


def read_history(data_dir: Path, keep: int = HISTORY_KEEP) -> List[Dict[str, Any]]:
    """Monte Carlo estimates that have a recorded actual, newest first (days)."""
    return [{k: r[k] for k in _HISTORY_KEYS} for r in _matched_runs(data_dir)[:keep]]


def _median(values: List[float]) -> Optional[float]:
    if not values:
        return None
    ordered = sorted(values)
    mid = len(ordered) // 2
    return ordered[mid] if len(ordered) % 2 else (ordered[mid - 1] + ordered[mid]) / 2


def _has_p90(run: Dict[str, Any]) -> bool:
    """The page counts a run's P90 only when it is a positive number at or above its P50."""
    return run["p50_days"] > 0 and run["p90_days"] is not None and run["p90_days"] >= run["p50_days"]


def calibration_summary(runs: List[Dict[str, Any]]) -> Dict[str, Any]:
    """How recorded runs compare with their likely estimate, and the correction Epoch's gates allow.

    ``correction_factor`` is the median actual/P50 ratio once CALIBRATION_MIN_RECORDS pairs exist,
    clamped to Epoch's [CALIBRATION_MIN_FACTOR, CALIBRATION_MAX_FACTOR] at two decimals, and a
    neutral 1.0 before that. ``direction`` reads that ratio the way the page's P50 tile does.
    """
    ratios = [r["actual_hours"] / (r["p50_days"] * DAY_HOURS)
              for r in runs if r["p50_days"] > 0 and r["actual_hours"] > 0]
    median = _median(ratios)
    shown = None if median is None else round(median, 2)
    with_p90 = [r for r in runs if _has_p90(r)]
    # Compare on the rounded days the page plots, so the count here and its P90 tile agree.
    hits = sum(1 for r in with_p90 if round(r["actual_hours"] / DAY_HOURS, 4) <= r["p90_days"])
    factor = 1.0
    if len(ratios) >= CALIBRATION_MIN_RECORDS and shown is not None:
        factor = round(min(CALIBRATION_MAX_FACTOR, max(CALIBRATION_MIN_FACTOR, shown)), 2)
    if len(ratios) < CALIBRATION_MIN_RECORDS:
        direction = "collecting"
    elif abs(shown - 1) < CALIBRATED_BAND:
        direction = "calibrated"
    else:
        direction = "tight" if shown > 1 else "wide"
    return {"matched_count": len(ratios), "median_ratio": shown, "p90_valid_count": len(with_p90),
            "p90_hit_count": hits, "correction_factor": factor, "direction": direction}


def _quantile(ordered: List[float], q: float) -> Optional[float]:
    """Linear interpolation between order statistics."""
    if not ordered:
        return None
    pos = (len(ordered) - 1) * q
    low, high = math.floor(pos), math.ceil(pos)
    return ordered[low] if low == high else ordered[low] + (ordered[high] - ordered[low]) * (pos - low)


def _hint_number(value: float) -> float:
    """A number a person would type in a hint: whole above ten hours, one decimal above one."""
    if value < 1:
        return round(value, 2)
    return round(value, 1) if value < 10 else float(round(value))


def reference_class(runs: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """A three-point hint (hours) read off the ledger's matched actuals, or None under the gate.

    Optimistic, most likely and pessimistic are the P25, P50 and P90 of what finished runs
    actually took. It needs CALIBRATION_MIN_RECORDS completed runs, the gate Epoch's own
    calibration uses, and is a starting point to paste onto a card, never a forecast.
    """
    hours = sorted(r["actual_hours"] for r in runs if r["actual_hours"] > 0)
    if len(hours) < CALIBRATION_MIN_RECORDS:
        return None
    opt = max(_hint_number(_quantile(hours, 0.25)), 0.01)  # a hint needs 0 < optimistic
    likely = max(_hint_number(_quantile(hours, 0.5)), opt)
    pess = max(_hint_number(_quantile(hours, 0.9)), likely)
    if pess <= likely:  # a flat history still needs a range to draw from
        pess = max(_hint_number(likely + max(0.5, likely * 0.25)), likely + 0.01)
    return {"count": len(hours), "optimistic": opt, "most_likely": likely, "pessimistic": pess}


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
    db, _, _ = _kanban_modules()
    for key, val in data.items():
        if not isinstance(val, dict) or key.count(":") < 2:
            continue
        board, rest = key.split(":", 1)
        try:
            board = db._require_slug(board)
        except ValueError:
            continue  # Legacy bindings can have no board.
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


@router.get("/tasks")
def tasks():
    mod = _plugin()
    return {**list_open_tasks(mod), "iterations": _iterations(mod, _settings(mod))}


@router.get("/forecast")
def forecast(board: str = DEFAULT_BOARD, task_id: str = ""):
    if not _TASK_ID_RE.fullmatch(task_id):
        raise HTTPException(status_code=400, detail="bad task id")
    try:
        db, boards, connect = _kanban_modules()
    except ImportError:
        raise HTTPException(status_code=503, detail="Kanban is not available in this Hermes")
    try:
        board = db._require_slug(board)
    except ValueError:
        raise HTTPException(status_code=400, detail="bad board slug")

    try:
        if boards.read_board_metadata(board).get("archived"):
            raise HTTPException(status_code=404, detail="no such card")
        with closing(_open_readonly(db.kanban_db_path(board=board), connect)) as conn:
            task = db.get_task(conn, task_id)
            run = _run_started_ats(db, conn, [task]) if task is not None else {}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="no such card")
    except READ_ERRORS as exc:
        error = f"{board} / {task_id}: {exc}"
        return {"ok": False, "errors": [error], "error": error}
    if task is None:
        raise HTTPException(status_code=404, detail="no such card")

    mod = _plugin()
    settings = _settings(mod)
    head = {"board": board, "task_id": task.id, "title": task.title or task.id, "status": task.status,
            **_run_fields(task, run.get(task.id))}
    fields = _hint_fields(mod, head["title"], task.body)
    if not fields["hint"]:
        # No hint to forecast. Offer what the ledger knows instead: a reference-class hint once
        # enough runs exist, and the calibration the page diagnoses.
        runs = _matched_runs(mod._epoch_data_dir(settings))
        return {**head, **fields, "ok": False,
                "error": "This card has no three-point hint. Add `epoch: 2/4/10h` to its title or body.",
                "reference_class": reference_class(runs), "calibration_summary": calibration_summary(runs)}
    # The estimate Epoch posted when this card was claimed, for the page's "since claim" comparison.
    posted = read_badges(mod._epoch_data_dir(settings) / mod.BINDINGS_FILE).get(task_id)
    return {**head, **fields, **run_forecast(mod, settings, head["title"], fields["hint"]),
            "posted": posted if posted and posted.get("board") == board else None}


@router.get("/history")
def history():
    mod = _plugin()
    runs = _matched_runs(mod._epoch_data_dir(_settings(mod)))
    return {"items": [{k: r[k] for k in _HISTORY_KEYS} for r in runs[:HISTORY_KEEP]],
            "calibration_summary": calibration_summary(runs)}


def _rollup_statuses(db, statuses: Optional[str]) -> List[str]:
    """The statuses a rollup reads: open ones by default, or a comma-separated subset of valid ones."""
    if not statuses:
        return sorted(db.VALID_STATUSES - CLOSED_STATUSES)
    names = [s.strip() for s in statuses.split(",") if s.strip()]
    if not names or any(s not in db.VALID_STATUSES for s in names):
        raise HTTPException(status_code=400, detail="bad status filter")
    return list(dict.fromkeys(names))


def _board_tasks(db, conn: sqlite3.Connection, wanted: List[str]) -> List[Any]:
    """Cards on one board in the wanted statuses, in Kanban order (priority DESC, created_at ASC)."""
    rows = [t for t in db.list_tasks(conn) if t.status in wanted]
    if "archived" in wanted:
        merged = rows + list(db.list_tasks(conn, status="archived"))
        rows = sorted(merged, key=lambda t: (-(t.priority or 0), t.created_at or 0))
    return rows


@router.get("/rollup")
def rollup(board: str = DEFAULT_BOARD, workers: int = 1, statuses: Optional[str] = None):
    """Queue Rollup: a board's open, hinted cards through 1..8 parallel workers, read-only.

    Unhinted cards are counted and named, never simulated as zero-hour work. The ledger supplies
    the calibration correction (read-only); the simulation itself is seeded and deterministic, so
    the same board, worker count and ledger always draw the same chart.
    """
    try:
        db, boards, connect = _kanban_modules()
    except ImportError:
        raise HTTPException(status_code=503, detail="Kanban is not available in this Hermes")
    try:
        board = db._require_slug(board)
    except ValueError:
        raise HTTPException(status_code=400, detail="bad board slug")
    workers = max(1, min(MAX_WORKERS, int(workers)))
    wanted = _rollup_statuses(db, statuses)
    try:
        if boards.read_board_metadata(board).get("archived"):
            raise HTTPException(status_code=404, detail="no such board")
        with closing(_open_readonly(db.kanban_db_path(board=board), connect)) as conn:
            conn.execute("BEGIN")  # One SQLite snapshot for the cards and their run starts.
            rows = _board_tasks(db, conn, wanted)
            total = len(rows)
            rows = rows[:MAX_ROLLUP_CARDS]
            starts = _run_started_ats(db, conn, rows)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="no such board")  # a fresh home stays fresh
    except READ_ERRORS as exc:
        error = f"{board}: {exc}"
        return {"ok": False, "board": board, "workers": workers, "errors": [error], "error": error}

    mod = _plugin()
    cards, unhinted = [], []
    for t in rows:
        hint, _ = mod.find_hint(t.title or "", t.body or "")
        item = {"id": t.id, "title": t.title or t.id, "status": t.status}
        if hint:
            cards.append({**item, **hint, "elapsed_hours": _run_fields(t, starts.get(t.id))["elapsed_hours"]})
        else:
            unhinted.append(item)
    calibration = calibration_summary(_matched_runs(mod._epoch_data_dir(_settings(mod))))
    sim = simulate_queue(cards, workers, calibration["correction_factor"])

    def days(hours: Optional[float]) -> Optional[float]:
        return None if hours is None else round(hours / DAY_HOURS, 4)

    percentiles = {k: days(v) for k, v in sim["percentiles_hours"].items()}
    return {"ok": True, "board": board, "workers": workers, "statuses": wanted,
            "total_cards": total, "total_count": total, "truncated": total > MAX_ROLLUP_CARDS,
            "estimated_cards": len(cards), "unhinted_cards": len(unhinted), "unhinted_list": unhinted,
            "calibration_factor": calibration["correction_factor"], "calibration_summary": calibration,
            **percentiles, "histogram": sim["histogram"],
            "drivers": [{"id": d["id"], "title": d["title"], "board": board, "status": d["status"],
                         "risk_share_pct": d["risk_share_pct"], "p50": days(d["p50_hours"]),
                         "p90": days(d["p90_hours"]), "spread": days(d["p90_hours"] - d["p50_hours"])}
                        for d in sim["drivers"]],
            "iterations": ROLLUP_TRIALS, "seed": ROLLUP_SEED, "errors": []}


@router.get("/badges")
def badges():
    mod = _plugin()
    return {"tasks": read_badges(mod._epoch_data_dir(_settings(mod)) / mod.BINDINGS_FILE)}


def _icon_bytes() -> bytes:
    """The shipped icon.png, or a 404 naming the file when it is gone."""
    try:
        return ICON_FILE.read_bytes()
    except OSError:
        raise HTTPException(status_code=404, detail="icon.png is missing from the plugin")


@router.get("/icon")
def icon() -> Response:
    """The plugin's artwork as PNG. Needs neither Kanban nor Epoch, so it answers on a cold start."""
    return Response(_icon_bytes(), media_type="image/png", headers=ICON_HEADERS)


@router.get("/icon.json")
def icon_data_url() -> JSONResponse:
    """The same image as a data URL.

    Desktop's ``ctx.rest`` carries JSON only: its bridge presents the gateway's credentials as
    headers, which a bare ``<img src>`` cannot send, and parses every reply as JSON. The page
    loads its brand mark through here, so one file serves both doors.
    """
    data = base64.b64encode(_icon_bytes()).decode("ascii")
    return JSONResponse({"src": f"data:image/png;base64,{data}", "media_type": "image/png"}, headers=ICON_HEADERS)
