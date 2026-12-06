"""Harbor agent for Cortex Code (Animus Labs), run headless with ``cortex exec``.

Not to be confused with Harbor's bundled ``cortex-code`` agent, which is
Snowflake's CLI of the same name. This one registers as ``animus-cortex-code``
and is loaded by import path::

    harbor run -a harbor_agents.cortex_code:CortexCode -m anthropic/claude-opus-5-5 ...

Install
-------
Installs Node 24 with nvm, then Cortex and Cortex Code from the tarballs that
``evals/scripts/pack.sh`` builds (or from npm when ``version`` is given) into
``$HOME/.cortex-eval``. Both packages go into one project so Cortex Code
resolves the packed Cortex, not whatever version npm has published.

Credentials
-----------
Cortex Code never reads provider keys from the environment, and the adapter
keeps that path intact: it takes the key from ``CORTEX_EVAL_<PROVIDER>_API_KEY``
on the host (``CORTEX_EVAL_ANTHROPIC_API_KEY`` for ``-m anthropic/...``), falling
back to ``CORTEX_EVAL_API_KEY``, and writes it into ``~/.cortex/credentials.json``
in the container, where Cortex Code reads it as it would for a user. The
variables are ours alone, so a key exported for another tool is never picked up
by accident.
Use an API key, not an OAuth login: concurrent trials refreshing one token
would invalidate each other.

Records
-------
``/logs/agent/cortex-exec.jsonl`` is the exec stream (one file, appended per
step), ``cortex-exec.stderr.txt`` the progress text, and ``inspector/`` an
Inspector recording when ``inspector`` is on.
"""

from __future__ import annotations

import json
import re
import shlex
import time
import uuid
from pathlib import Path, PurePosixPath
from typing import Any, override

from pydantic import Field

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

AGENT_NAME = "animus-cortex-code"
FALLBACK_KEY_ENV = "CORTEX_EVAL_API_KEY"
NODE_MAJOR = 24
INSTALL_DIR = "$HOME/.cortex-eval"
PACKAGES = ("@animus-labs/cortex", "@animus-labs/cortex-code")
DEFAULT_PACKAGE_DIR = Path(__file__).resolve().parent.parent / ".dist"
STREAM_FILE = "cortex-exec.jsonl"
STDERR_FILE = "cortex-exec.stderr.txt"


class CortexCodeOptions(InstalledAgentOptions):
    """``--ak`` options. Unset values fall back to Cortex Code's own defaults."""

    duplex: bool | None = Field(
        default=None,
        description="True for duplex, false for passthrough. Unset uses Cortex Code's default (passthrough).",
    )
    effort: str | None = Field(
        default=None, description="Thinking effort (exec --effort). cortex exec validates the level."
    )
    max_cost_usd: float | None = Field(
        default=None, description="Stop the run when its spend passes this (exec --max-cost)."
    )
    include_reasoning: bool = Field(
        default=False, description="Include model reasoning in the exec stream."
    )
    inspector: bool = Field(
        default=True, description="Record every LLM call for the Inspector under /logs/agent/inspector."
    )
    package_dir: str | None = Field(
        default=None,
        description="Directory holding the packed tarballs. Default: evals/.dist. Ignored when version is set.",
    )


def split_model(model_name: str | None) -> tuple[str, str]:
    """``provider/model`` into its parts. The model id may itself contain slashes."""
    if not model_name or "/" not in model_name:
        raise ValueError(
            f"{AGENT_NAME} needs -m provider/model (for example anthropic/claude-opus-5-5), got {model_name!r}"
        )
    provider, model = model_name.split("/", 1)
    if not provider or not model:
        raise ValueError(f"{AGENT_NAME}: malformed model name {model_name!r}")
    return provider, model


def key_env_names(provider: str) -> tuple[str, str]:
    """Where a provider's key is read from on the host, most specific first."""
    slug = re.sub(r"[^A-Za-z0-9]+", "_", provider).strip("_").upper()
    return (f"CORTEX_EVAL_{slug}_API_KEY", FALLBACK_KEY_ENV)


def credentials_file(provider: str, model: str, api_key: str, now_ms: int) -> str:
    """``~/.cortex/credentials.json`` with one API-key provider, set as the default."""
    return json.dumps(
        {
            "version": 1,
            "defaultProvider": provider,
            "defaultModel": model,
            "defaultEffort": None,
            "defaultUtilityModels": {},
            "providers": {
                provider: {
                    "provider": provider,
                    "method": "api_key",
                    "apiKey": api_key,
                    "addedAt": now_ms,
                }
            },
        },
        indent=2,
    )


def exec_flags(options: CortexCodeOptions, provider: str, model: str, *, resume: bool) -> list[str]:
    """The ``cortex exec`` flags for one run. The prompt arrives on stdin."""
    flags = [
        "--json",
        "--yolo",
        # The container is the isolation boundary; the OS sandbox inside it is redundant.
        "--sandbox", "off",
        "--provider", provider,
        "--model", model,
    ]
    if options.duplex is not None:
        flags.append("--duplex" if options.duplex else "--no-duplex")
    if options.effort is not None:
        flags += ["--effort", options.effort]
    if options.max_cost_usd is not None:
        flags += ["--max-cost", str(options.max_cost_usd)]
    if options.include_reasoning:
        flags.append("--include-reasoning")
    if resume:
        # The latest session in this directory: the previous step's.
        flags.append("--continue")
    return flags


def read_events(path: Path) -> list[dict[str, Any]]:
    """Every JSON line of the stream. A torn last line (a killed run) is skipped."""
    if not path.is_file():
        return []
    events: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


def apply_completed(context: AgentContext, events: list[dict[str, Any]]) -> None:
    """Fill the context from the last run in the stream (the current step).

    Token counts follow Harbor's convention: ``n_input_tokens`` includes cached
    input (reads and writes), ``n_cache_tokens`` is cache reads.
    """
    last_start = max((i for i, e in enumerate(events) if e.get("type") == "exec.started"), default=None)
    if last_start is None:
        return
    run = events[last_start:]
    started = run[0]
    opened = next((e for e in run if e.get("type") == "session.opened"), None)
    completed = next((e for e in reversed(run) if e.get("type") == "exec.completed"), None)

    metadata: dict[str, Any] = {
        "agent": AGENT_NAME,
        "cli_version": started.get("cliVersion"),
        "session_id": started.get("sessionId"),
        "resumed": started.get("resumed"),
    }
    if opened is not None:
        metadata["mode"] = opened.get("mode")
        metadata["cortex_version"] = opened.get("cortexVersion")
        metadata["loops"] = opened.get("loops")
    if completed is None:
        # Killed before it could report (a timeout): what's known, no usage.
        metadata["status"] = "incomplete"
        context.metadata = metadata
        return

    metadata.update(
        status=completed.get("status"),
        exit_code=completed.get("exitCode"),
        duration_ms=completed.get("durationMs"),
        error=completed.get("error"),
    )
    usage = completed.get("usage")
    if usage:
        total = usage.get("total", {})
        tokens = total.get("tokens", {})
        cache_read = int(tokens.get("cacheRead", 0))
        cache_write = int(tokens.get("cacheWrite", 0))
        context.n_input_tokens = int(tokens.get("input", 0)) + cache_read + cache_write
        context.n_cache_tokens = cache_read
        context.n_output_tokens = int(tokens.get("output", 0))
        context.cost_usd = float(total.get("costUsd", 0.0))
        metadata["turns"] = total.get("turns")
        metadata["per_loop"] = usage.get("perLoop")
        metadata["utility"] = usage.get("utility")
    context.metadata = metadata


class CortexCode(BaseInstalledAgent):
    """Cortex Code in the task container, one ``cortex exec`` per instruction."""

    capabilities = AgentCapabilities(resume=True)
    options_model = CortexCodeOptions
    # What install() put in the container (pack.sh's build.json, or the npm
    # version). None when the install was skipped.
    _build: dict[str, Any] | None = None

    @staticmethod
    @override
    def name() -> str:
        return AGENT_NAME

    @property
    def _options(self) -> CortexCodeOptions:
        assert isinstance(self.options, CortexCodeOptions)
        return self.options

    def _validate(self) -> None:
        options = self._options
        if options.disable_web_search:
            raise ValueError(f"{AGENT_NAME} can't disable web tools yet: Cortex Code has no switch for it")
        if options.base_url is not None:
            raise ValueError(f"{AGENT_NAME} doesn't support base_url")
        if options.reasoning_effort is not None:
            raise ValueError(f"{AGENT_NAME}: use --ak effort=<level> instead of reasoning_effort")
        split_model(self.model_name)

    def _shell_prelude(self) -> str:
        return (
            'export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh" >/dev/null 2>&1; '
            f'export PATH="{INSTALL_DIR}/node_modules/.bin:$PATH"; '
        )

    @override
    def get_version_command(self) -> str | None:
        return f"{self._shell_prelude()}cortex --version"

    @override
    def parse_version(self, stdout: str) -> str:
        for line in stdout.splitlines():
            line = line.strip()
            if line:
                return line.removeprefix("cortex").strip().removeprefix("v")
        return stdout.strip()

    def _package_dir(self) -> Path:
        return Path(self._options.package_dir) if self._options.package_dir else DEFAULT_PACKAGE_DIR

    def _tarballs(self) -> list[Path]:
        package_dir = self._package_dir()
        found = []
        for package in PACKAGES:
            stem = package.lstrip("@").replace("/", "-")
            matches = sorted(package_dir.glob(f"{stem}-[0-9]*.tgz"))
            if len(matches) != 1:
                raise FileNotFoundError(
                    f"{AGENT_NAME}: expected one {stem}-<version>.tgz in {package_dir}, found {len(matches)}. "
                    "Run evals/scripts/pack.sh, or pass --ak version=<npm version>."
                )
            found.append(matches[0])
        return found

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        self._validate()
        await self.ensure_system_dependencies(environment, ("curl", "git", "bash"))
        await self.exec_as_agent(environment, command=f"set -euo pipefail; {nvm_node_install_snippet(NODE_MAJOR)}")

        if self._version:
            specs = " ".join(shlex.quote(f"{p}@{self._version}") for p in PACKAGES)
            self._build = {"npm": self._version}
        else:
            build_file = self._package_dir() / "build.json"
            self._build = json.loads(build_file.read_text()) if build_file.is_file() else None
            remote = []
            for tarball in self._tarballs():
                target = f"/tmp/{tarball.name}"
                await self._upload_agent_owned_file(environment, tarball, target)
                remote.append(target)
            specs = " ".join(shlex.quote(r) for r in remote)

        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                'export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; '
                f'mkdir -p "{INSTALL_DIR}" && cd "{INSTALL_DIR}" && '
                "{ [ -f package.json ] || echo '{\"name\":\"cortex-eval\",\"private\":true}' > package.json; } && "
                f"npm install --no-audit --no-fund --loglevel=error {specs} && "
                "./node_modules/.bin/cortex --version"
            ),
        )

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        self._validate()
        provider, model = split_model(self.model_name)
        names = key_env_names(provider)
        api_key = self._get_env(*names)
        if not api_key:
            raise ValueError(
                f"{AGENT_NAME} needs an API key for {provider}: set {names[0]} "
                f"(or {names[1]}) on the host, or pass it with --ae"
            )
        await self.exec_as_agent(environment, command='mkdir -p "$HOME/.cortex" && chmod 700 "$HOME/.cortex"')
        home = (await self.exec_as_agent(environment, command='printf %s "$HOME"')).stdout.strip()
        await self._upload_config_text(
            environment,
            content=credentials_file(provider, model, api_key, int(time.time() * 1000)),
            remote_path=f"{home}/.cortex/credentials.json",
            filename="credentials.json",
        )
        # No npm update check from inside a benchmark container.
        await self._upload_config_text(
            environment,
            content=json.dumps({"updateCheck": False}, indent=2),
            remote_path=f"{home}/.cortex/config.json",
            filename="config.json",
        )

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        provider, model = split_model(self.model_name)
        logs = PurePosixPath(self.environment_logs_dir)
        flags = " ".join(shlex.quote(f) for f in exec_flags(self._options, provider, model, resume=self._resume))

        env: dict[str, str] = {}
        if self._options.inspector:
            env["CORTEX_INSPECT"] = "record"
            env["CORTEX_INSPECT_DIR"] = (logs / "inspector").as_posix()

        # One argument is capped at 128 KiB on Linux, so the prompt goes in on
        # stdin from a file. The shell opens it before removing it.
        instruction_path = f"/tmp/cortex-exec-instruction-{uuid.uuid4().hex}.txt"
        await self._upload_config_text(
            environment, content=instruction, remote_path=instruction_path, filename="instruction.txt"
        )
        await self.exec_as_agent(
            environment,
            command=(
                f"{self._shell_prelude()}"
                f"mkdir -p {shlex.quote(logs.as_posix())}; "
                f"{{ rm -f {instruction_path}; "
                f"cortex exec {flags} 2>>{shlex.quote((logs / STDERR_FILE).as_posix())}; }} "
                f"<{instruction_path} | tee -a {shlex.quote((logs / STREAM_FILE).as_posix())}"
            ),
            env=env,
        )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        apply_completed(context, read_events(self.logs_dir / STREAM_FILE))
        if self._build is not None and context.metadata is not None:
            context.metadata["build"] = self._build
