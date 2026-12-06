# Evals

Harbor adapter and job configs for benchmarking Cortex Code. The strategy, and what the numbers mean, is in [docs/evals/README.md](../docs/evals/README.md).

## Running

Needs Docker and [uv](https://docs.astral.sh/uv/).

Keys come from `CORTEX_EVAL_<PROVIDER>_API_KEY` on the host, named after the provider in `model_name` (`CORTEX_EVAL_ANTHROPIC_API_KEY` for `anthropic/...`, `CORTEX_EVAL_OPENAI_API_KEY` for `openai/...`), with `CORTEX_EVAL_API_KEY` as a fallback. Cortex Code itself never reads them; the adapter writes the key into each container's credential store. Keep them in a private file outside the repo:

```bash
mkdir -p ~/.config/cortex-evals
cat > ~/.config/cortex-evals/keys.env <<'KEYS'
CORTEX_EVAL_ANTHROPIC_API_KEY=sk-ant-...
CORTEX_EVAL_OPENAI_API_KEY=sk-...
KEYS
chmod 600 ~/.config/cortex-evals/keys.env
```

Then:

```bash
cd evals
uv sync
./scripts/pack.sh                        # build and pack Cortex + Cortex Code into .dist/
set -a; . ~/.config/cortex-evals/keys.env; set +a
uv run harbor run -c configs/tb2-smoke.yaml
uv run harbor view jobs
```

`pack.sh` records the git SHA it built from in `.dist/build.json`, and each trial's metadata carries it. Commit before packing for a run you mean to keep.

Ad hoc runs take the same agent by import path:

```bash
uv run harbor run -d terminal-bench@2.0 -i '<task-name>' \
  -a harbor_agents.cortex_code:CortexCode -m anthropic/claude-opus-5-5 --ak duplex=true
```

## Tests

```bash
uv run pytest
```
