import {
	afterEach,
	assert,
	buildPersistedSubagentLaunchMetadataForTest,
	buildPreparedLaunch,
	buildResumePiArgsForTest,
	buildShellChangeDirectoryPrefixForTest,
	buildSkillLaunchPlanForTest,
	createSessionFile,
	createTestDir,
	describe,
	enforceAgentFrontmatterForTest,
	existsSync,
	getAgentConfigDirForTest,
	getApprovalLaunchArgsForTest,
	getBaseSubagentEnvVarsForTest,
	readSessionEntryObjects,
	getFlagsLaunchArgs,
	getNoSessionSeedModeForTest,
	getPersistedApprovalLaunchArgsForTest,
	getPersistedSessionParityArgsForTest,
	getPiInvocationForTest,
	getPreparedSessionLaunchArgsForTest,
	getResumeCwdForTest,
	getSubagentChildProcessEnvForTest,
	getSubagentToolLaunchArgsForTest,
	isInitialPromptInvocationForTest,
	isOneShotPromptInvocationForTest,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	readSubagentLaunchMetadataForTest,
	resetSubagentStateForTest,
	resolveResumeLaunchMetadataForTest,
	resolveSubagentBlockingForTest,
	resolveSubagentNoContextFilesForTest,
	resolveSubagentNoSessionForTest,
	resolveSubagentReportContextUsageForTest,
	shouldForceSynchronousLaunchForTest,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
	writeSubagentModelStateEntriesForTest,
} from "../support/index.ts";
import { isHeadlessLaunchSession } from "../../src/tools/startup-invocation.ts";

void describe("agent launch configuration", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("uses PI_CODING_AGENT_DIR for the global agent config root", () => {
		process.env.PI_CODING_AGENT_DIR = "/tmp/custom-agent-root";
		assert.equal(getAgentConfigDirForTest(), "/tmp/custom-agent-root");
	});

	void it("parses trust-project frontmatter", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "trusted.md"),
			"---\nname: trusted\ntrust-project: true\n---\nReview things.",
		);
		writeFileSync(
			join(dir, ".pi", "agents", "untrusted.md"),
			"---\nname: untrusted\ntrust-project: false\n---\nReview things.",
		);

		assert.equal(loadAgentDefaultsForTest("trusted", undefined, dir)?.trustProject, true);
		assert.equal(loadAgentDefaultsForTest("untrusted", undefined, dir)?.trustProject, false);
	});

	void it("parses context-warn-threshold frontmatter", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "context-aware.md"),
			"---\nname: context-aware\ncontext-warn-threshold: 80%\n---\nWrap up before compaction.",
		);

		assert.equal(loadAgentDefaultsForTest("context-aware", undefined, dir)?.contextWarnThreshold, "80%");
	});

	void it("reports final child context usage by default and allows an agent definition to opt out", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "quiet-context.md"),
			"---\nname: quiet-context\nreport-context-usage: false\n---\nReport without context metadata.",
		);

		const defs = loadAgentDefaultsForTest("quiet-context", undefined, dir);
		assert.equal(defs?.reportContextUsage, false);
		assert.equal(resolveSubagentReportContextUsageForTest(defs), false);
		assert.equal(resolveSubagentReportContextUsageForTest(null), true);
	});

	void it("parses allow-model-override frontmatter", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "reviewer.md"),
			"---\nname: reviewer\nmodel: provider/default\nallow-model-override: true\n---\nReview things.",
		);

		const defs = loadAgentDefaultsForTest("reviewer", undefined, dir);
		assert.equal(defs?.allowModelOverride, true);
	});

	void it("allows launch model override unless agent opts out", () => {
		const params = {
			name: "code-review",
			task: "review",
			title: "Code review",
			agent: "reviewer",
			model: "provider/requested:high",
		};

		assert.equal(
			enforceAgentFrontmatterForTest(params, { model: "provider/default" }).model,
			"provider/requested:high",
		);
		assert.equal(
			enforceAgentFrontmatterForTest(params, {
				model: "provider/default",
				allowModelOverride: false,
			}).model,
			undefined,
		);
	});

	void it("persists effective launch model override metadata", () => {
		const metadata = buildPersistedSubagentLaunchMetadataForTest(
			buildPreparedLaunch({
				agentDefs: {
					trustProject: true,
					allowedModels: "provider/other",
					contextWarnThreshold: "80%",
				},
				effectiveModel: "provider/requested",
				effectiveThinking: "high",
				effectiveModelRef: "provider/requested:high",
				runtimePaths: {
					effectiveAgentConfigDir: "/tmp",
					targetCwdForSession: "/tmp",
				},
				identity: "reviewer",
			}),
			{
				name: "code-review",
				task: "review",
				title: "Code review",
				agent: "reviewer",
				model: "provider/requested:high",
			},
			"background",
			"lineage-only",
			true,
		);

		assert.equal(metadata.allowModelOverride, true);
		assert.equal(metadata.modelSource, "launch-override");
		assert.equal(metadata.trustProject, true);
		assert.equal(metadata.requestedModelOverride, "provider/requested:high");
		assert.equal(metadata.modelRef, "provider/requested:high");
		assert.equal(metadata.allowedModels, "provider/other");
		assert.equal(metadata.contextWarnThreshold, "80%");
	});

	void it("writes native model and thinking state entries for effective subagent model", async () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "s",
				timestamp: new Date().toISOString(),
				cwd: dir,
			}) + "\n",
		);

		writeSubagentModelStateEntriesForTest(sessionFile, {
			model: "zai-messages/glm-5-turbo",
			thinking: "off",
		});

		const entries = readSessionEntryObjects(sessionFile);
		assert.equal(entries.at(-2)?.type, "model_change");
		assert.equal(entries.at(-2)?.provider, "zai-messages");
		assert.equal(entries.at(-2)?.modelId, "glm-5-turbo");
		assert.equal(entries.at(-1)?.type, "thinking_level_change");
		assert.equal(entries.at(-1)?.thinkingLevel, "off");
		assert.equal(entries.at(-1)?.parentId, entries.at(-2)?.id);
	});

	void it("forces synchronous child launches for headless and startup-prompt parents, not for a print-mode parent with the durable turn", () => {
		const printArgv = ["node", "pi", "-p", "task"];
		const startupPromptArgv = ["node", "pi", "--model", "deepseek", "task"];
		assert.equal(isOneShotPromptInvocationForTest(printArgv), true);
		assert.equal(isOneShotPromptInvocationForTest(["node", "pi", "--print", "task"]), true);
		assert.equal(isOneShotPromptInvocationForTest(["node", "pi", "--mode", "json", "task"]), true);
		assert.equal(isOneShotPromptInvocationForTest(startupPromptArgv), false);
		assert.equal(isInitialPromptInvocationForTest(startupPromptArgv), true);
		assert.equal(isInitialPromptInvocationForTest(["node", "pi"]), false);
		const tui = { hasUI: true, mode: "tui" };
		const print = { hasUI: false, mode: "print" };
		// A print-mode parent keeps its turn open for its children (ticket 15), unless the durable turn is off.
		assert.equal(isHeadlessLaunchSession(print, printArgv), false);
		assert.equal(isHeadlessLaunchSession(tui, startupPromptArgv), false);
		assert.equal(isHeadlessLaunchSession({ hasUI: false, mode: "tui" }, startupPromptArgv), true);
		assert.equal(shouldForceSynchronousLaunchForTest(print, printArgv), false);
		assert.equal(shouldForceSynchronousLaunchForTest(tui, startupPromptArgv), true);
		assert.equal(shouldForceSynchronousLaunchForTest({ hasUI: false, mode: "tui" }, ["node", "pi", "task"]), true);
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		assert.equal(isHeadlessLaunchSession(print, printArgv), true);
		assert.equal(shouldForceSynchronousLaunchForTest(print, printArgv), true);
	});

	void it("does not mistake Pi CLI option values for startup prompts", () => {
		for (const [flag, value] of [
			["--tui-mode", "fullscreen"],
			["--session-id", "018f-test"],
			["--models", "anthropic/*,openai/*"],
			["--exclude-tools", "edit,write"],
			["-xt", "edit,write"],
			["--name", "Review session"],
			["-n", "Review session"],
			["--extension", "./extension.ts"],
			["-t", "read,bash"],
		]) {
			assert.equal(isInitialPromptInvocationForTest(["node", "pi", flag, value]), false, flag);
		}
	});

	void it("parses getFlagsLaunchArgs from a flags string", () => {
		assert.deepEqual(getFlagsLaunchArgs("--plan"), ["--plan"]);
		assert.deepEqual(getFlagsLaunchArgs("--plan --foo bar"), ["--plan", "--foo", "bar"]);
	});

	void it("returns empty array for undefined, empty, or whitespace-only flags", () => {
		assert.deepEqual(getFlagsLaunchArgs(undefined), []);
		assert.deepEqual(getFlagsLaunchArgs(""), []);
		assert.deepEqual(getFlagsLaunchArgs("   "), []);
	});

	void it("handles quoted flag values via parseCommandWords", () => {
		assert.deepEqual(getFlagsLaunchArgs("--plan 'arg with spaces'"), ["--plan", "arg with spaces"]);
	});

	void it("defaults child approval to no-approve unless interactive frontmatter trusts the project", () => {
		assert.deepEqual(getApprovalLaunchArgsForTest(undefined, "interactive"), ["--no-approve"]);
		assert.deepEqual(getApprovalLaunchArgsForTest({ trustProject: true }, "interactive"), ["--approve"]);
		assert.deepEqual(getApprovalLaunchArgsForTest({ trustProject: true }, "background"), ["--no-approve"]);
	});

	void it("restores persisted approval policy for resume with background safety", () => {
		assert.deepEqual(getPersistedApprovalLaunchArgsForTest({ trustProject: true }, "interactive"), ["--approve"]);
		assert.deepEqual(getPersistedApprovalLaunchArgsForTest({ trustProject: true }, "background"), ["--no-approve"]);
		assert.deepEqual(getPersistedApprovalLaunchArgsForTest(undefined, "interactive"), ["--no-approve"]);
	});

	void it("keeps approval args before persisted flags so flags remain the escape hatch", async () => {
		assert.deepEqual(
			await getPersistedSessionParityArgsForTest({
				version: 1,
				timestamp: "2026-05-08T00:00:00.000Z",
				name: "trusted-child",
				mode: "interactive",
				sessionMode: "lineage-only",
				parentClosePolicy: "terminate",
				async: true,
				trustProject: false,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: "/tmp",
				cwd: "/tmp",
				boundarySystemPrompt: true,
				flags: "--approve",
			}),
			["--no-approve", "--approve"],
		);
	});

	void it("builds no skill launch args when skills are all", async () => {
		const dir = createTestDir();
		assert.deepEqual((await buildSkillLaunchPlanForTest("all", undefined, dir)).launchArgs, []);
		assert.deepEqual((await buildSkillLaunchPlanForTest(undefined, undefined, dir)).launchArgs, []);
	});

	void it("keeps a resumed child's spawning tools in its narrowed tools allowlist", async () => {
		const metadata = {
			version: 1 as const,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "spawning-child",
			mode: "background" as const,
			sessionMode: "lineage-only" as const,
			parentClosePolicy: "terminate" as const,
			async: true,
			trustProject: false,
			tools: "exec_command",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: true,
		};

		assert.deepEqual(await getPersistedSessionParityArgsForTest(metadata, "background", true), [
			"--tools",
			"exec_command,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,background_command",
			"--no-approve",
		]);
		assert.deepEqual(await getPersistedSessionParityArgsForTest(metadata, "background", false), [
			"--tools",
			"exec_command,subagent_done,subagent_message,subagent_wait_answer",
			"--no-approve",
		]);
	});

	void it("builds --no-skills when skills are none", async () => {
		const dir = createTestDir();
		assert.deepEqual((await buildSkillLaunchPlanForTest("none", undefined, dir)).launchArgs, ["--no-skills"]);
	});

	void it("resolves multiple skill names to explicit skill paths", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const projectSkillDir = join(dir, ".pi", "skills", "pua");
		const globalSkillDir = join(configDir, "skills", "torpathy");
		mkdirSync(projectSkillDir, { recursive: true });
		mkdirSync(globalSkillDir, { recursive: true });
		writeFileSync(
			join(projectSkillDir, "SKILL.md"),
			"---\nname: pua\ndescription: Debug stubborn failures.\n---\n\n# PUA",
		);
		writeFileSync(
			join(globalSkillDir, "SKILL.md"),
			"---\nname: torpathy\ndescription: Decide where fixes belong.\n---\n\n# Torpathy",
		);

		const plan = await buildSkillLaunchPlanForTest("pua, torpathy", "pua, torpathy", dir, configDir);

		assert.deepEqual(plan.injectNames, ["pua", "torpathy"]);
		assert.deepEqual(plan.launchArgs, [
			"--no-skills",
			"--skill",
			join(projectSkillDir, "SKILL.md"),
			"--skill",
			join(globalSkillDir, "SKILL.md"),
		]);
	});

	void it("resolves extension-package skills without executing extension code", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const packageDir = join(dir, "skill-package");
		const extensionDir = join(packageDir, "extensions");
		const skillDir = join(packageDir, "skills", "pkg-skill");
		const executionMarker = join(dir, "extension-executed");
		mkdirSync(extensionDir, { recursive: true });
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(packageDir, "package.json"),
			JSON.stringify({
				name: "skill-package",
				pi: { extensions: ["./extensions"], skills: ["./skills"] },
			}),
		);
		writeFileSync(
			join(extensionDir, "index.ts"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(executionMarker)}, "executed");\nexport default function extension() {}\n`,
		);
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: pkg-skill\ndescription: Packaged skill.\n---\n\n# Packaged Skill",
		);

		const plan = await buildSkillLaunchPlanForTest("pkg-skill", "pkg-skill", dir, configDir, [packageDir]);

		assert.deepEqual(plan.injectNames, ["pkg-skill"]);
		assert.deepEqual(plan.launchArgs, ["--no-skills", "--skill", join(skillDir, "SKILL.md")]);
		assert.equal(existsSync(executionMarker), false);
	});

	void it("derives better-skills formatting from the child extension policy", async () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const extensionsDir = join(configDir, "extensions");
		const skillDir = join(configDir, "skills", "review");
		const betterSkillsPath = join(extensionsDir, "pi-better-skills.ts");
		const unrelatedPath = join(extensionsDir, "unrelated.ts");
		mkdirSync(extensionsDir, { recursive: true });
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(betterSkillsPath, "export default function extension() {}\n");
		writeFileSync(unrelatedPath, "export default function extension() {}\n");
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: review\ndescription: Review changes.\n---\n\n# Review");

		assert.equal((await buildSkillLaunchPlanForTest("review", "review", dir, configDir)).betterSkillsActive, true);
		assert.equal((await buildSkillLaunchPlanForTest("review", "review", dir, configDir, [])).betterSkillsActive, false);
		assert.equal(
			(await buildSkillLaunchPlanForTest("review", "review", dir, configDir, [unrelatedPath])).betterSkillsActive,
			false,
		);
		assert.equal(
			(await buildSkillLaunchPlanForTest("review", "review", dir, configDir, [betterSkillsPath])).betterSkillsActive,
			true,
		);
	});

	void it("resolves project .agents skills by name", async () => {
		const dir = createTestDir();
		const skillDir = join(dir, ".agents", "skills", "review");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: review\ndescription: Review changes.\n---\n\n# Review");

		const plan = await buildSkillLaunchPlanForTest("review", undefined, dir);

		assert.deepEqual(plan.launchArgs, ["--no-skills", "--skill", join(skillDir, "SKILL.md")]);
	});

	void it("rejects injecting a skill outside the availability list", async () => {
		const dir = createTestDir();
		const skillDir = join(dir, ".pi", "skills", "pua");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: pua\ndescription: Debug stubborn failures.\n---\n\n# PUA");

		await assert.rejects(
			() => buildSkillLaunchPlanForTest("pua", "torpathy", dir),
			/Cannot inject unavailable skill: torpathy/,
		);
	});

	void it("passes flags through getPiInvocation for background children", () => {
		const args = ["-p", "--session", "/tmp/test.jsonl", "--flags-injected"];
		const invocation = getPiInvocationForTest(args);
		assert.ok(invocation.args.includes("--flags-injected"), "flags should appear in pi invocation args");
	});

	void it("preserves the default launcher when no subagent command override is set", () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;
		delete process.env.PI_PACKAGE_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		const invocation = getPiInvocationForTest(["--session", "/tmp/session.jsonl"]);
		assert.equal(invocation.command, process.execPath);
		assert.deepEqual(invocation.args.slice(-2), ["--session", "/tmp/session.jsonl"]);
	});

	void it("uses PI_SUBAGENT_PI_COMMAND as an opt-in wrapper for child pi launches", () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "wrapper pi";
		assert.deepEqual(getPiInvocationForTest(["--session", "/tmp/session.jsonl"]), {
			command: "wrapper",
			args: ["pi", "--session", "/tmp/session.jsonl"],
		});
	});

	void it("parses quoted PI_SUBAGENT_PI_COMMAND values", () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "'/opt/wrapper bin/pi-wrapper' pi";
		assert.deepEqual(getPiInvocationForTest(["--session", "/tmp/session.jsonl"]), {
			command: "/opt/wrapper bin/pi-wrapper",
			args: ["pi", "--session", "/tmp/session.jsonl"],
		});
	});

	void it("preserves child process environment while applying launch vars", () => {
		process.env.PI_PACKAGE_DIR = "/tmp/pi-package";
		process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent";
		const env = getSubagentChildProcessEnvForTest({ command: "pi", args: [] }, { PI_SUBAGENT_NAME: "x" });
		assert.equal(env.PI_PACKAGE_DIR, "/tmp/pi-package");
		assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/pi-agent");
		assert.equal(env.PI_SUBAGENT_NAME, "x");
	});

	void it("lets explicit child config override inherited config", () => {
		process.env.PI_PACKAGE_DIR = "/tmp/pi-package";
		process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent";

		const env = getSubagentChildProcessEnvForTest(
			{ command: "pi", args: [] },
			{ PI_CODING_AGENT_DIR: "/tmp/project/.pi/agent", PI_SUBAGENT_NAME: "x" },
		);

		assert.equal(env.PI_PACKAGE_DIR, "/tmp/pi-package");
		assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/project/.pi/agent");
		assert.equal(env.PI_SUBAGENT_NAME, "x");
	});

	void it("clears inherited package-dir override for child launches", () => {
		process.env.PI_PACKAGE_DIR = "/tmp/pi-package";
		const env = getBaseSubagentEnvVarsForTest(null);

		assert.equal(env.PI_PACKAGE_DIR, "");
	});

	void it("clears a parent child's generated append prompt before launching a nested child", () => {
		process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "parent identity";

		const env = getSubagentChildProcessEnvForTest(
			{ command: "pi", args: [] },
			{ PI_SUBAGENT_APPEND_SYSTEM_PROMPT: "" },
		);

		assert.equal(env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT, "");
	});

	void it("loads global agent defaults from PI_CODING_AGENT_DIR and records cwd base", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nsystem-prompt: append\ncwd: ./roles/tester\nmode: background\nasync: false\n---\n\nYou are the tester.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.systemPromptMode, "append");
		assert.equal(defs?.cwd, "./roles/tester");
		assert.equal(defs?.cwdBase, configDir);
		assert.equal(defs?.mode, "background");
		assert.equal(defs?.async, false);
		assert.equal(resolveSubagentBlockingForTest({}, defs), true);
	});

	void it("defaults APPEND_SYSTEM inheritance off and parses an explicit opt-in", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\n---\n\nYou are the tester.`);
		assert.equal(loadAgentDefaultsForTest("tester")?.inheritAppendSystem, false);

		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\ninherit-append-system: true\n---\n\nYou are the tester.`,
		);
		assert.equal(loadAgentDefaultsForTest("tester")?.inheritAppendSystem, true);
	});

	void it("defaults context-file injection to on and can disable it in agent frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(
			join(agentsDir, "tester.md"),
			`---\nname: tester\nno-context-files: true\n---\n\nYou are the tester.`,
		);

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.noContextFiles, true);
		assert.equal(resolveSubagentNoContextFilesForTest(defs), true);
		assert.equal(resolveSubagentNoContextFilesForTest(null), false);

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\n---\n\nYou are the tester.`);

		const defaults = loadAgentDefaultsForTest("tester");
		assert.equal(defaults?.noContextFiles, undefined);
		assert.equal(resolveSubagentNoContextFilesForTest(defaults), false);
	});

	void it("defaults session storage on and can disable it in agent frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "agent-root");
		const agentsDir = join(configDir, "agents");
		mkdirSync(agentsDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = configDir;

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\nno-session: true\n---\n\nYou are the tester.`);

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.noSession, true);
		assert.equal(resolveSubagentNoSessionForTest(defs), true);
		assert.equal(resolveSubagentNoSessionForTest(null), false);
		assert.deepEqual(getPreparedSessionLaunchArgsForTest(defs), ["--session", "child.jsonl", "--no-session"]);

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\n---\n\nYou are the tester.`);

		const defaults = loadAgentDefaultsForTest("tester");
		assert.equal(defaults?.noSession, undefined);
		assert.equal(resolveSubagentNoSessionForTest(defaults), false);
		assert.deepEqual(getPreparedSessionLaunchArgsForTest(defaults), ["--session", "child.jsonl"]);
	});

	void it("keeps an ephemeral timeout-warned child persisted only for its internal wrap-up", () => {
		assert.deepEqual(
			getPreparedSessionLaunchArgsForTest({
				noSession: true,
				timeout: 60,
				timeoutWarnThreshold: "80%",
			}),
			["--session", "child.jsonl"],
		);
	});

	void it("adds native session names for prepared child launches", () => {
		assert.deepEqual(
			getPreparedSessionLaunchArgsForTest({
				subagentSessionFile: "child.jsonl",
				sessionTitle: "[reviewer] Code review",
				agentDefs: {},
			}),
			["--session", "child.jsonl", "--name", "[reviewer] Code review"],
		);
		assert.deepEqual(
			getPreparedSessionLaunchArgsForTest({
				subagentSessionFile: "child.jsonl",
				sessionTitle: "[reviewer] Disposable review",
				agentDefs: { noSession: true },
			}),
			["--session", "child.jsonl", "--no-session", "--name", "[reviewer] Disposable review"],
		);
	});

	void it("adds native exclude-tools for the resolved deny set", async () => {
		const original = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;

		try {
			delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
			assert.deepEqual(getSubagentToolLaunchArgsForTest("all", ["subagent", "bash"]), [
				"--exclude-tools",
				"subagent,bash",
			]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("none", ["read", "bash", "subagent"]), [
				"--no-builtin-tools",
				"--exclude-tools",
				"read,bash,subagent",
			]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("read,grep", ["grep", "subagent"]), [
				"--tools",
				"read,grep,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"grep,subagent",
			]);
			assert.deepEqual(getSubagentToolLaunchArgsForTest("bash", ["bash"]), [
				"--tools",
				"bash,subagent_done,subagent_message,subagent_wait_answer",
				"--exclude-tools",
				"bash",
			]);
		} finally {
			if (original == null) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
			else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = original;
		}
	});

	void it("parses flags frontmatter and makes it available on AgentDefaults", () => {
		const dir = createTestDir();
		const agentsDir = join(dir, ".pi", "agents");
		const configDir = join(dir, "config");
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(join(configDir, "agents"), { recursive: true });
		writeFileSync(
			join(configDir, "agents", "tester.md"),
			`---\nname: tester\nflags: --plan --foo bar\n---\n\nTester body.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.flags, "--plan --foo bar");

		// Clean up
		process.env.PI_CODING_AGENT_DIR = "/tmp";
	});

	void it("returns undefined for agents without flags", () => {
		const dir = createTestDir();
		const configDir = join(dir, "config");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		writeFileSync(join(configDir, "agents", "tester.md"), `---\nname: tester\nauto-exit: true\n---\n\nTester body.`);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("tester");
		assert.equal(defs?.flags, undefined);

		process.env.PI_CODING_AGENT_DIR = "/tmp";
	});

	void it("launches no-session children through an ephemeral session path", () => {
		assert.deepEqual(
			getPreparedSessionLaunchArgsForTest({
				noSession: true,
				sessionMode: "fork",
			}),
			["--session", "child.jsonl", "--no-session"],
		);
		assert.deepEqual(
			getPreparedSessionLaunchArgsForTest({
				noSession: true,
				sessionMode: "lineage-only",
			}),
			["--session", "child.jsonl", "--no-session"],
		);
		assert.equal(getNoSessionSeedModeForTest("standalone"), null);
		assert.equal(getNoSessionSeedModeForTest("fork"), "fork");
		assert.equal(getNoSessionSeedModeForTest("lineage-only"), "fork");
	});

	void it("restores persisted resume cwd without putting task text in CLI argv", () => {
		const weirdTask = "--help @not-a-file ' \" ` ; | && $(echo bad) $HOME\nこんにちは 🚀";
		assert.deepEqual(buildResumePiArgsForTest("child.jsonl", "background"), ["-p", "--session", "child.jsonl"]);
		assert.deepEqual(buildResumePiArgsForTest("child.jsonl", "interactive"), ["--session", "child.jsonl"]);
		assert.equal(buildResumePiArgsForTest("child.jsonl", "background").includes(weirdTask), false);
		assert.equal(buildResumePiArgsForTest("child.jsonl", "interactive").includes(weirdTask), false);

		const metadata = {
			version: 1 as const,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "resumed-child",
			mode: "background" as const,
			sessionMode: "fork" as const,
			parentClosePolicy: "terminate" as const,
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp/agent",
			cwd: "/tmp/child cwd/with spaces",
			boundarySystemPrompt: true,
		};

		assert.equal(getResumeCwdForTest(metadata), "/tmp/child cwd/with spaces");
		assert.equal(buildShellChangeDirectoryPrefixForTest(metadata.cwd), "cd '/tmp/child cwd/with spaces' && ");
	});

	void it("infers resume mode from parent launch metadata", () => {
		const dir = createTestDir();
		const parent = join(dir, "parent.jsonl");
		const child = join(dir, "child.jsonl");
		writeFileSync(
			parent,
			`${[
				JSON.stringify({
					type: "session",
					timestamp: new Date().toISOString(),
					cwd: dir,
				}),
				JSON.stringify({
					type: "custom_message",
					customType: "subagent_started",
					details: {
						id: "child-1",
						name: "Worker",
						agent: "bg-mode",
						mode: "background",
						sessionFile: child,
						parentClosePolicy: "continue",
						autoExit: true,
					},
				}),
			].join("\n")}\n`,
		);
		writeFileSync(
			child,
			`${JSON.stringify({ type: "session", timestamp: new Date().toISOString(), cwd: dir, parentSession: parent })}\n`,
		);

		assert.deepEqual(resolveResumeLaunchMetadataForTest(child), {
			mode: "background",
			modeSource: "metadata",
			agent: "bg-mode",
			name: "Worker",
			autoExit: true,
			parentClosePolicy: "continue",
			blocking: undefined,
			async: undefined,
		});
		// Persisted metadata wins over an explicit resume mode argument; an
		// explicit mode is only consulted when metadata cannot be inferred.
		assert.deepEqual(resolveResumeLaunchMetadataForTest(child, "interactive"), {
			mode: "background",
			modeSource: "metadata",
			agent: "bg-mode",
			name: "Worker",
			autoExit: true,
			parentClosePolicy: "continue",
			blocking: undefined,
			async: undefined,
		});
	});

	void it("keeps persisted interactive metadata when resumed with an explicit background mode", async () => {
		const dir = createTestDir();
		const child = join(dir, "interactive-metadata-child.jsonl");
		await writeSubagentLaunchMetadataEntryForTest(child, {
			version: 1,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "interactive-child",
			mode: "interactive",
			sessionMode: "fork",
			autoExit: true,
			parentClosePolicy: "terminate",
			async: false,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: true,
		});

		assert.deepEqual(resolveResumeLaunchMetadataForTest(child), {
			mode: "interactive",
			modeSource: "metadata",
			agent: undefined,
			name: "interactive-child",
			autoExit: true,
			parentClosePolicy: "terminate",
			blocking: undefined,
			async: false,
		});
		// The regression: an explicit background mode must not flip an interactive
		// child to background when persisted metadata is present.
		assert.deepEqual(resolveResumeLaunchMetadataForTest(child, "background"), {
			mode: "interactive",
			modeSource: "metadata",
			agent: undefined,
			name: "interactive-child",
			autoExit: true,
			parentClosePolicy: "terminate",
			blocking: undefined,
			async: false,
		});
	});

	void it("falls back to interactive resume mode when metadata is unavailable", () => {
		const dir = createTestDir();
		const child = createSessionFile(dir, [{ type: "session", timestamp: new Date().toISOString(), cwd: dir }]);
		assert.deepEqual(resolveResumeLaunchMetadataForTest(child), {
			mode: "interactive",
			modeSource: "fallback",
		});
	});

	void it("prefers direct launch metadata when inferring resume mode", async () => {
		const dir = createTestDir();
		const child = join(dir, "direct-metadata-child.jsonl");
		await writeSubagentLaunchMetadataEntryForTest(child, {
			version: 1,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "direct-child",
			mode: "background",
			sessionMode: "fork",
			autoExit: true,
			parentClosePolicy: "continue",
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: true,
		});

		assert.deepEqual(resolveResumeLaunchMetadataForTest(child), {
			mode: "background",
			modeSource: "metadata",
			agent: undefined,
			name: "direct-child",
			autoExit: true,
			parentClosePolicy: "continue",
			blocking: false,
			async: true,
		});
	});

	void it("persists launch metadata as non-message JSONL custom state even for missing session files", async () => {
		const dir = createTestDir();
		const child = join(dir, "standalone-child.jsonl");
		await writeSubagentLaunchMetadataEntryForTest(child, {
			version: 1,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "standalone-child",
			mode: "background",
			sessionMode: "standalone",
			parentClosePolicy: "continue",
			blocking: false,
			async: true,
			modelRef: "nahcrof/kimi-k2.6-precision",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			systemPromptMode: "replace",
			systemPrompt: "STANDALONE_CHILD_PROMPT_TOKEN",
			boundarySystemPrompt: false,
		});

		const entries = readSessionEntryObjects(child);
		assert.equal(entries[0].type, "session");
		assert.equal(entries[1].type, "custom");
		assert.equal(entries[1].customType, "pi-subagents_launch_metadata");
		assert.equal(JSON.stringify(entries).includes("custom_message"), false);
		assert.equal(readSubagentLaunchMetadataForTest(child)?.systemPrompt, "STANDALONE_CHILD_PROMPT_TOKEN");
	});
});
