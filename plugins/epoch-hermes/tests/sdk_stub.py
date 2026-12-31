"""A stand-in for ``hermes_sdk`` where Hermes is not installed: the bare CI venv, ``scripts/demo.py``.

It mirrors only what this plugin declares — ``Plugin`` and its decorators, the invocation contexts,
the three kanban events — with the same signature checks, so the plugin module imports and its logic
runs offline. Every job that has Hermes runs the same tests against the real SDK instead; this file
never ships to Hermes and is not imported by the plugin.
"""
from __future__ import annotations

import importlib.machinery
import inspect
import sys
import types
import typing
from dataclasses import dataclass, field
from typing import Any, Callable, get_args, get_origin


@dataclass(frozen=True)
class _Invocation:
    _services: Any = field(default=None, repr=False, kw_only=True)
    _session: Any = field(default=None, repr=False, kw_only=True)

    @property
    def services(self) -> Any:
        if self._services is None:
            raise RuntimeError("No profile services bound to this invocation")
        return self._services

    @property
    def session(self) -> Any:
        if self._session is None:
            raise RuntimeError("No session bound to this invocation")
        return self._session


@dataclass(frozen=True)
class ToolCall(_Invocation):
    session_id: str
    task_id: str | None = None
    _interrupted: Callable[[], bool] = field(default=bool, repr=False, kw_only=True)

    @property
    def interrupted(self) -> bool:
        return self._interrupted()


@dataclass(frozen=True)
class HookContext(_Invocation):
    plugin_id: str


@dataclass(frozen=True)
class CommandContext(_Invocation):
    session_id: str
    session_key: str
    platform: str
    source: str


class Services:
    """Placeholder: tests pass their own profile-scoped stand-in."""


@dataclass(frozen=True)
class SetupContext:
    plugin_id: str
    services: Any
    _on_unload: Callable[[Callable[[], None]], object] = field(repr=False)
    _spawn: Callable[..., None] = field(repr=False)

    def on_cleanup(self, callback: Callable[[], None]) -> None:
        self._on_unload(callback)


# ---- hooks ---------------------------------------------------------------


@dataclass(frozen=True)
class Hook:
    name: str
    event: type
    actions: tuple = ()
    phase: str = "observe"

    def snapshot(self, payload: dict) -> Any:
        return self.event(**payload)


@dataclass(frozen=True, kw_only=True)
class Job:
    profile_name: str
    task_id: str
    board: str | None = None
    assignee: str | None = None
    run_id: int | None = None


@dataclass(frozen=True, kw_only=True)
class TaskClaimed(Job):
    pass


@dataclass(frozen=True, kw_only=True)
class TaskCompleted(Job):
    summary: str | None = None


@dataclass(frozen=True, kw_only=True)
class DispatchTick:
    profile_name: str
    board: str | None = None
    dry_run: bool
    outcome: str
    result: dict


class _Dispatch:
    tick: Hook = Hook("on_kanban_dispatch_tick", DispatchTick)


class _Task:
    claimed: Hook = Hook("kanban_task_claimed", TaskClaimed)
    completed: Hook = Hook("kanban_task_completed", TaskCompleted)


class kanban:  # noqa: N801 - mirrors hermes_sdk.hooks.kanban
    dispatch = _Dispatch
    task = _Task


# ---- Plugin --------------------------------------------------------------


def _fields(fn) -> list[inspect.Parameter]:
    function = getattr(fn, "__func__", fn)
    hints = typing.get_type_hints(function, include_extras=True)
    return [p.replace(annotation=hints.get(p.name, p.annotation)) for p in inspect.signature(fn).parameters.values()]


def _check(fn, expected: tuple, what: str) -> list[inspect.Parameter]:
    fields = _fields(fn)
    if len(fields) != len(expected) or any(
        f.kind not in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        or f.annotation not in (inspect.Parameter.empty, want)
        for f, want in zip(fields, expected)
    ):
        raise TypeError(f"{fn.__name__}: expected {what}")
    return fields


def _constraint(meta: Any) -> dict:
    """The JSON Schema keywords one ``Field(...)`` constraint adds (pydantic keeps them in ``metadata``)."""
    kind = type(meta).__name__
    if kind == "Gt":
        return {"exclusiveMinimum": meta.gt}
    if kind == "MinLen":
        return {"minLength": meta.min_length}
    if kind == "MaxLen":
        return {"maxLength": meta.max_length}
    if kind == "Pattern":
        return {"pattern": meta.pattern}
    return {}


def _json_type(annotation: Any) -> dict:
    """The JSON Schema for one input annotation; ``None`` is a nullable arm beside the constraints."""
    description, constraints = None, {}
    if get_origin(annotation) is typing.Annotated:
        annotation, *metadata = get_args(annotation)
        for meta in metadata:
            if not isinstance(meta, type(None)) and hasattr(meta, "metadata"):
                for inner in meta.metadata:
                    constraints.update(_constraint(inner))
            if getattr(meta, "description", None):
                description = meta.description
    nullable = False
    if get_origin(annotation) is typing.Union or getattr(annotation, "__class__", None) is types.UnionType:
        arms = [a for a in get_args(annotation) if a is not type(None)]
        nullable = len(arms) != len(get_args(annotation))
        annotation = arms[0]
    if get_origin(annotation) is typing.Literal:
        schema = {"type": "string", "enum": list(get_args(annotation))}
    elif annotation is float:
        schema = {"type": "number"}
    elif annotation is str:
        schema = {"type": "string"}
    else:
        raise TypeError(f"unsupported input annotation: {annotation!r}")
    schema.update(constraints)
    if nullable:
        schema = {"anyOf": [schema, {"type": "null"}]}
    if description:
        schema["description"] = description
    return schema


class _Tool:
    def __init__(self, fn: Any, toolset: str | None, emoji: str, summary: str) -> None:
        name, fields = fn.__name__, _fields(fn)
        if not fields or fields[0].annotation is not ToolCall:
            raise TypeError(f"{name}: ToolCall must be the first positional parameter")
        self.name, self.function, self.context = name, fn, True
        self.toolset, self.emoji, self.summary = toolset, emoji, summary
        self.description = inspect.getdoc(fn) or name
        properties = {f.name: _json_type(f.annotation) for f in fields[1:]}
        self.schema = {
            "description": self.description,
            "parameters": {
                "type": "object", "properties": properties,
                "required": [f.name for f in fields[1:] if f.default is inspect.Parameter.empty],
                "additionalProperties": False,
            },
        }

    def parse(self, arguments: dict) -> dict:
        """Reject what the real strict parser rejects: unknown keys, wrong types, non-positive hours."""
        fields = _fields(self.function)[1:]
        values = {f.name: arguments.get(f.name, f.default) for f in fields}
        unknown = sorted(set(arguments) - {f.name for f in fields})
        if unknown:
            raise ValueError(f"extra inputs are not permitted: {unknown}")
        for key, want in self.schema["parameters"]["properties"].items():
            got, spec = values.get(key), (want["anyOf"][0] if "anyOf" in want else want)
            if "anyOf" in want and got is None:
                continue
            if spec["type"] == "number" and (isinstance(got, bool) or not isinstance(got, (int, float))):
                raise ValueError(f"{key}: Input should be a valid number")
            if spec["type"] == "string" and not isinstance(got, str):
                raise ValueError(f"{key}: Input should be a valid string")
            if "enum" in spec and got not in spec["enum"]:
                raise ValueError(f"{key}: Input should be one of {spec['enum']}")
            if "exclusiveMinimum" in spec and got <= spec["exclusiveMinimum"]:
                raise ValueError(f"{key}: Input should be greater than {spec['exclusiveMinimum']}")
        return values

    def run(self, call, values):
        """Call the plugin with arguments ``parse`` accepted, as Hermes does."""
        return self.function(call, **dict(values))


class _Command:
    def __init__(self, name: str, fn: Any, description: str, args_hint: str) -> None:
        self.name, self.callback, self.description, self.args_hint = name, fn, description, args_hint


class Plugin:
    def __init__(self) -> None:
        self._tools: dict[str, _Tool] = {}
        self._subscriptions: list = []
        self._extensions: dict[str, _Command] = {}
        self._setup = None

    def tool(self, fn=None, *, toolset=None, summary="", emoji="", **_):
        if not isinstance(summary, str) or (summary and len(summary.strip().splitlines()) != 1):
            raise ValueError("summary must be a single line of text")

        def declare(callback):
            tool = _Tool(callback, toolset, emoji, summary.strip())
            if tool.name in self._tools:
                raise ValueError(f"Duplicate tool: {tool.name}")
            self._tools[tool.name] = tool
            return callback

        return declare if fn is None else declare(fn)

    def on(self, event: Hook, *, hold_stream: bool = False):
        if not isinstance(event, Hook):
            raise TypeError("Select a hook from a domain, such as model.output")

        def subscribe(fn):
            _check(fn, (HookContext, event.event), f"(ctx: HookContext, event: {event.event.__name__})")
            self._subscriptions.append(types.SimpleNamespace(hook=event, callback=fn, hold_stream=hold_stream))
            return fn

        return subscribe

    def command(self, name: str, description: str = "", *, args_hint: str = "", **_):
        def declare(fn):
            _check(fn, (CommandContext, str), "(ctx: CommandContext, raw_args: str)")
            if name in self._extensions:
                raise ValueError(f"Duplicate SlashCommand: {name}")
            self._extensions[name] = _Command(name, fn, description or inspect.getdoc(fn) or name, args_hint)
            return fn

        return declare

    def setup(self, fn):
        if self._setup is not None:
            raise ValueError("Only one setup function is allowed per plugin")
        fields = _fields(fn)
        if len(fields) != 1 or fields[0].annotation is not SetupContext:
            raise TypeError(f"{fn.__name__}: setup expects (ctx: SetupContext)")
        self._setup = fn
        return fn

    @property
    def initializer(self):
        return self._setup

    @property
    def tools(self) -> tuple:
        return tuple(self._tools.values())

    @property
    def subscriptions(self) -> tuple:
        return tuple(self._subscriptions)

    @property
    def extensions(self) -> tuple:
        return tuple(self._extensions.values())

    def declarations(self) -> dict[str, list[str]]:
        return {
            "provides_tools": sorted(self._tools),
            "provides_middleware": [],
            "provides_hooks": sorted({s.hook.name for s in self._subscriptions}),
        }


def install() -> None:
    """Register the stub as ``hermes_sdk``, ``hermes_sdk.hooks`` and ``hermes_sdk.services``."""
    try:
        import hermes_sdk  # noqa: F401
        return  # the real SDK is importable; never shadow it
    except ModuleNotFoundError:
        pass
    services = types.ModuleType("hermes_sdk.services")
    services.Services, services.SetupContext = Services, SetupContext
    hooks = types.ModuleType("hermes_sdk.hooks")
    for name in ("Hook", "Job", "TaskClaimed", "TaskCompleted", "DispatchTick", "kanban"):
        setattr(hooks, name, globals()[name])
    root = types.ModuleType("hermes_sdk")
    root.__path__ = []  # a package, so ``from hermes_sdk.hooks import …`` resolves
    root.Plugin, root.ToolCall, root.HookContext, root.CommandContext = Plugin, ToolCall, HookContext, CommandContext
    root.Services, root.SetupContext = Services, SetupContext
    root.hooks, root.services = hooks, services
    for name, module in (("hermes_sdk", root), ("hermes_sdk.hooks", hooks), ("hermes_sdk.services", services)):
        # A real spec, so importlib.resources and traceback formatting treat it as a package.
        module.__spec__ = importlib.machinery.ModuleSpec(name, loader=None, is_package=name == "hermes_sdk")
        module.__file__ = __file__
        sys.modules[name] = module
