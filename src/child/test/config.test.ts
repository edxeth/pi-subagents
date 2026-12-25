import { once } from "node:events";
import {
	afterEach,
	assert,
	buildPreparedLaunch,
	createTestDir,
	describe,
	existsSync,
	readSessionEntryObjects,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "../../../test/support/index.ts";
import { buildSkillLaunchPlanForTest, getFlagsLaunchArgs } from "../../../test/support/project.ts";
import { buildPersistedSubagentLaunchMetadata } from "../../launch/launch-metadata.ts";
import { buildResumePiArgs, getResumeCwd, resolveResumeLaunchMetadata } from "../../session/session-resume.ts";
import {
	enforceAgentFrontmatter,
	resolveSubagentBlocking,
	resolveSubagentNoContextFiles,
	resolveSubagentNoSession,
	resolveSubagentReportContextUsage,
} from "../../launch/policy.ts";
import { getApprovalLaunchArgs } from "../../launch/process/child-project-trust.ts";
import { buildShellChangeDirectoryPrefix } from "../../launch/process/shell-command.ts";
import { baseLaunchEnvOf, sessionLaunchArgsFor } from "../../../test/support/launch-plans.ts";
import { getPersistedSessionParityArgs } from "../../launch/prep.ts";
import { startBackgroundChild } from "../../launch/process/background-child.ts";
import { getPiInvocation } from "../../launch/process/child-command.ts";
import { readSubagentLaunchMetadata } from "../../session/launch-metadata-reader.ts";
import { resetSubagentState } from "../../../test/support/running-subagents.ts";
import { writeLaunchMetadataEntry } from "../../../test/support/child-session-records.ts";
import type { RunningSubagent } from "../../types.ts";

async function startedChildEnv(envOverrides: Record<string, string>) {
	const dir = createTestDir();
	const outFile = join(dir, "env.json");

	const running: RunningSubagent = {
		id: "env-child",
		name: "env-child",
		task: "Task",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: join(dir, "child.jsonl"),
	};

	const script = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.env))";

	const child = startBackgroundChild(running, {
		name: "env-child",
		invocation: { command: process.execPath, args: ["-e", script, outFile] },
		cwd: dir,
		envOverrides,
		denyPatterns: [],
		parentClosePolicy: "terminate",
	});

	child.ref();
	await once(child, "exit");
	const env: Record<string, string> = JSON.parse(readFileSync(outFile, "utf8"));

	return env;
}

void describe("agent launch configuration", () => {
	afterEach(() => {
		resetSubagentState();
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

		assert.equal(loadAgentDefaultsForTest("trusted", undefined, dir, dir)?.trustProject, true);
		assert.equal(loadAgentDefaultsForTest("untrusted", undefined, dir, dir)?.trustProject, false);
	});

	void it("parses context-warn-threshold frontmatter", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "context-aware.md"),
			"---\nname: context-aware\ncontext-warn-threshold: 80%\n---\nWrap up before compaction.",
		);

		assert.equal(loadAgentDefaultsForTest("context-aware", undefined, dir, dir)?.contextWarnThreshold, "80%");
	});

	void it("reports final child context usage by default and allows an agent definition to opt out", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "quiet-context.md"),
			"---\nname: quiet-context\nreport-context-usage: false\n---\nReport without context metadata.",
		);

		const defs = loadAgentDefaultsForTest("quiet-context", undefined, dir, dir);
		assert.equal(defs?.reportContextUsage, false);
		assert.equal(resolveSubagentReportContextUsage(defs), false);
		assert.equal(resolveSubagentReportContextUsage(null), true);
	});

	void it("parses allow-model-override frontmatter", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "agents", "reviewer.md"),
			"---\nname: reviewer\nmodel: provider/default\nallow-model-override: true\n---\nReview things.",
		);

		const defs = loadAgentDefaultsForTest("reviewer", undefined, dir, dir);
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

		assert.equal(enforceAgentFrontmatter(params, { model: "provider/default" }).model, "provider/requested:high");
		assert.equal(
			enforceAgentFrontmatter(params, {
				model: "provider/default",
				allowModelOverride: false,
			}).model,
			undefined,
		);
	});

	void it("persists effective launch model override metadata", () => {
		const metadata = buildPersistedSubagentLaunchMetadata(
			buildPreparedLaunch({
				agentDefs: {
					trustProject: true,
					allowedModels: "provider/other",
					contextWarnThreshold: "80%",
				},
				effectiveModel: "provider/requested",
				effectiveThinking: "high",
				effectiveModelRef: "provider/requested:high",
				modelSource: "launch-override",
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
		assert.deepEqual(getApprovalLaunchArgs(undefined, "interactive"), ["--no-approve"]);
		assert.deepEqual(getApprovalLaunchArgs({ trustProject: true }, "interactive"), ["--approve"]);
		assert.deepEqual(getApprovalLaunchArgs({ trustProject: true }, "background"), ["--no-approve"]);
	});

	void it("restores persisted approval policy for resume with background safety", async () => {
		const metadata = {
			version: 1 as const,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "trusted-child",
			mode: "interactive" as const,
			sessionMode: "lineage-only" as const,
			parentClosePolicy: "terminate" as const,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: true,
		};

		const trusted = { ...metadata, trustProject: true };

		assert.deepEqual(await getPersistedSessionParityArgs(trusted, "interactive"), ["--approve"]);
		assert.deepEqual(await getPersistedSessionParityArgs(trusted, "background"), ["--no-approve"]);
		assert.deepEqual(await getPersistedSessionParityArgs(metadata, "interactive"), ["--no-approve"]);
	});

	void it("keeps approval args before persisted flags so flags remain the escape hatch", async () => {
		assert.deepEqual(
			await getPersistedSessionParityArgs({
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
			tools: "exec",
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: "/tmp",
			cwd: "/tmp",
			boundarySystemPrompt: true,
		};

		assert.deepEqual(await getPersistedSessionParityArgs(metadata, "background", true), [
			"--tools",
			"exec,subagent_done,subagent_message,subagent_wait_answer,subagent,subagent_resume,subagent_kill,subagent_status,exec_command",
			"--no-approve",
		]);
		assert.deepEqual(await getPersistedSessionParityArgs(metadata, "background", false), [
			"--tools",
			"exec,subagent_done,subagent_message,subagent_wait_answer",
			"--no-approve",
		]);
	});

	void it("builds --no-skills when skills are none", async () => {
		const dir = createTestDir();
		assert.deepEqual((await buildSkillLaunchPlanForTest("none", undefined, dir)).launchArgs, ["--no-skills"]);
	});

	void it("resolves multiple skill names to explicit skill paths for a child that trusts the project", async () => {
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

		const plan = await buildSkillLaunchPlanForTest("pua, torpathy", "pua, torpathy", dir, configDir, undefined, true);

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

	void it("resolves project .agents skills by name for a child that trusts the project", async () => {
		const dir = createTestDir();
		const skillDir = join(dir, ".agents", "skills", "review");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: review\ndescription: Review changes.\n---\n\n# Review");

		const plan = await buildSkillLaunchPlanForTest("review", undefined, dir, undefined, undefined, true);

		assert.deepEqual(plan.launchArgs, ["--no-skills", "--skill", join(skillDir, "SKILL.md")]);
	});

	void it("rejects injecting a skill outside the availability list", async () => {
		const dir = createTestDir();
		const skillDir = join(dir, ".pi", "skills", "pua");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: pua\ndescription: Debug stubborn failures.\n---\n\n# PUA");

		await assert.rejects(
			() => buildSkillLaunchPlanForTest("pua", "torpathy", dir, undefined, undefined, true),
			/Cannot inject unavailable skill: torpathy/,
		);
	});

	void it("preserves the default launcher when no subagent command override is set", () => {
		delete process.env.PI_SUBAGENT_PI_COMMAND;
		delete process.env.PI_PACKAGE_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		const invocation = getPiInvocation(["--session", "/tmp/session.jsonl"]);
		assert.equal(invocation.command, process.execPath);
		assert.deepEqual(invocation.args.slice(-2), ["--session", "/tmp/session.jsonl"]);
	});

	void it("uses PI_SUBAGENT_PI_COMMAND as an opt-in wrapper for child pi launches", () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "wrapper pi";
		assert.deepEqual(getPiInvocation(["--session", "/tmp/session.jsonl"]), {
			command: "wrapper",
			args: ["pi", "--session", "/tmp/session.jsonl"],
		});
	});

	void it("parses quoted PI_SUBAGENT_PI_COMMAND values", () => {
		process.env.PI_SUBAGENT_PI_COMMAND = "'/opt/wrapper bin/pi-wrapper' pi";
		assert.deepEqual(getPiInvocation(["--session", "/tmp/session.jsonl"]), {
			command: "/opt/wrapper bin/pi-wrapper",
			args: ["pi", "--session", "/tmp/session.jsonl"],
		});
	});

	void it("starts a child with the inherited environment, overridden by its launch variables", async () => {
		process.env.PI_PACKAGE_DIR = "/tmp/pi-package";
		process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent";

		const env = await startedChildEnv({ PI_CODING_AGENT_DIR: "/tmp/project/.pi/agent", PI_SUBAGENT_NAME: "x" });

		assert.equal(env.PI_PACKAGE_DIR, "/tmp/pi-package");
		assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/project/.pi/agent");
		assert.equal(env.PI_SUBAGENT_NAME, "x");
	});

	void it("clears inherited package-dir override for child launches", () => {
		process.env.PI_PACKAGE_DIR = "/tmp/pi-package";
		const env = baseLaunchEnvOf(null);

		assert.equal(env.PI_PACKAGE_DIR, "");
	});

	void it("clears an inherited variable that the launch sets to an empty value, such as a parent child's append prompt", async () => {
		process.env.PI_SUBAGENT_APPEND_SYSTEM_PROMPT = "parent identity";

		const env = await startedChildEnv({ PI_SUBAGENT_APPEND_SYSTEM_PROMPT: "" });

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
		assert.equal(resolveSubagentBlocking(defs), true);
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
		assert.equal(resolveSubagentNoContextFiles(defs), true);
		assert.equal(resolveSubagentNoContextFiles(null), false);

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\n---\n\nYou are the tester.`);

		const defaults = loadAgentDefaultsForTest("tester");
		assert.equal(defaults?.noContextFiles, undefined);
		assert.equal(resolveSubagentNoContextFiles(defaults), false);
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
		assert.equal(resolveSubagentNoSession(defs), true);
		assert.equal(resolveSubagentNoSession(null), false);
		assert.deepEqual(sessionLaunchArgsFor(defs), ["--session", "child.jsonl", "--no-session"]);

		writeFileSync(join(agentsDir, "tester.md"), `---\nname: tester\n---\n\nYou are the tester.`);

		const defaults = loadAgentDefaultsForTest("tester");
		assert.equal(defaults?.noSession, undefined);
		assert.equal(resolveSubagentNoSession(defaults), false);
		assert.deepEqual(sessionLaunchArgsFor(defaults), ["--session", "child.jsonl"]);
	});

	void it("keeps an ephemeral timeout-warned child persisted only for its internal wrap-up", () => {
		assert.deepEqual(
			sessionLaunchArgsFor({
				noSession: true,
				timeout: 60,
				timeoutWarnThreshold: "80%",
			}),
			["--session", "child.jsonl"],
		);
	});

	void it("passes an agent's flags frontmatter to the child's command line, and nothing for an agent without it", () => {
		const dir = createTestDir();
		mkdirSync(join(dir, "agents"));
		writeFileSync(join(dir, "agents", "tester.md"), "---\nname: tester\nflags: --plan --foo bar\n---\n\nTester body.");
		writeFileSync(join(dir, "agents", "plain.md"), "---\nname: plain\nauto-exit: true\n---\n\nPlain body.");
		process.env.PI_CODING_AGENT_DIR = dir;

		assert.deepEqual(getFlagsLaunchArgs(loadAgentDefaultsForTest("tester")?.flags), ["--plan", "--foo", "bar"]);
		assert.deepEqual(getFlagsLaunchArgs(loadAgentDefaultsForTest("plain")?.flags), []);
	});

	void it("resumes a child by its session file, in its stored folder, quoted for the shell", () => {
		assert.deepEqual(buildResumePiArgs("child.jsonl", "background"), ["-p", "--session", "child.jsonl"]);
		assert.deepEqual(buildResumePiArgs("child.jsonl", "interactive"), ["--session", "child.jsonl"]);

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

		assert.equal(getResumeCwd(metadata), "/tmp/child cwd/with spaces");
		assert.equal(buildShellChangeDirectoryPrefix(metadata.cwd), "cd '/tmp/child cwd/with spaces' && ");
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

		assert.deepEqual(resolveResumeLaunchMetadata(child), {
			mode: "background",
			agent: "bg-mode",
			name: "Worker",
			autoExit: true,
			parentClosePolicy: "continue",
			async: undefined,
		});
		assert.deepEqual(resolveResumeLaunchMetadata(child, "interactive"), {
			mode: "background",
			agent: "bg-mode",
			name: "Worker",
			autoExit: true,
			parentClosePolicy: "continue",
			async: undefined,
		});
	});

	void it("keeps persisted interactive metadata when resumed with an explicit background mode", async () => {
		const dir = createTestDir();
		const child = join(dir, "interactive-metadata-child.jsonl");
		await writeLaunchMetadataEntry(child, {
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

		assert.deepEqual(resolveResumeLaunchMetadata(child), {
			mode: "interactive",
			agent: undefined,
			name: "interactive-child",
			autoExit: true,
			parentClosePolicy: "terminate",
			async: false,
		});
		assert.deepEqual(resolveResumeLaunchMetadata(child, "background"), {
			mode: "interactive",
			agent: undefined,
			name: "interactive-child",
			autoExit: true,
			parentClosePolicy: "terminate",
			async: false,
		});
	});

	void it("persists launch metadata as non-message JSONL custom state", async () => {
		const dir = createTestDir();
		const child = join(dir, "standalone-child.jsonl");
		await writeLaunchMetadataEntry(child, {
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
		assert.equal(readSubagentLaunchMetadata(child)?.systemPrompt, "STANDALONE_CHILD_PROMPT_TOKEN");
	});
});
