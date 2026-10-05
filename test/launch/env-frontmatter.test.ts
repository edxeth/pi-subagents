import {
	afterEach,
	assert,
	createTestDir,
	describe,
	getBaseSubagentEnvVarsForTest,
	it,
	join,
	loadAgentDefaultsForTest,
	mkdirSync,
	parseEnvStringForTest,
	readSubagentLaunchMetadataForTest,
	resetSubagentStateForTest,
	resolveSubagentRuntimePathsForTest,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";

void describe("env frontmatter field", () => {
	afterEach(() => {
		resetSubagentStateForTest();
	});

	void it("parses block KEY=VALUE pairs without splitting commas or equals in values", () => {
		assert.deepEqual(parseEnvStringForTest("FOO=bar\nBAZ=qux"), {
			FOO: "bar",
			BAZ: "qux",
		});
		assert.deepEqual(parseEnvStringForTest("FOO=value,with,commas\nTOKEN=a=b=c"), {
			FOO: "value,with,commas",
			TOKEN: "a=b=c",
		});
		assert.deepEqual(parseEnvStringForTest(undefined), {});
		assert.deepEqual(parseEnvStringForTest(""), {});
		assert.deepEqual(parseEnvStringForTest("  "), {});
	});

	void it("rejects malformed env key=value pairs", () => {
		assert.throws(() => parseEnvStringForTest("=bar"), /Empty env key/);
		assert.throws(() => parseEnvStringForTest("FOO"), /Missing '='/);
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

	void it("merges env vars into base subagent env vars", () => {
		const env = getBaseSubagentEnvVarsForTest({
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

		const paths = resolveSubagentRuntimePathsForTest(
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

	void it("returns empty env record when no env field is set", () => {
		const env = getBaseSubagentEnvVarsForTest(null);
		assert.equal(env["FOO"], undefined);
	});

	void it("persists env in launch metadata", async () => {
		const dir = createTestDir();
		const child = join(dir, "child.jsonl");
		await writeSubagentLaunchMetadataEntryForTest(child, {
			version: 1,
			timestamp: "2026-05-08T00:00:00.000Z",
			name: "env-child",
			mode: "background",
			sessionMode: "lineage-only",
			parentClosePolicy: "terminate",
			blocking: false,
			async: true,
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			agentConfigDir: dir,
			cwd: dir,
			boundarySystemPrompt: true,
			env: "FOO=bar,BAZ=qux",
		});
		const metadata = readSubagentLaunchMetadataForTest(child);
		assert.equal(metadata?.env, "FOO=bar,BAZ=qux");
	});

	void it("does not let user env override internal PI_SUBAGENT_NAME", () => {
		const env = getBaseSubagentEnvVarsForTest({
			env: "PI_SUBAGENT_NAME=evil",
		});

		assert.notEqual(env.PI_SUBAGENT_NAME, "evil");
		assert.equal(env.PI_SUBAGENT_NAME, "child");
	});

	void it("passes context-warn-threshold and step as child-owned internal env vars", () => {
		const env = getBaseSubagentEnvVarsForTest({
			contextWarnThreshold: "80%",
			contextWarnStep: "10%",
			env: "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD=5%\nPI_SUBAGENT_CONTEXT_WARN_STEP=1%",
		});

		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, "80%");
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_STEP, "10%");
	});

	void it("clears an inherited parent context threshold when the child does not opt in", () => {
		const env = getBaseSubagentEnvVarsForTest(null);
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, "");
		assert.equal(env.PI_SUBAGENT_CONTEXT_WARN_STEP, "");
	});

	void it("propagates PI_SUBAGENT_ENABLE_SET_TAB_TITLE to children when opted in", () => {
		const original = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";

		try {
			const env = getBaseSubagentEnvVarsForTest(null);
			assert.equal(env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE, "1");
		} finally {
			if (original == null) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
			else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = original;
		}
	});

	void it("does not propagate PI_SUBAGENT_ENABLE_SET_TAB_TITLE when unset", () => {
		const original = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;

		try {
			const env = getBaseSubagentEnvVarsForTest(null);
			assert.equal(env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE, undefined);
		} finally {
			if (original == null) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
			else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = original;
		}
	});
});
