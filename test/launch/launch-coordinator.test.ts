import { coordinateSubagentLaunch } from "../../src/launch/launch-coordinator.ts";
import { buildBackgroundLaunchPlan } from "../../src/launch/background.ts";
import {
	ASSISTANT_MSG,
	assert,
	createTestDir,
	describe,
	readSessionEntryObjects,
	it,
	join,
	MODEL_CHANGE,
	mkdirSync,
	SESSION_HEADER,
	USER_MSG,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

void describe("launch coordinator", () => {
	void it("forces auto-exit for background launches even when the agent disables it", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "worker.md"),
			"---\nname: worker\nmode: background\nauto-exit: false\n---\nWorker body.",
		);
		const parentSession = join(cwd, "parent.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

		const plan = await buildBackgroundLaunchPlan(
			{
				name: "background-worker",
				title: "Background worker",
				task: "Do the work",
				agent: "worker",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
				},
			},
		);

		assert.equal(plan.launch.prepared.agentDefs?.autoExit, true);
		assert.equal(plan.launch.envVars.PI_SUBAGENT_AUTO_EXIT, "1");
		assert.equal(plan.launch.launchMetadata.autoExit, true);
		assert.match(plan.fullTask, /Complete your task autonomously\./);
		assert.doesNotMatch(plan.fullTask, /MUST call the subagent_done tool/);
	});

	// A fork, and a no-session child (which inherits context like a fork), gets its task
	// directly after the inherited transcript. Its agent body must still arrive with it:
	// the boundary message tells the child not to take a role from the parent's history.
	for (const [label, frontmatter] of [
		["session-mode: fork", "session-mode: fork"],
		["no-session: true", "no-session: true"],
	] as const) {
		void it(`gives a ${label} child its agent body with the task`, async () => {
			const cwd = createTestDir();
			mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "agents", "worker.md"),
				`---\nname: worker\nmode: background\n${frontmatter}\n---\nWorker body: run the steps in order.`,
			);
			const parentSession = join(cwd, "parent.jsonl");
			writeFileSync(
				parentSession,
				`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);

			const plan = await buildBackgroundLaunchPlan(
				{ name: "forked-worker", title: "Forked worker", task: "Do the work", agent: "worker" },
				{
					cwd,
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => "asst-001",
					},
				},
			);

			assert.equal(plan.launch.directTask, true);
			assert.match(plan.fullTask, /Worker body: run the steps in order\./);
			assert.match(plan.fullTask, /Do the work/);
		});
	}

	void it("prepares, seeds, persists, and returns common launch facts", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "scout.md"),
			[
				"---",
				"name: scout",
				"session-mode: fork",
				"mode: background",
				"auto-exit: true",
				"model: provider/model",
				"thinking: high",
				"tools: read,bash",
				"deny-tools: bash",
				"skills: none",
				"extensions: none",
				"trust-project: true",
				"---",
				"You scout the codebase.",
			].join("\n"),
		);
		const parentSession = join(cwd, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${[SESSION_HEADER, MODEL_CHANGE, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		);

		const launch = await coordinateSubagentLaunch(
			{
				name: "code-scout",
				title: "Code scout",
				task: "Map launch code",
				agent: "scout",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => "asst-001",
				},
			},
			{ mode: "background" },
		);

		assert.equal(launch.sessionMode, "fork");
		assert.equal(launch.noSession, false);
		assert.equal(launch.directTask, true);
		assert.equal(launch.seedMode, "fork");
		assert.equal(launch.boundarySystemPrompt, true);
		assert.equal(launch.launchMetadata.mode, "background");
		assert.equal(launch.launchMetadata.sessionMode, "fork");
		assert.equal(launch.launchMetadata.modelRef, "provider/model:high");
		assert.equal(launch.launchMetadata.trustProject, true);
		assert.equal(launch.envVars.PI_SUBAGENT_SESSION, launch.prepared.subagentSessionFile);
		assert.equal(launch.envVars.PI_SUBAGENT_AUTO_EXIT, "1");
		assert.deepEqual(launch.envVars.PI_DENY_TOOLS.split(",").toSorted(), [
			"bash",
			"subagent",
			"subagent_kill",
			"subagent_resume",
		]);

		const entries = readSessionEntryObjects(launch.prepared.subagentSessionFile);
		assert.equal(entries[0].type, "session");
		assert.equal(
			entries.some((entry) => entry.customType === "subagent_boundary"),
			true,
		);
		assert.equal(
			entries.some((entry) => entry.type === "model_change"),
			true,
		);
		assert.equal(
			entries.some((entry) => entry.type === "thinking_level_change"),
			true,
		);
		assert.equal(
			entries.some((entry) => entry.customType === "pi-subagents_launch_metadata"),
			true,
		);
		assert.equal(launch.launchEntryCount, entries.length);
	});

	void it("persists the operator Zellij placement policy and immediate parent group", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "agents", "scout.md"), "---\nname: scout\nmode: interactive\n---\nScout.");
		const parentSession = join(cwd, "parent-zellij.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		process.env.ZELLIJ_PANE_ID = "7";
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "down-stack";

		const launch = await coordinateSubagentLaunch(
			{
				name: "zellij-scout",
				title: "Zellij scout",
				task: "Scout",
				agent: "scout",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.zellijPlacementPolicy, "down-stack");
		assert.equal(launch.launchMetadata.zellijPlacementGroupKey, parentSession);
	});

	void it("uses an agent env Zellij placement policy for interactive launches", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "scout.md"),
			[
				"---",
				"name: scout",
				"mode: interactive",
				"env: PI_SUBAGENT_ZELLIJ_PLACEMENT=right-stack",
				"---",
				"Scout.",
			].join("\n"),
		);
		const parentSession = join(cwd, "parent-agent-zellij.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		process.env.ZELLIJ_PANE_ID = "7";
		delete process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT;

		const launch = await coordinateSubagentLaunch(
			{
				name: "agent-zellij-scout",
				title: "Agent Zellij scout",
				task: "Scout",
				agent: "scout",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.zellijPlacementPolicy, "right-stack");
	});

	void it("lets an agent env Zellij placement policy override the parent default", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"mode: interactive",
				"env: PI_SUBAGENT_ZELLIJ_PLACEMENT=down-stack",
				"---",
				"Review.",
			].join("\n"),
		);
		const parentSession = join(cwd, "parent-agent-zellij-override.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		process.env.ZELLIJ_PANE_ID = "7";
		process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT = "floating";

		const launch = await coordinateSubagentLaunch(
			{
				name: "agent-zellij-reviewer",
				title: "Agent Zellij reviewer",
				task: "Review",
				agent: "reviewer",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.zellijPlacementPolicy, "down-stack");
	});

	void it("persists distinct policies with the same immediate parent group key", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "scout.md"),
			"---\nname: scout\nmode: interactive\nenv: PI_SUBAGENT_ZELLIJ_PLACEMENT=right-stack\n---\nScout.",
		);
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			"---\nname: reviewer\nmode: interactive\nenv: PI_SUBAGENT_ZELLIJ_PLACEMENT=down-stack\n---\nReview.",
		);
		const parentSession = join(cwd, "parent-mixed-zellij.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		process.env.ZELLIJ_PANE_ID = "7";

		const context = {
			cwd,
			sessionManager: {
				getSessionFile: () => parentSession,
				getSessionId: () => "parent-session-id",
				getLeafId: () => null,
			},
		};

		const scout = await coordinateSubagentLaunch(
			{
				name: "mixed-zellij-scout",
				title: "Mixed Zellij scout",
				task: "Scout",
				agent: "scout",
			},
			context,
			{ mode: "interactive" },
		);

		const reviewer = await coordinateSubagentLaunch(
			{
				name: "mixed-zellij-reviewer",
				title: "Mixed Zellij reviewer",
				task: "Review",
				agent: "reviewer",
			},
			context,
			{ mode: "interactive" },
		);

		assert.equal(scout.launchMetadata.zellijPlacementGroupKey, parentSession);
		assert.equal(reviewer.launchMetadata.zellijPlacementGroupKey, parentSession);
		assert.equal(scout.launchMetadata.zellijPlacementPolicy, "right-stack");
		assert.equal(reviewer.launchMetadata.zellijPlacementPolicy, "down-stack");
	});

	void it("lets an agent env Herdr placement policy override the parent default", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			["---", "name: reviewer", "mode: interactive", "env: PI_SUBAGENT_HERDR_PLACEMENT=tab", "---", "Review."].join(
				"\n",
			),
		);
		const binDir = join(cwd, "bin");
		mkdirSync(binDir, { recursive: true });
		writeExecutable(
			binDir,
			"herdr",
			`#!/bin/sh
if [ "$*" = "status server --json" ]; then
  printf '%s\\n' '{"status":"running","running":true,"compatible":true,"protocol":17,"version":"0.7.5"}'
  exit 0
fi
if [ "$*" = "pane current --current" ]; then
  printf '%s\\n' '{"result":{"pane":{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","focused":true}}}'
  exit 0
fi
exit 1
`,
		);
		const parentSession = join(cwd, "parent-agent-herdr.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		const originalPath = process.env.PATH;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "auto";
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "w1:p1";

		try {
			const launch = await coordinateSubagentLaunch(
				{
					name: "agent-herdr-reviewer",
					title: "Agent Herdr reviewer",
					task: "Review",
					agent: "reviewer",
				},
				{
					cwd,
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => null,
					},
				},
				{ mode: "interactive" },
			);

			assert.equal(launch.launchMetadata.herdrPlacementPolicy, "tab");
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			delete process.env.PI_SUBAGENT_MUX;
			delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
			delete process.env.HERDR_ENV;
			delete process.env.HERDR_PANE_ID;
		}
	});

	void it("resolves an agent's Herdr placement policy for a herdr-core parent too", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			["---", "name: reviewer", "mode: interactive", "env: PI_SUBAGENT_HERDR_PLACEMENT=tab", "---", "Review."].join(
				"\n",
			),
		);
		const parentSession = join(cwd, "parent-agent-herdr-core.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		const coreBin = join(cwd, "bin-core");
		mkdirSync(coreBin);
		useOnlyFakeHerdrCore(coreBin);
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "auto";

		const launch = await coordinateSubagentLaunch(
			{ name: "agent-core-reviewer", title: "Agent core reviewer", task: "Review", agent: "reviewer" },
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.herdrPlacementPolicy, "tab");
	});

	void it("does not parse Herdr placement when tmux is forced inside Herdr", async () => {
		const cwd = createTestDir();
		const binDir = join(cwd, "bin");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeExecutable(binDir, "tmux", "#!/bin/sh\nexit 0\n");
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			["---", "name: reviewer", "mode: interactive", "env: PI_SUBAGENT_HERDR_PLACEMENT=bogus", "---", "Review."].join(
				"\n",
			),
		);
		const parentSession = join(cwd, "parent-forced-tmux.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		const originalPath = process.env.PATH;
		process.env.PATH = `${binDir}:${originalPath ?? ""}`;
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux-socket";
		process.env.HERDR_PANE_ID = "w1:p1";

		try {
			const launch = await coordinateSubagentLaunch(
				{
					name: "forced-tmux-reviewer",
					title: "Forced tmux reviewer",
					task: "Review",
					agent: "reviewer",
				},
				{
					cwd,
					sessionManager: {
						getSessionFile: () => parentSession,
						getSessionId: () => "parent-session-id",
						getLeafId: () => null,
					},
				},
				{ mode: "interactive" },
			);

			assert.equal(launch.launchMetadata.herdrPlacementPolicy, undefined);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			delete process.env.PI_SUBAGENT_MUX;
			delete process.env.TMUX;
			delete process.env.HERDR_PANE_ID;
		}
	});

	void it("persists identity system prompt without changing the child session path", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"system-prompt: append",
				"env: PI_SUBAGENT_APPEND_SYSTEM_PROMPT=stale-parent-prompt",
				"---",
				"You are the reviewer identity.",
			].join("\n"),
		);
		const parentSession = join(cwd, "parent-system-prompt.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

		const launch = await coordinateSubagentLaunch(
			{
				name: "diff-reviewer",
				title: "Diff reviewer",
				task: "Review the diff",
				agent: "reviewer",
				systemPrompt: "Focus on material findings.",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "background" },
		);

		assert.equal(launch.systemPrompt?.flag, "--append-system-prompt");
		assert.match(launch.systemPrompt?.text ?? "", /You are the reviewer identity/);
		assert.match(launch.systemPrompt?.text ?? "", /Focus on material findings/);
		assert.equal(launch.launchMetadata.systemPrompt, launch.systemPrompt?.text);
		assert.equal(launch.launchMetadata.inheritAppendSystem, false);
		assert.equal(launch.envVars.PI_SUBAGENT_APPEND_SYSTEM_PROMPT, "");
		assert.equal(launch.envVars.PI_SUBAGENT_SESSION, launch.prepared.subagentSessionFile);

		const metadataEntries = readSessionEntryObjects(launch.prepared.subagentSessionFile).filter(
			(entry) => entry.customType === "pi-subagents_launch_metadata",
		);

		assert.equal(metadataEntries.length, 1);
	});

	void it("routes append-mode identity through the child extension when APPEND_SYSTEM inheritance is enabled", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"system-prompt: append",
				"inherit-append-system: true",
				"---",
				"You are the reviewer identity.",
			].join("\n"),
		);
		const parentSession = join(cwd, "parent-inherited-append.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);

		const launch = await coordinateSubagentLaunch(
			{
				name: "diff-reviewer",
				title: "Diff reviewer",
				task: "Review the diff",
				agent: "reviewer",
			},
			{
				cwd,
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "background" },
		);

		assert.equal(launch.systemPrompt, undefined);
		assert.equal(launch.launchMetadata.inheritAppendSystem, true);
		assert.equal(launch.envVars.PI_SUBAGENT_APPEND_SYSTEM_PROMPT, "You are the reviewer identity.");
		assert.equal(launch.launchMetadata.systemPrompt, "You are the reviewer identity.");
	});
});
