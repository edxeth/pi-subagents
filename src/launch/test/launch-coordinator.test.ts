import { buildAppendSystemInheritancePlan } from "../append-system.ts";
import { coordinateSubagentLaunch } from "../launch-coordinator.ts";
import { trustProjectForTest } from "../../../test/support/project-trust.ts";
import { buildBackgroundLaunchPlan } from "../process/background.ts";
import {
	ASSISTANT_MSG,
	assert,
	createTestDir,
	describe,
	existsSync,
	readSessionEntryObjects,
	it,
	join,
	MODEL_CHANGE,
	mkdirSync,
	SESSION_HEADER,
	USER_MSG,
	useOnlyFakeHerdrCore,
	writeFileSync,
} from "../../../test/support/index.ts";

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
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
				},
			},
		);

		assert.equal(plan.launch.prepared.autoExit, true);
		assert.equal(plan.launch.envVars.PI_SUBAGENT_AUTO_EXIT, "1");
		assert.equal(plan.launch.launchMetadata.autoExit, true);
		assert.match(plan.fullTask, /Complete your task autonomously\./);
		assert.doesNotMatch(plan.fullTask, /MUST call the subagent_done tool/);
	});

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
					isProjectTrusted: trustProjectForTest(cwd),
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
				isProjectTrusted: trustProjectForTest(cwd),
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
		assert.equal(launch.launchMetadata.boundarySystemPrompt, true);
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

	void it("lets an agent env placement policy override the parent default", async () => {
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
				isProjectTrusted: trustProjectForTest(cwd),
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

	void it("persists the parent's placement policy for an interactive launch", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "agents", "scout.md"), "---\nname: scout\nmode: interactive\n---\nScout.");
		const parentSession = join(cwd, "parent-placement.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		const coreBin = join(cwd, "bin-core");
		mkdirSync(coreBin);
		useOnlyFakeHerdrCore(coreBin);
		process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";

		const launch = await coordinateSubagentLaunch(
			{ name: "placed-scout", title: "Placed scout", task: "Scout", agent: "scout" },
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.herdrPlacementPolicy, "same-tab");
	});

	void it("does not parse the placement policy outside a herdr-core terminal", async () => {
		const cwd = createTestDir();
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			["---", "name: reviewer", "mode: interactive", "env: PI_SUBAGENT_HERDR_PLACEMENT=bogus", "---", "Review."].join(
				"\n",
			),
		);
		const parentSession = join(cwd, "parent-outside-herdr-core.jsonl");
		writeFileSync(parentSession, `${JSON.stringify(SESSION_HEADER)}\n`);
		delete process.env.HC_TERMINAL_ID;

		const launch = await coordinateSubagentLaunch(
			{ name: "outside-reviewer", title: "Outside reviewer", task: "Review", agent: "reviewer" },
			{
				cwd,
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "interactive" },
		);

		assert.equal(launch.launchMetadata.herdrPlacementPolicy, undefined);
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
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "background" },
		);

		const { systemPrompt } = launch.launchMetadata;
		assert.match(systemPrompt ?? "", /You are the reviewer identity/);
		assert.match(systemPrompt ?? "", /Focus on material findings/);
		assert.deepEqual(buildAppendSystemInheritancePlan(cwd, launch.launchMetadata).promptArgs, [
			"--system-prompt",
			"",
			"--append-system-prompt",
			systemPrompt,
		]);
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
				isProjectTrusted: trustProjectForTest(cwd),
				sessionManager: {
					getSessionFile: () => parentSession,
					getSessionId: () => "parent-session-id",
					getLeafId: () => null,
				},
			},
			{ mode: "background" },
		);

		assert.deepEqual(buildAppendSystemInheritancePlan(cwd, launch.launchMetadata).promptArgs, [
			"--system-prompt",
			"",
			"--append-system-prompt",
			"",
		]);
		assert.equal(launch.launchMetadata.inheritAppendSystem, true);
		assert.equal(launch.envVars.PI_SUBAGENT_APPEND_SYSTEM_PROMPT, "You are the reviewer identity.");
		assert.equal(launch.launchMetadata.systemPrompt, "You are the reviewer identity.");
	});

	for (const [label, frontmatter] of [
		["no-session: true", "no-session: true\nsession-mode: fork"],
		["session-mode: fork", "session-mode: fork"],
	] as const) {
		void it(`refuses a continued ${label} child whose keep entry cannot be written before it seeds the parent's transcript`, async () => {
			const cwd = createTestDir();
			mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
			writeFileSync(
				join(cwd, ".pi", "agents", "worker.md"),
				`---\nname: worker\nmode: background\nworktree: false\n${frontmatter}\nparent-close-policy: continue\n---\nWorker body.`,
			);
			const parentSession = join(cwd, "parent.jsonl");
			writeFileSync(
				parentSession,
				`${[SESSION_HEADER, USER_MSG, ASSISTANT_MSG].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			);
			const notAFolder = join(cwd, "not-a-folder");
			writeFileSync(notAFolder, "");
			const sessionFile = join(cwd, "child.jsonl");
			process.env.PI_SUBAGENT_FOLDER_WORKTREE = cwd;
			process.env.PI_SUBAGENT_FOLDER_WORKTREE_RECORDS = notAFolder;

			try {
				await assert.rejects(
					coordinateSubagentLaunch(
						{ name: "kept-worker", title: "Kept worker", task: "Do the work", agent: "worker", sessionFile },
						{
							cwd,
							isProjectTrusted: trustProjectForTest(cwd),
							sessionManager: {
								getSessionFile: () => parentSession,
								getSessionId: () => "parent-session-id",
								getLeafId: () => "asst-001",
							},
						},
						{ mode: "background" },
					),
					/was refused: .*recording that in .* failed/s,
				);
			} finally {
				delete process.env.PI_SUBAGENT_FOLDER_WORKTREE;
				delete process.env.PI_SUBAGENT_FOLDER_WORKTREE_RECORDS;
			}

			assert.equal(existsSync(sessionFile), false, "the refused child's transcript was never seeded");
		});
	}
});
