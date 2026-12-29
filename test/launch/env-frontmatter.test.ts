import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	readFileSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { untilChildExits } from "../support/child-exit.ts";
import { baseLaunchEnvOf } from "../support/launch-plans.ts";
import { parseEnvString } from "../../src/agents/agent-env.ts";
import { resetSubagentState } from "../support/running-subagents.ts";
import { resolveSubagentRuntimePaths } from "../../src/launch/process/runtime-paths.ts";

void describe("env frontmatter field", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("parses block KEY=VALUE pairs without splitting commas or equals in values", () => {
		assert.deepEqual(parseEnvString("FOO=bar\nBAZ=qux"), {
			FOO: "bar",
			BAZ: "qux",
		});
		assert.deepEqual(parseEnvString("FOO=value,with,commas\nTOKEN=a=b=c"), {
			FOO: "value,with,commas",
			TOKEN: "a=b=c",
		});
		assert.deepEqual(parseEnvString(undefined), {});
		assert.deepEqual(parseEnvString(""), {});
		assert.deepEqual(parseEnvString("  "), {});
	});

	void it("rejects malformed env key=value pairs", () => {
		assert.throws(() => parseEnvString("=bar"), /Empty env key/);
		assert.throws(() => parseEnvString("FOO"), /Missing '='/);
	});

	void it("parses block env from agent frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "config");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		writeFileSync(
			join(configDir, "agents", "explorer.md"),
			`---\nname: explorer\nenv: |\n  FOO=bar\n  BAZ=value,with,commas\n---\n\nExplorer body.`,
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("explorer");
		assert.equal(defs?.env, "FOO=bar\nBAZ=value,with,commas");

		process.env.PI_CODING_AGENT_DIR = "/tmp";
	});

	void it("parses deny-env names and globs from agent frontmatter", () => {
		const dir = createTestDir();
		const configDir = join(dir, "config");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		writeFileSync(
			join(configDir, "agents", "sealed.md"),
			"---\nname: sealed\ndeny-env: AWS_*, OPENCODE_API_KEY\n---\n\nSealed body.",
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("sealed");
		assert.equal(defs?.denyEnv, "AWS_*, OPENCODE_API_KEY");

		process.env.PI_CODING_AGENT_DIR = "/tmp";
	});

	void it("parses deny-env from a YAML block", () => {
		const dir = createTestDir();
		const configDir = join(dir, "config");
		mkdirSync(join(configDir, "agents"), { recursive: true });
		writeFileSync(
			join(configDir, "agents", "sealed-block.md"),
			"---\nname: sealed-block\ndeny-env: |\n  AWS_*\n  OPENCODE_API_KEY\n---\n\nSealed body.",
		);
		process.env.PI_CODING_AGENT_DIR = configDir;

		const defs = loadAgentDefaultsForTest("sealed-block");
		assert.equal(defs?.denyEnv, "AWS_*\nOPENCODE_API_KEY");

		process.env.PI_CODING_AGENT_DIR = "/tmp";
	});

	void it("keeps the launcher's variables that deny-env names out of a background child", async () => {
		const dir = createTestDir();
		const agentRoot = join(dir, "agent-root");
		const captured = join(dir, "child-env.txt");
		const parentSession = join(dir, "parent.jsonl");
		mkdirSync(join(agentRoot, "agents"), { recursive: true });
		writeFileSync(
			join(agentRoot, "agents", "sealed.md"),
			"---\nname: sealed\ndeny-env: LAUNCH_TEST_DENIED\n---\n\nBody.",
		);
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_CODING_AGENT_DIR = agentRoot;
		process.env.LAUNCH_TEST_DENIED = "secret";
		process.env.LAUNCH_TEST_KEPT = "kept";
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"capture-pi",
			`#!/bin/sh\nenv | grep '^LAUNCH_TEST_' > '${captured}'\n`,
		);

		try {
			const running = await launchBackgroundSubagentWithRuntime(
				{ name: "child", title: "Child", task: "Task", agent: "sealed" },
				{
					cwd: dir,
					sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
				},
				{ getContextWindow: () => undefined },
			);

			await untilChildExits(running.childProcess);
			assert.equal(readFileSync(captured, "utf8"), "LAUNCH_TEST_KEPT=kept\n");
		} finally {
			delete process.env.LAUNCH_TEST_DENIED;
			delete process.env.LAUNCH_TEST_KEPT;

			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
		}
	});

	void it("merges env vars into base subagent env vars", () => {
		const env = baseLaunchEnvOf({
			env: "FOO=bar\nBAZ=value,with,commas",
		});

		assert.equal(env["FOO"], "bar");
		assert.equal(env["BAZ"], "value,with,commas");
		assert.equal(env.PI_SUBAGENT_NAME, "child");
		assert.equal(env.PI_PACKAGE_DIR, "");
	});

	void it("uses env PI_CODING_AGENT_DIR as the child config and session root", () => {
		const dir = createTestDir();
		const parentSessionDir = join(dir, "parent-sessions");
		const childConfigDir = join(dir, "child-agent");
		mkdirSync(childConfigDir, { recursive: true });

		const paths = resolveSubagentRuntimePaths(
			{},
			{ env: `PI_CODING_AGENT_DIR=${childConfigDir}` },
			dir,
			parentSessionDir,
		);

		assert.equal(paths.localAgentConfigDir, childConfigDir);
		assert.equal(paths.effectiveAgentConfigDir, childConfigDir);
		assert.equal(
			paths.sessionDir,
			join(childConfigDir, "sessions", `--${dir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`),
		);
	});

	void it("does not let user env override internal PI_SUBAGENT_NAME", () => {
		const env = baseLaunchEnvOf({
			env: "PI_SUBAGENT_NAME=evil",
		});

		assert.notEqual(env.PI_SUBAGENT_NAME, "evil");
		assert.equal(env.PI_SUBAGENT_NAME, "child");
	});

	void it("passes context-warn-threshold and step as child-owned internal env vars", () => {
		const env = baseLaunchEnvOf({
			contextWarnThreshold: "80%",
			contextWarnStep: "10%",
			env: "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=5%\nPI_SUBAGENT_CONTEXT_WARN_STEP=1%",
		});

		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, "80%");
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_STEP, "10%");
	});

	void it("clears an inherited parent context threshold when the child does not opt in", () => {
		const env = baseLaunchEnvOf(null);
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, "");
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_STEP, "");
	});
});
