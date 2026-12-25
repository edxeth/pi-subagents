import { once } from "node:events";
import { join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { SUBAGENTS_EXTENSION_PATH } from "../../src/launch/extensions.ts";
import { resumeSubagentSession } from "../../src/resume/resume-service.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/child-run/timeout/timeout-wrap-up.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	mkdirSync,
	readFileSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

const OPT_IN = "PI_SUBAGENT_EXEC_COMMAND";

interface ChildLaunch {
	argv: string[];
	optIn: string;
}

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string) {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	process.env[key] = value;
}

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}

	savedEnv.clear();
});

function captureLaunches(dir: string) {
	const captured = join(dir, "launch.json");
	setEnv(
		"PI_SUBAGENT_PI_COMMAND",
		writeExecutable(
			dir,
			"capture-pi.cjs",
			`#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captured)} + ".tmp", JSON.stringify({ argv: process.argv.slice(2), optIn: process.env.${OPT_IN} ?? "<unset>" }));
fs.renameSync(${JSON.stringify(captured)} + ".tmp", ${JSON.stringify(captured)});
`,
		),
	);

	return () => {
		assert.ok(existsSync(captured), "the stand-in for pi ran");
		const launch: ChildLaunch = JSON.parse(readFileSync(captured, "utf8"));

		return launch;
	};
}

async function exited(child: RunningSubagent["childProcess"]) {
	if (!child) return;
	child.ref();

	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}

function loadsSubagentsExtension(argv: string[]) {
	return argv.some((arg, index) => arg === SUBAGENTS_EXTENSION_PATH && argv[index - 1] === "-e");
}

async function launchAgent(frontmatter: string) {
	const dir = createTestDir();
	const agentRoot = join(dir, "agent-root");
	mkdirSync(join(agentRoot, "agents"), { recursive: true });
	writeFileSync(
		join(agentRoot, "agents", "vt-exec.md"),
		`---\nname: vt-exec\ndescription: Opt-in test agent\n${frontmatter}\n---\n\nBody.`,
	);
	setEnv("PI_CODING_AGENT_DIR", agentRoot);
	setEnv("PI_SUBAGENT_CACHE_DIR", join(dir, "artifacts"));
	const parentSession = join(dir, "parent.jsonl");
	writeFileSync(
		parentSession,
		`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
	);
	const read = captureLaunches(dir);

	const running = await launchBackgroundSubagentWithRuntime(
		{ name: "child", title: "Child", task: "Task", agent: "vt-exec" },
		{
			cwd: dir,
			sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
		},
		{ getContextWindow: () => undefined },
	);

	await exited(running.childProcess);

	return read();
}

const NON_SPAWNING = "spawning: false\nextensions: ./some-extension.ts";

void describe("exec_command opt-in for a child that cannot spawn (tools: names it, deny-tools wins): launch", () => {
	void it("passes the opt-in to the child helper when tools: names exec_command, without loading pi-subagents itself", async () => {
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, codemode, exec_command`);

		assert.equal(launch.optIn, "1");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
		assert.ok(launch.argv.join(" ").includes("exec_command"), "the --tools allowlist keeps exec_command");
	});

	void it("passes the opt-in with the default extensions too, where only the child helper is sure to load", async () => {
		const launch = await launchAgent("spawning: false\ntools: read, bash, exec_command");

		assert.equal(launch.optIn, "1");
	});

	void it("does not opt in on a pattern or a +exec_command that a later -exec_command undoes", async () => {
		for (const tools of ["read, exec_*", "read, *", "+exec_command, -exec_command"]) {
			// oxlint-disable-next-line no-await-in-loop -- one launch after the other: each captures into a fresh dir
			const launch = await launchAgent(`${NON_SPAWNING}\ntools: ${tools}`);

			assert.equal(launch.optIn, "", tools);
		}
	});

	void it("leaves exec_command of a spawning child to pi-subagents itself, as before", async () => {
		const launch = await launchAgent(
			"spawning: true\nextensions: ./some-extension.ts\ntools: read, bash, exec_command",
		);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), true, launch.argv.join(" "));
	});

	void it("keeps today's launch when tools: does not name exec_command, also against an inherited opt-in", async () => {
		setEnv(OPT_IN, "1");
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, codemode`);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});

	void it("lets deny-tools: exec_command win over the tools: entry", async () => {
		const launch = await launchAgent(`${NON_SPAWNING}\ntools: read, bash, exec_command\ndeny-tools: exec_command`);

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});
});

function writeResumableSession(dir: string, metadata: JsonObject) {
	const sessionFile = join(dir, "child.jsonl");
	const timestamp = "2026-12-07T00:00:00.000Z";

	const record = {
		version: 1,
		timestamp,
		name: "child",
		mode: "background",
		sessionMode: "lineage-only",
		parentClosePolicy: "terminate",
		async: true,
		spawnBudget: 0,
		spawnableAgents: [],
		denyTools: ["subagent", "subagent_resume", "subagent_kill"],
		noContextFiles: false,
		noSession: false,
		agentConfigDir: dir,
		cwd: dir,
		boundarySystemPrompt: false,
		extensions: ["./some-extension.ts"],
		...metadata,
	};

	writeFileSync(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "h", timestamp, cwd: dir }),
			JSON.stringify({ type: "custom", customType: "pi-subagents_launch_metadata", id: "m0", data: record }),
			"",
		].join("\n"),
	);

	return sessionFile;
}

const RESUME_RUNTIME = {
	isMuxAvailable: () => true,
	isHerdrAppSetup: () => true,
	getShellReadyDelayMs: () => 0,
	watchBackgroundSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
	getWatcherSignal: (_running: RunningSubagent, controller: AbortController) => controller.signal,
	startWidgetRefresh: () => {},
	getContextWindow: () => undefined,
	runningSubagents: new Map<string, RunningSubagent>(),
};

async function resumeWith(metadata: JsonObject) {
	const dir = createTestDir();
	const read = captureLaunches(dir);
	const sessionFile = writeResumableSession(dir, metadata);

	const running = await resumeSubagentSession(
		{ requestedBy: "operator", hasUI: false, trustedProjectCwd: null, sessionFile, task: "go" },
		RESUME_RUNTIME,
	);

	await exited(running.childProcess);

	return read();
}

void describe("exec_command opt-in for a child that cannot spawn: resume", () => {
	void it("passes the opt-in again when the stored tools: names exec_command, without loading pi-subagents itself", async () => {
		const launch = await resumeWith({ tools: "read, bash, exec_command" });

		assert.equal(launch.optIn, "1");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});

	void it("keeps today's resume without the entry, and with exec_command denied", async () => {
		setEnv(OPT_IN, "1");

		for (const metadata of [
			{ tools: "read, bash" },
			{ tools: "read, exec_command", denyTools: ["subagent", "subagent_resume", "subagent_kill", "exec_command"] },
		]) {
			// oxlint-disable-next-line no-await-in-loop -- one resume after the other: both capture into fresh dirs
			const launch = await resumeWith(metadata);

			assert.equal(launch.optIn, "", JSON.stringify(metadata));
			assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
		}
	});
});

void describe("exec_command opt-in for a child that cannot spawn: timeout wrap-up", () => {
	void it("gives the wrap-up run no exec_command, as for a spawning child, whose wrap-up denies the spawning tools", async () => {
		const dir = createTestDir();
		const read = captureLaunches(dir);
		setEnv(OPT_IN, "1");
		const sessionFile = join(dir, "child.jsonl");
		writeFileSync(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "", cwd: dir })}\n`,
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
				version: 1,
				timestamp: new Date().toISOString(),
				name: "wrap-child",
				mode: "background",
				sessionMode: "standalone",
				autoExit: false,
				parentClosePolicy: "terminate",
				async: true,
				tools: "read, bash, exec_command",
				denyTools: ["subagent", "subagent_resume", "subagent_kill"],
				extensions: ["./some-extension.ts"],
				noContextFiles: false,
				noSession: false,
				cwd: dir,
			},
		};

		await restartSubagentForTimeoutWrapUp(record, { getShellReadyDelayMs: () => 0 });
		await exited(record.childProcess);
		const launch = read();

		assert.equal(launch.optIn, "");
		assert.equal(loadsSubagentsExtension(launch.argv), false, launch.argv.join(" "));
	});
});
