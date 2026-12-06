# Evals

Harbor adapter and job configs for benchmarking Cortex Code. The strategy, and what the numbers mean, is in [docs/evals/README.md](../docs/evals/README.md).

## Running

Needs Docker and [uv](https://docs.astral.sh/uv/).

```bash
cd evals
uv sync
./scripts/pack.sh                        # build and pack Cortex + Cortex Code into .dist/
export CORTEX_EVAL_API_KEY=...           # an API key for the provider in model_name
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
