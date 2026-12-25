# Example agents

Copy one of these agents when you do not want to start from an empty file. Try its prompt, then change the agent to fit your work.

## Install an example

Choose a file from [`agents/`](agents/). Before you download it to `~/.pi/agent/agents/`, check that no file there has the same name.

From the root of a clone of this repository, you can copy it instead. `cp -i` asks before it replaces a file:

```sh
mkdir -p ~/.pi/agent/agents
cp -i docs/examples/agents/scout.md ~/.pi/agent/agents/
```

Then start Pi in a project, or run `/reload` if Pi is open. Type the prompt of the example.

To share an agent with everyone who works on a project, put it in the project's `.pi/agents/` folder and [trust the project](../agent-definitions.md#trust-a-project-to-use-its-agents).

The examples use the parent's model. To choose another one, add a `model` line (see [Agent definition fields](../reference/frontmatter.md)).

## Find code with `scout`

[`scout`](agents/scout.md) finds code and reports the files and line numbers. It has no tools to edit files or run commands, and you can keep typing while it searches.

```text
Use the scout agent to find where this project reads its configuration.
```

## Make one change with `worker`

[`worker`](agents/worker.md) makes one change in its own copy of the code and returns a branch. It has 30 minutes and gets a warning in time to write its report.

Use it in a Git repository with at least one commit. Anywhere else, it edits your files directly. If your tests need ignored files such as `node_modules/`, first list them in a `.worktreeinclude` file (see [Give a child its own copy of the code](../worktrees.md)).

Put in a function and a file of your own:

```text
Use the worker agent to add tests for parsePort in src/config.js. Then apply its changes to my files.
```

## Check a change with `reviewer`

[`reviewer`](agents/reviewer.md) checks a finished change and returns a verdict. The parent waits for it, for 20 minutes at most.

The reviewer has no edit tools, but it keeps `bash` to run your tests. Only its instructions stop it from changing files with `bash`.

Try it with uncommitted changes in your repository:

```text
Use the reviewer agent to review my uncommitted changes. Then tell me what I must fix.
```

## Work side by side with `pair`

[`pair`](agents/pair.md) opens a terminal where you work with a child that already knows your conversation. It needs the setup in [Watch children in the Herdr app](../herdr.md).

You, the parent, and the child share the same files, so do not let the parent edit while you work with the child. First discuss a change with the parent. Then type:

```text
Open the pair agent so that I can work on this change with it.
```

The child proposes a plan and waits for your answer. When you are done, say so, wait for its report, and quit Pi in that terminal. The parent then gets the report.

## Build a feature with `feature-lead`

[`feature-lead`](agents/feature-lead.md) splits a feature into parts and gives them to `scout`, `worker`, and `reviewer`, at most three at once. Install those three agents too. It applies the changes to your files and does not commit them.

If you keep these agents in a project's `.pi/agents/` folder, add `flags: --approve` to `feature-lead`, or it cannot find the other three. The flag also lets it load the project's extensions, so use it only in a project whose code you trust.

Use it in a Git repository with at least one commit. Describe a feature of your own that has separate parts:

```text
Use the feature-lead agent to add a --json flag to the list command and a --quiet flag to the build command, both with tests.
```
