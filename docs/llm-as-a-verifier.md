# Run several attempts and keep the best one

For a hard task, you can run several independent attempts at once. A second model, the [verifier](https://arxiv.org/abs/2607.05391), compares the results and picks the best.

Use it for a task where a wrong result costs you more than extra model requests, such as a bug with an unclear cause. Do not use it for a rename or a search.

## Know what it costs and what it sends

You pay for every attempt in full, and then for the verifier. By default, 3 attempts need up to 60 comparisons, each at least one request. With 2 attempts it is up to 24, and with 4 up to 96.

The verifier's provider receives your task and the messages, commands, edits, and command output of each attempt. That includes any secret in the output, so choose a provider that you trust with your code. Keep the task small, because the verifier reads about 24,000 characters of each attempt and skips the middle of a longer one.

## Set it up

You need:

- a Git repository with at least one commit
- Linux or macOS, with `uv` or `python3`
- internet access on the first run, which installs the [`llm-verifier`](https://github.com/llm-as-a-verifier/llm-as-a-verifier) Python library
- a verifier model that meets the requirements in [Verifier models](reference/verifier-models.md)

This example uses DeepSeek as the verifier. Save its API key with `/login`.

Then save this agent as `~/.pi/agent/agents/bug-fixer.md`:

```markdown
---
name: bug-fixer
description: Finds the cause of a bug and fixes it. Use when the cause is unclear.
llm-as-a-verifier: true
llm-as-a-verifier-candidates: 3
llm-as-a-verifier-model: deepseek/deepseek-flash
llm-as-a-verifier-criteria: code-change
---

Reproduce the bug, find its cause, and fix it. Run the tests after the fix.
Quote the test output in your report.
```

The field names call attempts `candidates`. Here the agent's model tries the fix three times, and DeepSeek compares the results by `code-change`, a built-in set of rules for judging code. For other values, see [Agent definition fields](reference/frontmatter.md).

## Start a run

The attempts run in the background, each in its own worktree, a separate copy of your code. They start from your current files, uncommitted changes included. Each one counts toward the [limit on running children](child-capabilities.md#limit-how-many-children-run-at-once).

Time limits and closing Pi do not stop a run. To stop all attempts, stop the run in `/subagents`. If you close Pi, the result arrives when you open the session again.

Start Pi in your repository and ask for the agent:

```text
Use bug-fixer to find out why some invoice totals are off by one cent, and fix it.
```

## Use the result

You get the report of the best attempt. If that attempt changed files, a command that applies its changes follows the report. Your files stay as they are until you or the parent runs that command. To apply the changes, type:

```text
Apply the changes from bug-fixer and run the tests.
```

You cannot resume an attempt. For more work, apply the changes and start a new run.

A run fails when fewer than two attempts finish, when they all end with the same result, or when the verifier cannot judge them. The message gives the reason and names the branches, so you can still use a finished attempt.

Every attempt stays on a branch, so you can compare the others with the winner. Do not push these branches, because they can hold files that you never committed. List them with `git branch --list 'verifier/*'`.

If the message names the worktree folder of an attempt, first follow the cleanup steps in [Give a child its own copy of the code](worktrees.md). Save the work you need, then delete each branch with `git branch -D '<branch>'`.

The result also names a folder with the records of the run. Do not share that folder, because it can hold your API keys.

## Choose what the verifier judges

Criteria are the rules that the verifier judges by. Set `llm-as-a-verifier-criteria` to one of the built-in sets:

- `generic`, the default, checks whether the answer fits the task, is complete and honest, and is supported by evidence.
- `code-change` checks whether the change fixes the cause, would pass a code review, and was tested.
- `research` checks sources, comparisons, and recommendations.

Write few criteria of your own, because with 3 attempts each one adds up to 20 comparisons. To write a set, save a file such as `~/.pi/agent/agents/criteria/migration.md`. In a [trusted project](agent-definitions.md#trust-a-project-to-use-its-agents), you can use `.pi/agents/criteria/migration.md` instead. Then set `llm-as-a-verifier-criteria: migration`.

Keep the two `##` headings of this example. Under `Ground Truth Note`, write what holds for every criterion. Start each criterion with a `###` heading:

```markdown
# Database migration

## Ground Truth Note

Do not trust the agent's own claims of success.

## Criteria

### Reversible

Score HIGH when the output shows a successful rollback on a test database.
Score LOW when the rollback is missing or untested. Ignore naming.
```

Say what scores high, what scores low, and what to ignore. Ask for proof in text, such as test output, because the verifier sees no images and none of the model's thinking. Tell the agent to keep that output short. The verifier skips the middle of any output over about 4,000 characters.
