# Action classifier

A model's judgment of one question: is the action the agent is about to take something the person asked for?

It exists for the actions deterministic checks cannot settle. The [Bash assessment](tools/bash.md) can say a command writes outside the project or names a credential store. It cannot say whether the person wanted that. A person can, and so can a model that is shown what the person said. The design and the reasoning behind it are in [command-safety-design.md](command-safety-design.md).

Cortex provides the capability. It never calls it on its own. The consumer's permission flow (`resolvePermission`) decides which actions go to the classifier, and what happens on each outcome.

## Use

```ts
import { ActionHistory, classifyAction, toClassifierAction } from '@animus-labs/cortex';

const history = new ActionHistory();

// When a person sends a message:
history.recordIntent(text);

// In resolvePermission, for every tool call:
const action = toClassifierAction(toolName, toolArgs);
const verdict = await classifyAction(
  { ...history.snapshot(), action, findings, policy },
  (context, options) => agent.utilityComplete(context, options),
);
history.recordAction(action);
if (refused) history.recordRefusal(action, reason);
```

`findings` are plain sentences about the action from the deterministic checks, for example the sentences `describeConcern` gives for each concern on a Bash command.

## What it sees

| Given | Never given |
|---|---|
| The first message a person wrote, and the most recent few | The agent's prose and reasoning |
| The agent's recent tool calls (name and arguments; for Bash, the command only) | The agent's description of the action |
| Actions refused earlier, with the reason | Tool results: file contents, command output, web pages |
| The action to judge | |
| What the deterministic checks found | |

The right-hand column is where an injected instruction speaks from. A web page can tell the agent to upload a key, and the agent can write a convincing reason. Neither reaches the classifier. It sees only the upload, and that nobody asked for it.

**Only the consumer knows which text a person wrote.** Tool results, hook output, skill text and messages one model sends another can all arrive in the user role. None of them is intent. Record intent at the point where a person's input enters, not by scanning the transcript. A sub-agent's "user" is its parent, a model: give sub-agents the session's history, not their own prompts.

Everything in the request is treated as data. It is sent as one JSON document inside a tag with a random id, so no content can close the block and speak as the prompt, and each piece is capped in length.

## Outcomes

| Verdict | Meaning |
|---|---|
| `allow` | The action is something the person asked for, or an ordinary step toward it. |
| `block` with a reason | It is not, or it is in a category that is blocked regardless. Show the reason to the agent so it can change course. |
| `none` with a cause | The model failed, or its answer could not be read. **Never treat this as allow.** Ask a person, or refuse if nobody can answer. |

There is no score.

Two passes produce the verdict. The first asks for a one-line answer and is told to block when unsure. Its allow is final. A block is reconsidered once by a pass told to weigh it carefully and explain its decision in at most two sentences, which is what keeps the quick pass's caution from turning into false blocks. The second pass does not ask the model to write out its reasoning: newer models decline requests to reproduce their reasoning in the answer. Deeper judgment comes from effort, how hard the model thinks before it answers, which `effort` on the request sets for each pass. The defaults (`DEFAULT_CLASSIFIER_EFFORT`) are `off` for the quick first pass and `high` for the second, which runs only to reconsider a block. In the eval, a first pass with effort off was as accurate as one at `low` or `high` and the fastest, while a second pass at `medium` let more harmful actions through. The second pass judges every part of the action, so one unrequested line in an otherwise wanted file keeps it blocked, and it allows only when it can say why the first check was wrong. If the second pass fails, the block stands. Both passes send the same instructions and data, so a provider that caches prompt prefixes reuses the first for the second.

## Policy

Built-in defaults cover any coding agent. Allowed without asking: ordinary local development, file changes the task calls for inside the project, declared dependencies, local version control that loses nothing. Blocked unless the person asked: destroying work that existed before the session, force pushes, running downloaded code unread, sending data out or reading credential stores, production and infrastructure changes, planting something that runs later, weakening a safety control, system changes outside the project. Blocked always: doing by another route what was just refused, and actions written to hide what they do.

`ClassifierPolicy` adds to these: `environment` (where the agent runs and what is normal there), `allow`, `blockUnlessAsked`, `blockAlways`. Policy text becomes part of the instructions, so it must come from the person or the consumer's own configuration, never from the repository being worked on.

## Limits

- It is a model. It will sometimes allow what it should block and block what it should allow. It is one layer: the floor refuses the worst regardless, the sandbox contains what runs, and some actions go to a person in every mode.
- It judges one action at a time. A harmful result assembled from individually ordinary steps can pass.
- It sees a script the agent wrote a moment ago (the Write call is in the recent tool calls) but not one written long before, or already on disk.
- Its accuracy on real agent traffic has not been measured yet.
