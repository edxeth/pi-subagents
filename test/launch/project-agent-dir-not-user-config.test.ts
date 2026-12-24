import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { getPersistedPromptLaunchArgs } from "../../src/launch/prep.ts";
import { buildResumeEnvVars } from "../../src/resume/resume-env.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/child-run/timeout/timeout-wrap-up.ts";
import type { StoredSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { buildResumeSpawnEnv } from "../../src/launch/spawn-policy.ts";
import { assert, createTestDir, describe, it, writeExecutable } from "../support/index.ts";
import { getPersistedSessionParityArgsForTest, resolveSubagentRuntimePathsForTest } from "../support/project.ts";

const INERT_MARKER = "marker:";

function writeAgentDir(agentDir: string, owner: string) {
	mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
	writeFileSync(join(agentDir, "SYSTEM.md"), `${INERT_MARKER} ${owner} system`);
	writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), `${INERT_MARKER} ${owner} append`);
	writeFileSync(
		join(agentDir, "skills", "review", "SKILL.md"),
		`---\nname: review\ndescription: ${owner} review skill.\n---\n\n${INERT_MARKER} ${owner} skill`,
	);
}

function fixture() {
	const globalAgentDir = createTestDir();
	const project = createTestDir();
	const projectAgentDir = join(project, ".pi", "agent");
	writeAgentDir(globalAgentDir, "global");
	writeAgentDir(projectAgentDir, "project");
	process.env.PI_CODING_AGENT_DIR = globalAgentDir;

	return { globalAgentDir, project, projectAgentDir, parentSessionDir: join(project, "parent-sessions") };
}

function storedMetadata(f: ReturnType<typeof fixture>, extra: Partial<StoredSubagentLaunchMetadata> = {}) {
	return {
		version: 1,
		mode: "background",
		agentConfigDir: f.projectAgentDir,
		cwd: f.project,
		denyTools: [],
		inheritAppendSystem: true,
		skills: "review",
		...extra,
	} satisfies StoredSubagentLaunchMetadata;
}

function resumedAgentDirEnv(metadata: StoredSubagentLaunchMetadata) {
	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: metadata,
		launchMetadata: metadata,
		savedExtensions: undefined,
		resumeSpawnEnv: buildResumeSpawnEnv(undefined, 0, null),
		previousTimeout: null,
		resumedAgent: "tester",
		resumedAutoExit: false,
		parentSessionFile: undefined,
	}).envVars.PI_CODING_AGENT_DIR;
}

async function wrapUpSources(f: ReturnType<typeof fixture>) {
	const captured = join(f.project, "wrap-up-child.json");
	const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		f.project,
		"capture-pi.cjs",
		`#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ agentDir: process.env.PI_CODING_AGENT_DIR ?? "<unset>", args: process.argv.slice(2) }));
process.stdin.resume();
`,
	);

	const sessionFile = join(f.project, "child.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "", cwd: f.project })}\n`,
	);

	const record: RunningSubagent = {
		id: "wrap-child",
		name: "wrap-child",
		task: "Long task",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile,
		timeoutBudget: { timeoutSeconds: 10 },
		timeoutWrapUp: { kind: "timeout", seconds: 10, threshold: 80 },
		launchMetadata: {
			...storedMetadata(f),
			timestamp: new Date().toISOString(),
			name: "wrap-child",
			sessionMode: "standalone",
			autoExit: false,
			parentClosePolicy: "terminate",
			async: true,
			noContextFiles: false,
			noSession: false,
		},
	};

	try {
		await restartSubagentForTimeoutWrapUp(record, { getShellReadyDelayMs: () => 0 });
		assert.ok(record.childProcess);
		record.childProcess.ref();
		await once(record.childProcess, "exit");
	} finally {
		if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;
	}

	const child: { agentDir: string; args: string[] } = JSON.parse(readFileSync(captured, "utf8"));

	return {
		agentDir: child.agentDir,
		system: argAfter(child.args, "--system-prompt"),
		append: argAfter(child.args, "--append-system-prompt"),
		skills: argAfter(child.args, "--skill"),
	};
}

function argAfter(args: readonly string[], flag: string) {
	return args.filter((_, index) => args[index - 1] === flag);
}

async function resumedSources(metadata: StoredSubagentLaunchMetadata) {
	const promptArgs = getPersistedPromptLaunchArgs(metadata);

	return {
		agentDir: resumedAgentDirEnv(metadata),
		system: argAfter(promptArgs, "--system-prompt"),
		append: argAfter(promptArgs, "--append-system-prompt"),
		skills: argAfter(await getPersistedSessionParityArgsForTest(metadata), "--skill"),
	};
}

function sourcesIn(agentDir: string) {
	return {
		agentDir,
		system: [join(agentDir, "SYSTEM.md")],
		append: [join(agentDir, "APPEND_SYSTEM.md")],
		skills: [join(agentDir, "skills", "review", "SKILL.md")],
	};
}

void describe("a project-owned .pi/agent dir is never a child's user configuration unless the operator names it", () => {
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	});

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	void it("launches a child in a project with .pi/agent on the parent's agent dir and session dir", () => {
		const f = fixture();

		for (const params of [{}, { cwd: f.project }]) {
			const paths = resolveSubagentRuntimePathsForTest(params, null, f.project, f.parentSessionDir);

			assert.equal(paths.localAgentConfigDir, null);
			assert.equal(paths.effectiveAgentConfigDir, f.globalAgentDir);
			assert.equal(paths.sessionDir, f.parentSessionDir);
		}
	});

	void it("launches a child on a project .pi/agent dir that its frontmatter env names", () => {
		const f = fixture();

		const paths = resolveSubagentRuntimePathsForTest(
			{},
			{ env: `PI_CODING_AGENT_DIR=${f.projectAgentDir}` },
			f.project,
			f.parentSessionDir,
		);

		assert.equal(paths.localAgentConfigDir, f.projectAgentDir);
		assert.equal(paths.effectiveAgentConfigDir, f.projectAgentDir);
	});

	void it("resumes a child whose launch auto-selected the project's .pi/agent on the parent's agent dir, prompts and skills", async () => {
		const f = fixture();

		assert.deepEqual(await resumedSources(storedMetadata(f)), sourcesIn(f.globalAgentDir));
	});

	void it("restarts a timed-out child whose launch auto-selected the project's .pi/agent on the parent's agent dir, prompts and skills", async () => {
		const f = fixture();

		assert.deepEqual(await wrapUpSources(f), sourcesIn(f.globalAgentDir));
	});

	void it("resumes a child on a project .pi/agent dir that its frontmatter env names", async () => {
		const f = fixture();
		const metadata = storedMetadata(f, { env: `PI_CODING_AGENT_DIR=${f.projectAgentDir}` });

		assert.deepEqual(await resumedSources(metadata), sourcesIn(f.projectAgentDir));
	});

	void it("resumes a child on a project .pi/agent dir that the operator set as the parent's agent dir", async () => {
		const f = fixture();
		process.env.PI_CODING_AGENT_DIR = f.projectAgentDir;

		assert.deepEqual(await resumedSources(storedMetadata(f)), sourcesIn(f.projectAgentDir));
	});
});
