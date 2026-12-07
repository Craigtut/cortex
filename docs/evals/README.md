# Evaluating the harness

How we tell whether Cortex is getting better: against other harnesses, and against its own earlier versions.

> **STATUS: ADAPTER BUILT, NO BENCHMARK RUN YET.** Strategy agreed on 2026-12-05. [`cortex exec`](../cortex-code/exec-mode.md), the [session stream](../cortex/session-stream.md) and the Harbor adapter in [`evals/`](../../evals/README.md) are built. The adapter has run a full trial in local Docker (install, credentials, run, logs, scoring) against an invalid key; no trial has run against a live model. Everything under [Later](#later) is recorded so the approach isn't lost, not planned work.

## The gap

Unit tests prove the code does what we wrote. They can't tell us whether what we wrote makes the agent better at its job. Two questions have no answer today:

1. **Benchmarking:** where does our agent land on the public benchmarks that other harnesses (Claude Code, Codex, OpenHands and the rest) have already published results for, and at what cost and speed?
2. **Ablation and regression:** when we change a component (a new memory system, a prompt rewrite, duplex vs passthrough), is the agent better or worse than before?

They need different setups, and trying to make one tool answer both is what made earlier attempts feel heavy.

A third, smaller thing already exists and stays as it is: `packages/cortex/tests/eval` runs component checks against a real provider (request shape after a swap, cache hits, judge-scored output). It answers "does this mechanism work" in seconds, not "is the agent better" in hours.

The [action classifier](../cortex/action-classifier.md) has its own labelled set and on-demand scorer in [`evals/classifier/`](../../evals/classifier/README.md). Its dry run calls nothing; a real run calls a model and needs approval like any other.

## What we benchmark: Cortex Code

A benchmark measures a complete agent: model, prompt, tools and loop. Cortex alone isn't one, by design, since the consumer supplies the identity and the tools. Cortex Code is our reference consumer, so:

- **Against other harnesses**, Cortex Code is the entrant. We run it on the same public benchmarks and compare against their published results.
- **For Cortex changes**, Cortex Code is the test vehicle. Pin its version and config, swap only the Cortex component, compare. Its interactive layers don't affect the comparison, because they're constant across both arms and exec mode drops the TUI anyway.

## The runner: Harbor

[Harbor](https://github.com/harbor-framework/harbor) comes from the Terminal-Bench team and is the standard runner for agent benchmarks. We chose it because:

- **It's how published results are produced.** Harbor is Terminal-Bench's official harness, so a Cortex Code run under the same conditions lands on the same scale as the harnesses already on its leaderboard. It also ships adapters for Claude Code, Codex CLI and others, if we ever need a head-to-head run on a model nobody has published for.
- **One task format covers both questions.** A task is a directory: `instruction.md`, `task.toml`, an `environment/` Dockerfile, and `tests/test.sh`, which writes a reward to `/logs/verifier/reward.txt`. Public datasets and our private tasks share it.
- **Multi-step tasks** (added April 2026) run several instructions in sequence against one environment, each with its own verifier. Harbor's docs name memory and continual-learning testing as a target use, which matters for the later ablation work.
- **It scales when we need it.** Local Docker by default. `--env daytona` (or Modal and others) runs trials in parallel in the cloud. Results land in `jobs/`, and `harbor view jobs` shows trajectories side by side.

Rejected:

- **The SWE-bench harness:** it only produces Python-repo patches, and the public split is contaminated.
- **Inspect AI:** capable, but results there aren't on the scale the public leaderboards use.
- **A runner of our own:** that's exactly the burden we're avoiding.

### The Cortex Code adapter

Harbor runs CLI agents as installed agents: a Python subclass of `BaseInstalledAgent` ([docs](https://docs.harborframework.com/agents/custom-agents)). Ours is `evals/harbor_agents/cortex_code.py`, loaded by import path (`-a harbor_agents.cortex_code:CortexCode`). It registers as `animus-cortex-code`: Harbor already bundles a `cortex-code` agent, which is Snowflake's unrelated CLI of the same name (it also installs a `cortex` binary).

| Hook | Does |
|---|---|
| `install()` | Unpacks the bundle `evals/scripts/pack.sh` builds (Node 24, Cortex and Cortex Code with every dependency, prebuilt for linux/amd64) into `$HOME/.cortex-eval`. No package manager or download runs in the container, so setup takes seconds whatever the image's mirrors are doing. Node is called by path, never put on `PATH`, so the agent sees the task image's own tools. Skipped with `--ak skip_install=true` |
| `configure()` | Runs every trial. Writes `~/.cortex/credentials.json` (one API-key provider, from `CORTEX_EVAL_<PROVIDER>_API_KEY` on the host) and `~/.cortex/config.json` (`updateCheck: false`) |
| `run()` | `cortex exec --json --permission-mode auto --sandbox off --provider <p> --model <m>`, the instruction on stdin (one argument is capped at 128 KiB on Linux). Stream appended to `/logs/agent/cortex-exec.jsonl`, progress to `cortex-exec.stderr.txt`. The container is the isolation boundary, so the OS sandbox is redundant inside it. With the sandbox off, exec would default to ask mode, where every ask is refused, so the adapter passes `--auto`: the action classifier approves, and the stream records each verdict as an `exec.classifier` line. A run the classifier stops (3 blocks in a row, 20 in all) ends with status `blocked` and exit code 3 |
| `populate_context_post_run()` | Reads the last `exec.completed`: tokens (Harbor's convention, cached input included), cost including memory spend, and metadata (status, error category, mode, loops, per-loop and utility usage, session id, and the packed build's git SHA) |

Credentials: Cortex Code never reads provider keys from the environment, and the adapter keeps that path. The key is read on the host only, by the adapter, from `CORTEX_EVAL_<PROVIDER>_API_KEY` (`CORTEX_EVAL_ANTHROPIC_API_KEY`, `CORTEX_EVAL_OPENAI_API_KEY`), falling back to `CORTEX_EVAL_API_KEY`, and written into the container's credential store, where Cortex Code reads it as it does for a user. The variables are ours alone, so a key exported for another tool is never picked up. Use API keys: concurrent trials refreshing one OAuth login would rotate its refresh token out from under each other and the host. Subscription runs would need the host to own the refresh and hand each container an access token only (see [open work](../open-work.md)).

Options (`--ak`): `duplex`, `effort`, `max_cost_usd`, `include_reasoning`, `inspector` (default on), `package_dir`, `version`. Harbor's `disable_web_search=true` passes `--no-web-fetch` on every step. Harbor also defaults this option on for rollouts with restricted network policy unless explicitly set. This disables the built-in WebFetch tool, not network access through the shell or MCP; Harbor's rollout network policy is separate.

For multi-step tasks Harbor calls `resume()`, and the adapter adds `--continue` (the latest session in the task's directory, which is the previous step's), so memory carries across steps as it does for a user. Not yet exercised on a real multi-step task.

Converting our stream to Harbor's ATIF `trajectory.json` (for its trajectory viewer) is optional and comes later.

### Two records per trial

| Record | Source | Answers |
|---|---|---|
| The exec stream | `cortex exec --json` | What happened, the outcome, and what it cost. Always on, small |
| An Inspector recording | `CORTEX_INSPECT=record` with `CORTEX_INSPECT_DIR=/logs/agent/inspector` | Why. Every LLM call's exact context, cache breaks, the full memory lifecycle. Large, and imported into the [Inspector](../inspector/README.md) hub for viewing |

The stream is what we score and aggregate. The recording is what we open when a trial fails and we need to see what the model actually saw. That matters most for memory work: "task 37 failed under memory v2" becomes a question you can answer by looking at the swap that dropped the constraint.

Cortex Code must never set `inspector: { enabled: false }` in exec mode, or it overrides the environment switch.

## Budget and permission

Eval spend comes out of a limited monthly budget, so runs are sized to fit it. Every run needs explicit maintainer approval (see the project CLAUDE.md). The goal is a rough placement against published harnesses and a baseline to compare Cortex changes against, not publishable results.

| Run | Size | Cost on Opus (from the smoke run's ~$0.39 a task) | For |
|---|---|---|---|
| `tb2-smoke` | 5 tasks × 1 | ~$2 | Checking the setup after harness changes |
| Dev subset (not yet defined) | ~20 tasks × 1 | ~$8 | A Cortex change against the baseline |
| `tb2-baseline` | 89 × 1 | ~$35 | Rough leaderboard placement (about ±5 points), occasionally |

The dev subset comes from the baseline: tasks that always pass or always fail can't tell two versions apart, so it keeps the ones that vary. A cheaper model (Sonnet, Haiku) suits day-to-day comparisons; Opus is for the placement number. Compare runs per task on the same tasks, not by headline average.

## First run: Terminal-Bench

Terminal-Bench 2.0 (`terminal-bench@2.0` in Harbor's registry, 89 tasks) with Cortex Code on a model the leaderboard already has entries for. Match the published run conditions (dataset version, trial count, timeouts) so the number sits on the same scale as the listed harnesses. Record the result with its full configuration (see Reading the results).

This needs only `cortex exec` and the Harbor adapter. No live runs of other harnesses. `evals/configs/tb2-smoke.yaml` runs 5 tasks once; `tb2-baseline.yaml` runs all 89 once. The smoke run (2026-12-05, Opus 5.5, passthrough) passed 4 of 5 for $1.96; the fifth was an Anthropic cyber-safeguard refusal on the first call. The first baseline (2026-12-06, build `7e26965`, Opus 5.5 at medium thinking, one run plus two resumes) scored 83 of 89 tasks: 40 passed (48%; 45% counting the 6 unscored as failures) for about $33. Seven of the 43 failures were Anthropic refusals on the first call. Eleven trials hit Bash safety blocks: `2>/dev/null` read as a write (fixed since), code in heredocs read as paths (`//`, ` / `), loops over system paths, and real writes to `/etc` that tasks require. The 6 unscored tasks failed setup: four timed out installing Node at the same moment, two (qemu) couldn't fetch `curl` from a stale Debian mirror.

## Reading the results

- **Noise is large.** With 89 pass/fail tasks, one run's standard error is about 5 points at a 50% pass rate. A 3-point gap means nothing. Run several trials, and compare per task (paired) rather than headline averages.
- **Harness effects are real.** Same model (Opus 4.5) on SWE-bench Pro: 45.9% under a standardized scaffold, 55.4% under Claude Code ([source](https://arxiv.org/html/2605.23950v1)). Matching Claude Code is a meaningful bar, not a formality.
- **Report cost and wall time next to pass rate.** Harnesses often differ more on cost and runtime than on quality ([BankerToolBench](https://arxiv.org/pdf/2604.11304)). Memory systems trade tokens for success, so the observer and reflector spend in `settled.usage.utility` belongs in every memory comparison.
- **Pin everything and record it with the job:** model id, effort, Cortex Code version, agent mode, context limit. `session.opened` and `exec.started` carry most of this, so it's in every trial's log. A comparison months later then compares like with like.

## Build order

1. Shared agent setup extracted from `Session.start()`. Done.
2. The session stream in Cortex. Done.
3. `cortex exec`. Done.
4. `evals/` at the repo root: the Harbor adapter, the pack script and the job configs. Outside `packages/` because it targets the Cortex Code CLI and isn't published. Done.
5. The first Terminal-Bench run. Smoke run done. Baseline done: 40 of 83 scored tasks passed.

## Later

Approaches worth keeping for when we do ablation work. None of this is planned yet.

### Memory pressure: the same benchmark, squeezed

Terminal-Bench tasks are short. Most never reach compaction, so swapping memory systems barely moves the score. Re-run it with `contextWindowLimit` set low (around 30k tokens) so every task runs through observational memory. The gap between the normal and squeezed runs is what memory costs in task success, and it's the number a better memory system should shrink.

### Memory quality: private multi-step tasks

A small suite we write, 20–40 tasks to start. Step 1 sets a constraint in conversation ("never touch `legacy/`", "this repo uses tabs", "the key lives in `vault`, not `.env`"). Later steps do unrelated work long enough to force swaps. A verifier then checks the constraint held.

The constraint has to live only in the conversation. A 2026 study ([Benchmarks Are Surprisingly Compaction-Friendly](https://arxiv.org/pdf/2610.31778)) found existing benchmarks forgive bad compaction, because progress lives on disk where the agent can rediscover it. On ProgramBench, the first summary alone dropped about a third of the task's anti-cheating rules. Constraints with no trace in the filesystem separate a good memory system from a lucky one.

Grow the suite from real failures: when a session loses something a user cared about, turn it into a task.

Public long-horizon suites to look at before writing everything ourselves: [CompactionBench](https://microsoft.com/en-us/research/publication/benchmarking-long-horizon-agent-context-compaction-with-compactionbench) (Microsoft, repeated compaction across multi-turn coding sessions) and [LoCoEval](https://arxiv.org/html/2603.06358v1) (64K–256K-token repository conversations). Neither had a known Harbor adapter when this was written.

### Duplex vs passthrough

The same tasks in both modes. Pass rate and cost per task, plus `firstReplyMs` from the session stream, which is the latency duplex exists to improve. Duplex has never been tested against a live provider, so this is also its first real-world run.

## Sources

- [Harbor](https://github.com/harbor-framework/harbor), [custom agents](https://docs.harborframework.com/agents/custom-agents), [multi-step tasks](https://docs.harborframework.com/tasks/multi-step)
- [Stop Comparing LLM Agents Without Disclosing the Harness](https://arxiv.org/html/2605.23950v1)
- [Harness-Bench](https://arxiv.org/pdf/2605.27922)
- [BankerToolBench](https://arxiv.org/pdf/2604.11304)
- [Benchmarks Are Surprisingly Compaction-Friendly](https://arxiv.org/pdf/2610.31778)
- [CompactionBench](https://microsoft.com/en-us/research/publication/benchmarking-long-horizon-agent-context-compaction-with-compactionbench)
- [LoCoEval](https://arxiv.org/html/2603.06358v1)
