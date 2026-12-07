import asyncio
import json
from pathlib import Path

import pytest

from harbor.models.agent.context import AgentContext
from harbor_agents.cortex_code import (
    CortexCode,
    CortexCodeOptions,
    apply_completed,
    credentials_file,
    exec_flags,
    key_env_names,
    read_events,
    split_model,
)


def started(session_id="s1", resumed=False):
    return {"v": 1, "type": "exec.started", "ts": 1, "cliVersion": "0.7.0", "sessionId": session_id, "resumed": resumed}


def opened(mode="passthrough"):
    return {"v": 1, "type": "session.opened", "seq": 0, "mode": mode, "cortexVersion": "0.7.0", "loops": []}


def completed(cost=0.5, status="completed", tokens=None):
    tokens = tokens or {"input": 100, "output": 20, "cacheRead": 300, "cacheWrite": 50}
    return {
        "v": 1,
        "type": "exec.completed",
        "status": status,
        "exitCode": 0 if status == "completed" else 1,
        "durationMs": 1234,
        "finalReply": "done",
        "usage": {"total": {"costUsd": cost, "turns": 3, "tokens": tokens}, "perLoop": {}, "utility": {}},
    }


def test_split_model_keeps_slashes_in_the_model_id():
    assert split_model("anthropic/claude-opus-5-5") == ("anthropic", "claude-opus-5-5")
    assert split_model("openrouter/meta/llama-5") == ("openrouter", "meta/llama-5")
    for bad in (None, "claude-opus-5-5", "/x", "x/"):
        with pytest.raises(ValueError):
            split_model(bad)


def test_credentials_file_matches_the_cortex_code_store_shape():
    data = json.loads(credentials_file("anthropic", "claude-opus-5-5", "sk-test", 42))
    assert data["version"] == 1
    assert data["defaultProvider"] == "anthropic"
    assert data["defaultModel"] == "claude-opus-5-5"
    assert data["providers"]["anthropic"] == {
        "provider": "anthropic",
        "method": "api_key",
        "apiKey": "sk-test",
        "addedAt": 42,
    }


def test_exec_flags_default_and_full():
    base = exec_flags(CortexCodeOptions(), "anthropic", "m", resume=False)
    assert base == ["--json", "--permission-mode", "auto", "--sandbox", "off", "--provider", "anthropic", "--model", "m"]

    full = exec_flags(
        CortexCodeOptions(duplex=False, effort="high", max_cost_usd=2.5, include_reasoning=True),
        "anthropic",
        "m",
        resume=True,
    )
    assert full[9:] == ["--no-duplex", "--effort", "high", "--max-cost", "2.5", "--include-reasoning", "--continue"]
    assert "--duplex" in exec_flags(CortexCodeOptions(duplex=True), "a", "m", resume=False)


def test_usage_follows_harbor_token_convention(tmp_path: Path):
    context = AgentContext()
    apply_completed(context, [started(), opened(), completed()])
    assert context.n_input_tokens == 100 + 300 + 50
    assert context.n_cache_tokens == 300
    assert context.n_output_tokens == 20
    assert context.cost_usd == 0.5
    assert context.metadata["status"] == "completed"
    assert context.metadata["mode"] == "passthrough"
    assert context.metadata["turns"] == 3


def test_reports_only_the_last_run_in_an_appended_stream():
    context = AgentContext()
    events = [started("s1"), opened(), completed(cost=1.0), started("s1", resumed=True), opened(), completed(cost=0.25)]
    apply_completed(context, events)
    assert context.cost_usd == 0.25
    assert context.metadata["resumed"] is True


def test_a_killed_run_reports_incomplete_without_usage():
    context = AgentContext()
    # The previous step completed; this one was killed before exec.completed.
    apply_completed(context, [started(), opened(), completed(cost=1.0), started(resumed=True), opened()])
    assert context.metadata["status"] == "incomplete"
    assert context.cost_usd is None


def test_read_events_skips_a_torn_last_line(tmp_path: Path):
    path = tmp_path / "cortex-exec.jsonl"
    path.write_text(json.dumps(started()) + "\n" + json.dumps(opened()) + '\n{"type": "log.ent')
    assert [e["type"] for e in read_events(path)] == ["exec.started", "session.opened"]
    assert read_events(tmp_path / "missing.jsonl") == []


@pytest.mark.parametrize("resume", [False, True])
def test_forwards_explicit_web_search_opt_out(tmp_path: Path, resume: bool):
    agent = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5", disable_web_search=True)
    agent._validate()
    assert agent.name() == "animus-cortex-code"
    assert "--no-web-fetch" in exec_flags(agent.options, "anthropic", "m", resume=resume)


def test_harbor_network_policy_can_default_web_search_off(tmp_path: Path):
    agent = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5")
    asyncio.run(agent.set_web_tools_disabled(True, None))
    assert "--no-web-fetch" in exec_flags(agent.options, "anthropic", "m", resume=False)
    asyncio.run(agent.set_web_tools_disabled(False, None))
    assert "--no-web-fetch" not in exec_flags(agent.options, "anthropic", "m", resume=True)

    explicit = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5", disable_web_search=False)
    asyncio.run(explicit.set_web_tools_disabled(True, None))
    assert "--no-web-fetch" not in exec_flags(explicit.options, "anthropic", "m", resume=False)


def test_populate_reads_the_synced_stream(tmp_path: Path):
    (tmp_path / "cortex-exec.jsonl").write_text(
        "\n".join(json.dumps(e) for e in [started(), opened("duplex"), completed(cost=0.75)]) + "\n"
    )
    agent = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5")
    context = AgentContext()
    agent.populate_context_post_run(context)
    assert context.cost_usd == 0.75
    assert context.metadata["mode"] == "duplex"


def test_key_env_names_are_per_provider_with_a_fallback():
    assert key_env_names("anthropic") == ("CORTEX_EVAL_ANTHROPIC_API_KEY", "CORTEX_EVAL_API_KEY")
    assert key_env_names("openai") == ("CORTEX_EVAL_OPENAI_API_KEY", "CORTEX_EVAL_API_KEY")
    assert key_env_names("openai-codex")[0] == "CORTEX_EVAL_OPENAI_CODEX_API_KEY"


def test_the_provider_key_wins_over_the_fallback(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("CORTEX_EVAL_API_KEY", "generic")
    monkeypatch.setenv("CORTEX_EVAL_ANTHROPIC_API_KEY", "specific")
    agent = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5")
    assert agent._get_env(*key_env_names("anthropic")) == "specific"
    monkeypatch.delenv("CORTEX_EVAL_ANTHROPIC_API_KEY")
    assert agent._get_env(*key_env_names("anthropic")) == "generic"


def test_install_needs_the_bundle_and_refuses_an_npm_version(tmp_path: Path):
    agent = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5", package_dir=str(tmp_path))
    with pytest.raises(FileNotFoundError, match="pack.sh"):
        agent._bundle()
    (tmp_path / "cortex-eval-linux-amd64.tgz").write_bytes(b"")
    assert agent._bundle().name == "cortex-eval-linux-amd64.tgz"

    pinned = CortexCode(logs_dir=tmp_path, model_name="anthropic/claude-opus-5-5", version="0.7.0")
    with pytest.raises(ValueError, match="pack.sh --npm 0.7.0"):
        asyncio.run(pinned.install(None))  # refuses before touching the environment


def test_the_cli_runs_with_the_bundled_node_not_path():
    from harbor_agents.cortex_code import CORTEX_CLI

    agent_cmd = CortexCode(logs_dir=Path("/tmp"), model_name="anthropic/claude-opus-5-5").get_version_command()
    assert agent_cmd == f"{CORTEX_CLI} --version"
    assert CORTEX_CLI.startswith('"$HOME/.cortex-eval/node/bin/node" ')
