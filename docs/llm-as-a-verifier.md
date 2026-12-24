# LLM-as-a-verifier

With `llm-as-a-verifier`, one launch runs several attempts at the same task, and a second model picks the best one. The feature uses the [LLM-as-a-Verifier](https://github.com/llm-as-a-verifier/llm-as-a-verifier) technique ([paper](https://arxiv.org/abs/2607.05391)).

## Decide whether it is worth the cost

Use it when attempts at a task often differ in quality and a wrong result costs more than extra model calls. A bug fix with an unclear cause is a good fit. A rename or a file search is not.

You pay for every attempt in full, plus the verifier's calls. The number of verifier calls depends on the attempts and on the criteria in the criteria file:

| Attempts | Verifier calls with 3 criteria |
| --- | --- |
| 2 | up to 36 |
| 3 | up to 72 |
| 4 | up to 108 |
| 5 | up to 144 |

The verifier reads at most about 24,000 characters of each attempt. In a longer attempt it sees the start and the end, but not the middle. Give these agents small, focused tasks.

## Turn it on

Before the first launch, check these requirements:

- The launch folder is in a Git repository with at least one commit. Uncommitted changes are fine.
- You run Linux or macOS, with `uv` or `python3` installed.
- The machine can reach PyPI on the first run, when pi-subagents installs the [`llm-verifier`](https://pypi.org/project/llm-verifier/) library into its cache folder.
- The verifier model returns `logprobs`. See [Choose a backend](#choose-a-backend).

Then add these fields to an [agent definition](agent-definitions.md):

```yaml
llm-as-a-verifier: true
llm-as-a-verifier-candidates: 3
llm-as-a-verifier-model: deepseek/deepseek-v4-flash
llm-as-a-verifier-criteria: code-change
```

The attempts use the agent's own model. `llm-as-a-verifier-model` sets only the model that judges them.

These agents always run in the background and in [worktrees](worktrees.md), and time limits do not stop them. Watch the run and stop it yourself if it hangs. The [frontmatter reference](reference/frontmatter.md#llm-as-a-verifier) lists the values of each field and the fields that have no effect.

## What happens on a launch

You launch the agent like any other. All attempts start from the same snapshot of your files, uncommitted files included, and run at the same time.

At least two attempts must finish with different results. If all of them produce the same files and the same report, the run fails and there is no winner.

The run continues when you close or reload the parent session. You get the result when you open that session again. A `pi -p` parent waits for the result in the tool call.

To stop a run, use `subagent_kill` or stop it in `/subagents`. Both stop all attempts.

## Use the result

The parent receives these parts in one message:

- The final report of the winning attempt.
- The handoff of the winner's branch, with the command that applies its changes.
- A footer that names the winner, the verifier's call and token counts, the other attempts' branches, and the folder with the run's files.

Nothing changes in your checkout until someone runs the command from the handoff. [Child worktrees](worktrees.md) explains the handoff.

Attempt branches are named `verifier/<title>-<suffix>/attempt-<number>`. pi-subagents never deletes them, so you can compare the other attempts with the winner. Delete them yourself when you no longer need them.

You cannot resume an attempt. For follow-up work, apply the winner's changes and launch an agent again.

The parent's usage totals do not include what the attempts and the verifier spent.

Do not share `manifest.json` from the run's folder. It holds environment variables of the parent process and the verifier's API key.

### When a run fails

The failure message gives the reason and names the attempt branches. Finished attempts keep their work on those branches, so you can still inspect one and use it.

If only the verifier failed, the attempt folders stay too.

## Plan for the slots

Each attempt takes one slot of the parent's limit on running children. One launch with 3 attempts takes 3 slots. [Child capabilities](child-capabilities.md#set-limits-for-every-agent) explains how to change the limit.

## Set up the verifier model

You can name the model in the agent definition or in a profile file. A profile is useful when several agents share a verifier, or when the model runs on your own server.

### Name the model directly

Write `provider/model`, for example `deepseek/deepseek-v4-flash`. Add `:off`, `:low`, `:high`, or `:max` to set the reasoning effort. Other Pi thinking levels, such as `:medium`, are rejected. The suffix has an effect only with DeepSeek.

### Use a profile file

Write a name without a slash, such as `llm-as-a-verifier-model: lab`. pi-subagents then looks for the profile in this order:

1. `.pi/agents/verifiers/lab.md` in a [trusted project](agent-definitions.md#trust-a-project-to-use-its-agents)
2. `agents/verifiers/lab.md` in the [agent dir](reference/settings.md#agent-dir)

Without `llm-as-a-verifier-model`, it looks for a profile named `default` in the same folders. If there is none, the launch fails.

This profile uses a model on your own server:

```markdown
---
model: vllm/Qwen/Qwen3-32B
thinking: low
env: |
	OPENAI_BASE_URL=http://10.0.0.5:8000/v1
	OPENAI_API_KEY=your-key
---
```

A profile has these fields:

| Field | Required | Value |
| --- | --- | --- |
| `model` | yes | `provider/model`. The text before the first slash is the provider and is not sent to the server. |
| `thinking` | no | `off`, `low`, `high`, or `max` |
| `env` | no | One `NAME=value` per line. Set the credentials of one backend only. |

The file must start with `---` on its first line. Values in `env` are used as written, so `$NAME` is not expanded. Do not commit a profile that holds a real key.

### Where the URL and the key come from

pi-subagents uses the first of these that names a backend:

1. The `env` block of the profile: `OPENAI_BASE_URL` with an optional `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY`, or `VERTEX_API_KEY`.
2. The provider's entry in Pi's `models.json`, then in Pi's downloaded model catalog. The key comes from `models.json` or from the API key that you saved with `/login`. An exported `DEEPSEEK_API_KEY` or `VERTEX_API_KEY` replaces that key for `deepseek` or `gemini`.
3. Your exported variables: `DEEPSEEK_API_KEY` for the provider `deepseek`, `VERTEX_API_KEY` for `gemini`, or `OPENAI_BASE_URL` and `OPENAI_API_KEY` for any other provider.

A key in `models.json` that starts with `$` or `!` is not resolved here. Use the `env` block of a profile instead.

### Choose a backend

The backend must speak the OpenAI Chat Completions format and return `logprobs`, the probabilities of the tokens it could have written. The verifier computes its scores from them.

| Backend | Works |
| --- | --- |
| DeepSeek | yes |
| Gemini on Google Vertex, as `gemini/<model>` | yes |
| Your own OpenAI-compatible server, such as vLLM, SGLang, or llama.cpp | yes, when it returns `logprobs` |
| OpenAI | yes, for models that return `logprobs` |
| Anthropic | no |
| Proxies and aggregators | often not, because many remove `logprobs` |

Each run starts with one test request, which scores one good and one bad sample answer. When `logprobs` are missing or the good answer does not score higher, the run fails before any attempt starts.

## Choose or write criteria

Criteria tell the verifier what a good attempt looks like. Three sets are built in:

| Name | Judges |
| --- | --- |
| `generic` | Whether the answer fits the task, rests on evidence, and is complete and honest. This is the default. |
| `code-change` | Whether the change fixes the cause, passes a code review, and was tested. |
| `research` | Whether claims have sources, options are compared, and the report ends in something to act on. |

To use your own set, save it as `.pi/agents/criteria/<name>.md` in a [trusted project](agent-definitions.md#trust-a-project-to-use-its-agents) or as `agents/criteria/<name>.md` in the [agent dir](reference/settings.md#agent-dir). Then write `llm-as-a-verifier-criteria: <name>`. Your file replaces a built-in set with the same name. A value that contains a slash or a dot is a path, relative to the parent's working directory.

Keep the headings of this example, and give each criterion its own `{#id}`:

```markdown
# Migration: verifier criteria

## Ground Truth Note

Do NOT trust the agent's self-assessment or claims of success.

## Criteria

### Reversible {#reversible}

Score HIGH when the agent ran the down migration and the output shows that it
succeeded. Score LOW when no down migration exists or it was never run. Ignore
naming and formatting.

### Data kept {#data}

Score HIGH when the agent compared row counts before and after the migration.
Score LOW when the report claims that no data was lost without such output.
```

Follow these rules when you write a criterion:

- Say what earns a high score, what earns a low score, and what to ignore.
- Judge only what the verifier can see: the attempt's messages, commands, edits, tool output, and final report. It does not see images or the model's thinking.
- Ask for evidence, such as printed test output. Tell the agent in its definition to quote that evidence in its final report.
- Keep the list short. Each criterion adds up to 24 verifier calls to a run with 3 attempts.
