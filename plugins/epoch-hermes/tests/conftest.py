"""Shared harness for the epoch-hermes plugin tests.

Unit tests run the plugin's ``hermes_sdk`` declaration against :class:`FakeCtx` — a stand-in for
an activation's ``Services`` whose settings and state are scoped by a ContextVar, exactly like
Hermes binds one profile per activation — plus an in-memory board behind the plugin's board seam
that speaks the public ``kanban_show`` / ``kanban_comment`` contract. ``test_hermes_e2e.py``
repeats the key scenarios against real Hermes in separate processes.

``hermes_sdk`` is the real package wherever Hermes is importable and :mod:`sdk_stub` elsewhere.
"""
from __future__ import annotations

import contextvars
import importlib.util
import itertools
import json
import os
import sys
import threading
import time
import uuid
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
FAKE_EPOCH = Path(__file__).resolve().parent / "fake_epoch.py"
PROFILE: contextvars.ContextVar[str] = contextvars.ContextVar("test_profile", default="default")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sdk_stub  # noqa: E402

sdk_stub.install()
from hermes_sdk import HookContext, SetupContext  # noqa: E402


def load_plugin():
    name = f"epoch_hermes_under_test_{uuid.uuid4().hex[:8]}"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "__init__.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def activate(plugin, ctx):
    """Run the plugin's ``@plugin.setup`` against *ctx*, then expose what it declared, test-shaped.

    The real board bridge runs ``hermes kanban``; here the plugin's one board seam speaks to the
    in-memory board, so hooks, tools and the command are the plugin's own functions.
    """
    declaration = plugin.plugin
    plugin._board_call = ctx.board_call
    setup = declaration.initializer
    assert setup is not None, "the plugin declares @plugin.setup"
    setup(SetupContext("epoch", ctx.services, ctx.on_unload, ctx.spawn))
    hook_ctx = HookContext("epoch", _services=ctx.services)
    for sub in declaration.subscriptions:
        ctx.hooks[sub.hook.name] = _hook_caller(sub, hook_ctx)
    for tool in declaration.tools:
        ctx.tools[tool.name] = {"schema": {"name": tool.name, **tool.schema}, "handler": tool.function,
                                "description": tool.summary or tool.description,
                                "toolset": tool.toolset, "emoji": tool.emoji}
    for ext in declaration.extensions:
        ctx.commands[ext.name] = {"handler": ext.callback, "description": ext.description,
                                  "args_hint": ext.args_hint}
    return ctx


def call_tool(plugin, name, **arguments):
    """Run one declared tool the way Hermes does: strict parse, then the handler with a ToolCall."""
    from hermes_sdk import ToolCall

    tool = next(t for t in plugin.plugin.tools if t.name == name)
    return tool.run(ToolCall("", _services=getattr(plugin, "_services", None)), tool.parse(arguments))


def _hook_caller(sub, hook_ctx):
    """``hook(task_id=…, board=…, run_id=…)``: the native-hook call shape tests use."""
    defaults = {"profile_name": PROFILE.get(), "board": None}
    if sub.hook.name == "on_kanban_dispatch_tick":
        defaults.update(dry_run=True, outcome="idle", result={})
    else:
        defaults.update(task_id="", run_id=None)

    def call(**kwargs):
        payload = {**defaults, **{k: v for k, v in kwargs.items() if k not in defaults or v is not None}}
        return sub.callback(hook_ctx, sub.hook.snapshot(payload))

    return call


def fire(plugin, name, **fields):
    """Call one declared hook by its native name with a payload, as Hermes delivers it."""
    sub = next(s for s in plugin.plugin.subscriptions if s.hook.name == name)
    return _hook_caller(sub, HookContext("epoch", _services=getattr(plugin, "_services", None)))(**fields)


class FakeBoard:
    """Minimal kanban board: tasks, runs (with outcome/started_at/ended_at) and comments."""

    def __init__(self):
        self.lock = threading.Lock()
        self.tasks: dict = {}
        self.runs: dict = {}
        self.comments: dict = {}
        self._ids = itertools.count(1)
        self.now = 1_000_000

    def create(self, title, body=""):
        tid = f"t_{next(self._ids)}"
        self.tasks[tid] = {"id": tid, "title": title, "body": body, "status": "ready",
                           "current_run_id": None, "started_at": None, "completed_at": None}
        self.runs[tid], self.comments[tid] = [], []
        return tid

    def claim(self, tid):
        with self.lock:
            rid = next(self._ids)
            self.runs[tid].append({"id": rid, "profile": None, "status": "running", "outcome": None,
                                   "started_at": self.now, "ended_at": None})
            self.tasks[tid].update(current_run_id=rid, status="running", started_at=self.now)
            return rid

    def _end(self, tid, rid, outcome, seconds):
        with self.lock:
            run = next(r for r in self.runs[tid] if r["id"] == rid)
            run.update(outcome=outcome, status="done", ended_at=run["started_at"] + int(seconds))
            self.tasks[tid]["current_run_id"] = None
            if outcome == "completed":
                self.tasks[tid].update(status="done", completed_at=run["ended_at"])
            else:
                self.tasks[tid]["status"] = "ready"

    def complete(self, tid, rid, seconds=3600):
        self._end(tid, rid, "completed", seconds)

    def reclaim(self, tid, rid):
        self._end(tid, rid, "reclaimed", 60)

    def bodies(self, tid):
        return [c["body"] for c in self.comments[tid]]

    def dispatch(self, tool, args):
        tid = args.get("task_id")
        with self.lock:
            if tid not in self.tasks:
                return json.dumps({"error": f"task {tid} not found"})
            if tool == "kanban_show":
                return json.dumps({"task": dict(self.tasks[tid]),
                                   "runs": [dict(r) for r in self.runs[tid]],
                                   "comments": [dict(c) for c in self.comments[tid]]})
            if tool == "kanban_comment":
                self.comments[tid].append({"author": PROFILE.get(), "body": args["body"],
                                           "created_at": time.time()})
                return json.dumps({"ok": True})
        return json.dumps({"error": f"Unknown tool: {tool}"})


class FakeState:
    def __init__(self, store, lock):
        self._store, self._lock = store, lock

    def _bucket(self):
        return self._store.setdefault(PROFILE.get(), {})

    def get(self, key, default=None):
        with self._lock:
            return json.loads(json.dumps(self._bucket().get(key, default)))

    def set(self, key, value):
        with self._lock:
            self._bucket()[key] = json.loads(json.dumps(value))

    def delete(self, key):
        with self._lock:
            self._bucket().pop(key, None)


class _FakeSettings:
    def __init__(self, ctx):
        self._ctx = ctx

    def get(self, key, default=None):
        return self._ctx.get_config(key, default)


class _FakeEvents:
    SINK = None  # a list a test may set to record every activation's events

    def __init__(self):
        self.emitted: list = []

    def emit(self, event, payload=None):
        record = (event, dict(payload or {}))
        self.emitted.append(record)
        if _FakeEvents.SINK is not None:
            _FakeEvents.SINK.append(record)
        return True


class _FakePolicy:
    deny = None  # tests may set a path -> refusal callable

    def check_write(self, path):
        return self.deny(path) if self.deny else None


class FakeServices:
    """An activation's ``Services``: profile-scoped settings and state, a recording event service,
    and the profile paths Hermes would derive from ``HERMES_HOME``."""

    def __init__(self, ctx):
        self._ctx = ctx
        self.settings = _FakeSettings(ctx)
        self.state = ctx.state
        self.events = _FakeEvents()
        self.policy = _FakePolicy()

    @property
    def profile_home(self) -> Path:
        raw = (os.environ.get("HERMES_HOME") or "").strip()
        return Path(os.path.expanduser(raw)) if raw else Path.home() / ".hermes"

    @property
    def data_dir(self) -> Path:
        return self.profile_home / "plugin-data" / "epoch"

    @property
    def profile(self) -> str:
        return PROFILE.get()


class FakeCtx:
    """Profile-scoped like Hermes: config and state resolve PROFILE at access time."""

    def __init__(self, board, settings_by_profile):
        self.board = board
        self.settings_by_profile = settings_by_profile
        self.state_store: dict = {}
        self.state = FakeState(self.state_store, threading.Lock())
        self.services = FakeServices(self)
        self.hooks, self.tools, self.commands = {}, {}, {}
        self.dispatch_calls = []
        self.cleanups: list = []

    def get_config(self, key, default=None):
        settings = self.settings_by_profile.get(PROFILE.get(), {})
        if key == "epoch_command" and key not in settings:
            return "epoch-not-configured-in-this-test"  # never fall through to real npx
        return settings.get(key, default)

    def board_call(self, tool, args):
        """The plugin's board seam, answering with the in-memory board's tool JSON."""
        return self.dispatch_tool(tool, args)

    def dispatch_tool(self, tool, args, **_):
        self.dispatch_calls.append((PROFILE.get(), tool, dict(args)))
        return self.board.dispatch(tool, args)

    def on_unload(self, callback):
        self.cleanups.append(callback)

    def spawn(self, coro, name=None):  # pragma: no cover - the plugin starts threads, not tasks
        coro.close()
        raise RuntimeError("FakeCtx runs no event loop")

    def unload(self):
        while self.cleanups:
            self.cleanups.pop()()


class FileState:
    """A ``StateService`` backed by one JSON file, read with Hermes PluginState's fail-closed rules."""

    def __init__(self, plugin, path):
        self.plugin, self.path = plugin, Path(path)

    def get(self, key, default=None):
        return json.loads(json.dumps(self.plugin._read_json_file(self.path).get(key, default)))

    def set(self, key, value):
        data = self.plugin._read_json_file(self.path)
        data[key] = json.loads(json.dumps(value))
        self.plugin._write_json_file(self.path, data)

    @classmethod
    def services(cls, plugin, path) -> "BareServices":
        """``Services`` whose state is this file and whose data dir is the file's directory."""
        return BareServices(cls(plugin, path), Path(path).parent)


class BareServices:
    """The least an activation's ``Services`` can be, for tests that drive outbox APIs directly."""

    def __init__(self, state, data_dir, settings=None):
        self.state = state
        self.data_dir = Path(data_dir)
        self.profile_home = Path(data_dir)
        self.settings = settings or type("S", (), {"get": staticmethod(lambda key, default=None: default)})()
        self.policy = type("P", (), {"check_write": staticmethod(lambda path: None)})()


def fake_cmd(tmp: Path, tag: str = "", **env) -> str:
    """An ``epoch_command`` that runs fake_epoch.py with a tag + env baked in."""
    pre = " ".join(f"{k}={v}" for k, v in {"FAKE_EPOCH_TAG": tag or "x", "EPOCH_DATA_DIR": str(tmp),
                                            **env}.items())
    return f"env {pre} {sys.executable} {FAKE_EPOCH}"


def calls(tmp: Path):
    p = Path(tmp) / "calls.jsonl"
    return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []


@pytest.fixture
def plugin():
    return load_plugin()


@pytest.fixture
def board():
    return FakeBoard()


@pytest.fixture
def make_ctx(plugin, board, tmp_path):
    made = []

    def _make(settings_by_profile):
        # Shared bindings/ledger dir across profiles in a test (set the same epoch_data_dir in
        # dispatcher + worker). Callers may override per profile.
        shared = str(tmp_path)
        for settings in settings_by_profile.values():
            settings.setdefault("epoch_data_dir", shared)
        ctx = activate(plugin, FakeCtx(board, settings_by_profile))
        made.append(ctx)
        # Setup starts a background reconcile pass. If it is still running when the test
        # creates its bindings it records the actual itself and steals the test's board and ledger
        # calls. Let it finish against the still-empty store so the test owns every call.
        for thread in threading.enumerate():
            if thread.name == "epoch-reconcile":
                thread.join(timeout=10)
        return ctx
    yield _make
    plugin.wait_for_inflight(10)
    for ctx in made:  # what Hermes does on unload: the plugin's cleanup callbacks, last first
        ctx.unload()
