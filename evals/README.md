# Evals

Harbor adapter and job configs for benchmarking Cortex Code. The strategy, and what the numbers mean, is in [docs/evals/README.md](../docs/evals/README.md).

## Running

Needs Docker and [uv](https://docs.astral.sh/uv/). Every run that calls a model needs explicit maintainer approval first (see the project CLAUDE.md).

Terminal-Bench task images are large: a full run pulls about 40 GB of them, and Harbor keeps pulled images after each trial. The first baseline filled Docker Desktop's disk twice, the second time at 27 images (34 GB). Before a full run, free the space (`docker images 'alexgshaw/*' -q | xargs docker rmi`) or raise Docker Desktop's disk limit.

Keys go in `evals/.env` (ignored by git; copy `.env.example` to start). One per provider, named after the provider in `model_name`: `CORTEX_EVAL_ANTHROPIC_API_KEY` for `anthropic/...`, `CORTEX_EVAL_OPENAI_API_KEY` for `openai/...`, with `CORTEX_EVAL_API_KEY` as a fallback. Cortex Code itself never reads them; the adapter writes the run's key into each container's credential store.

```bash
cd evals
uv sync
./scripts/pack.sh                        # build the linux/amd64 install bundle into .dist/ (needs Docker)
uv run harbor run --env-file .env -c configs/tb2-smoke.yaml
uv run harbor view jobs
```

`pack.sh` builds Cortex and Cortex Code, installs them with their dependencies and Node into one bundle inside a `node:24` Linux container, and records the git SHA and Node version in `.dist/build.json`; each trial's metadata carries it. Commit before packing for a run you mean to keep. `pack.sh --npm <version>` bundles a published version instead.

Ad hoc runs take the same agent by import path:

```bash
uv run harbor run -d terminal-bench@2.0 -i '<task-name>' \
  -a harbor_agents.cortex_code:CortexCode -m anthropic/claude-opus-5-5 --ak duplex=true --env-file .env
```

## Tests

```bash
uv run pytest
```
