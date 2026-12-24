import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/process/background.ts";
import { getBaseSubagentEnvVars } from "../../src/testing/base-launch-env.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skills/skill-visibility.ts";
import { forgetSessionJobLogFolder, jobLogTempRoot, noteJobLogSession } from "../../src/jobs/log/job-log-folders.ts";
import { buildResumeEnvVars } from "../../src/resume/resume-env.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/child-run/timeout/timeout-wrap-up.ts";
import { buildResumeSpawnEnv, type SpawnPolicyResult } from "../../src/launch/spawn-policy.ts";
import type { StoredSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	readFileSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

function launchEnv(
	parentSessionFile: string | null,
	sessionMode: "standalone" | "lineage-only",
	spawnPolicy?: SpawnPolicyResult,
) {
	return getBaseSubagentEnvVars(
		{
			agentDefs: null,
			spawnPolicy,
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: parentSessionFile,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "tester", name: "child", title: "Child task", task: "Task" },
		() => sessionMode,
	);
}

function resumeEnv(parentSessionFile: string | undefined, launched?: Pick<StoredSubagentLaunchMetadata, "denyTools">) {
	const launchMetadata: StoredSubagentLaunchMetadata | undefined = launched && {
		version: 1,
		timestamp: "",
		name: "child",
		mode: "background",
		sessionMode: "standalone",
		autoExit: true,
		parentClosePolicy: "terminate",
		async: true,
		noContextFiles: false,
		noSession: false,
		...launched,
	};

	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: launchMetadata,
		launchMetadata,
		savedExtensions: undefined,
		resumeSpawnEnv: buildResumeSpawnEnv(undefined, 0, null),
		previousTimeout: null,
		resumedAgent: "tester",
		resumedAutoExit: false,
		parentSessionFile,
	}).envVars;
}

function asSubagentProcess<T>(sessionFile: string, body: () => T) {
	const saved = process.env.PI_SUBAGENT_SESSION;
	process.env.PI_SUBAGENT_SESSION = sessionFile;

	try {
		return body();
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_SESSION;
		else process.env.PI_SUBAGENT_SESSION = saved;
	}
}

const WORKTREE_IDENTITY_KEYS = [
	"PI_SUBAGENT_WORKTREE_PATH",
	"PI_SUBAGENT_WORKTREE_PARENT_ROOT",
	"PI_SUBAGENT_WORKTREE_RECORDS",
	"PI_SUBAGENT_WORKTREE_BRANCH",
	"PI_SUBAGENT_FOLDER_WORKTREE",
	"PI_SUBAGENT_FOLDER_WORKTREE_RECORDS",
] as const;

function cleared(value: string | undefined) {
	return value === "" || value === "<unset>";
}

function leaked(env: Record<string, string | undefined>) {
	return {
		surface: !cleared(env.PI_SUBAGENT_SURFACE),
		parentSession: !cleared(env.PI_SUBAGENT_PARENT_SESSION),
		deniedTools: env.PI_DENY_TOOLS === undefined || env.PI_DENY_TOOLS.split(",").includes("subagent_status"),
	};
}

function leakedWorktree(env: Record<string, string | undefined>) {
	return WORKTREE_IDENTITY_KEYS.filter((key) => !cleared(env[key]));
}

const PARENT_MESSAGING_KEYS = [
	"PI_SUBAGENT_PARENT_INBOX",
	"PI_SUBAGENT_PARENT_AGENT",
	"PI_SUBAGENT_PARENT_PID",
	"PI_SUBAGENT_MESSAGE_TO",
	"PI_SUBAGENT_MESSAGE_FROM",
] as const;

async function wrapUpParentMessagingEnv(
	running: Partial<RunningSubagent>,
	capturedKeys: readonly string[] = PARENT_MESSAGING_KEYS,
) {
	const dir = createTestDir();
	const captured = join(dir, "parent-messaging-env.json");
	const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	const saved = PARENT_MESSAGING_KEYS.map((key) => [key, process.env[key]] as const);
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		dir,
		"capture-pi.cjs",
		`#!/usr/bin/env node
const keys = ${JSON.stringify(capturedKeys)};
require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key] ?? "<unset>"]))));
process.stdin.resume();
process.stdin.on("end", () => {});
`,
	);

	for (const key of PARENT_MESSAGING_KEYS) process.env[key] = `grandparent-${key}`;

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
			denyTools: [],
			noContextFiles: false,
			noSession: false,
			cwd: dir,
		},
		...running,
	};

	try {
		await restartSubagentForTimeoutWrapUp(record, { getShellReadyDelayMs: () => 0 });
		assert.ok(record.childProcess);
		record.childProcess.ref();
		await once(record.childProcess, "exit");
		assert.ok(existsSync(captured), "the stand-in for pi ran");

		const childEnv: Record<string, string> = JSON.parse(readFileSync(captured, "utf8"));

		return childEnv;
	} finally {
		if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;

		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

void describe("the parent's inbox in a child's environment (ADR 0006, Parent inbox)", () => {
	void it("names the launching parent's inbox in every session mode, standalone included", () => {
		assert.equal(launchEnv("/s/parent.jsonl", "lineage-only").PI_SUBAGENT_PARENT_INBOX, "/s/parent.jsonl.inbox");
		assert.equal(launchEnv("/s/parent.jsonl", "standalone").PI_SUBAGENT_PARENT_INBOX, "/s/parent.jsonl.inbox");
	});

	void it("keeps the calling subagent's own terminal, tool denials, parent link and worktree out of every launch, resume and wrap-up", async () => {
		const callerOwn = {
			PI_SUBAGENT_SURFACE: "t-caller-pane",
			PI_DENY_TOOLS: "subagent_status",
			PI_SUBAGENT_PARENT_SESSION: "/s/grandparent.jsonl",
			PI_SUBAGENT_WORKTREE_PATH: "/w/caller-checkout",
			PI_SUBAGENT_WORKTREE_PARENT_ROOT: "/w/caller-parent",
			PI_SUBAGENT_WORKTREE_RECORDS: "/w/caller-records",
			PI_SUBAGENT_WORKTREE_BRANCH: "caller-branch",
			PI_SUBAGENT_FOLDER_WORKTREE: "/w/caller-checkout",
			PI_SUBAGENT_FOLDER_WORKTREE_RECORDS: "/w/caller-records",
		};

		const keys = Object.keys(callerOwn);
		const saved = keys.map((key) => [key, process.env[key]] as const);

		Object.assign(process.env, callerOwn);

		const nothingLeaked = { surface: false, parentSession: false, deniedTools: false };
		const spawning: SpawnPolicyResult = { allowed: true, childBudget: 1, spawnableAgents: true, effectiveWidth: null };

		try {
			assert.deepEqual(leaked(launchEnv("/s/mid.jsonl", "standalone")), nothingLeaked);
			assert.deepEqual(leaked(launchEnv("/s/mid.jsonl", "standalone", spawning)), nothingLeaked);
			const resumed = resumeEnv("/s/mid.jsonl", { denyTools: [] });
			const wrapUp = await wrapUpParentMessagingEnv({}, keys);

			assert.deepEqual(leaked(resumed), nothingLeaked);
			assert.deepEqual(leaked(wrapUp), nothingLeaked);
			assert.deepEqual(leakedWorktree(resumed), []);
			assert.deepEqual(leakedWorktree(wrapUp), []);
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	void it("names the resuming session's inbox on resume", () => {
		assert.equal(resumeEnv("/s/resumer.jsonl").PI_SUBAGENT_PARENT_INBOX, "/s/resumer.jsonl.inbox");
	});

	void it("names a subagent parent's own inbox, the one its receiver reads, also when Pi gives it no session file", () => {
		asSubagentProcess("/s/mid.jsonl", () => {
			assert.equal(launchEnv(null, "standalone").PI_SUBAGENT_PARENT_INBOX, "/s/mid.jsonl.inbox");
			assert.equal(launchEnv("/s/mid.jsonl", "lineage-only").PI_SUBAGENT_PARENT_INBOX, "/s/mid.jsonl.inbox");
			assert.equal(resumeEnv(undefined).PI_SUBAGENT_PARENT_INBOX, "/s/mid.jsonl.inbox");
		});
	});

	void it("names one private temporary inbox for every child of a top-level session without a session file", () => {
		const launched = launchEnv(null, "standalone").PI_SUBAGENT_PARENT_INBOX;

		assert.ok(launched.startsWith(join(tmpdir(), "pi-subagents-inbox-")), launched);
		assert.equal(launchEnv(null, "lineage-only").PI_SUBAGENT_PARENT_INBOX, launched);
		assert.equal(resumeEnv(undefined).PI_SUBAGENT_PARENT_INBOX, launched);
	});

	void it("records on the running child the inbox its launch passed, for the wrap-up restart", async () => {
		const dir = createTestDir();
		const captured = join(dir, "parent-inbox.txt");
		const parentSession = join(dir, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const savedRoot = process.env.PI_SUBAGENT_CACHE_DIR;
		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"fake-pi",
			[
				"#!/bin/sh",
				`printf '%s' "$PI_SUBAGENT_PARENT_INBOX" > '${captured}.tmp' && mv '${captured}.tmp' '${captured}'`,
			].join("\n"),
		);

		try {
			const running = await launchBackgroundSubagentWithRuntime(
				{ name: "child", title: "Child", task: "Task", agent: "" },
				{
					cwd: dir,
					sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
				},
				{ getContextWindow: () => undefined },
			);

			running.childProcess?.ref();

			if (running.childProcess && running.childProcess.exitCode === null) await once(running.childProcess, "exit");

			assert.equal(running.parentInbox, `${parentSession}.inbox`);
			assert.equal(readFileSync(captured, "utf8"), `${parentSession}.inbox`);
		} finally {
			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;

			if (savedRoot === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = savedRoot;
		}
	});

	void it("names the child's launch rules, its parent's agent and process at every launch, resume and wrap-up, standalone included", async () => {
		const DEFAULT_RULE = "parent, children";

		for (const env of [
			launchEnv("/s/parent.jsonl", "standalone"),
			launchEnv("/s/parent.jsonl", "lineage-only"),
			resumeEnv("/s/resumer.jsonl"),
		]) {
			assert.equal(env.PI_SUBAGENT_MESSAGE_TO, DEFAULT_RULE);
			assert.equal(env.PI_SUBAGENT_MESSAGE_FROM, DEFAULT_RULE);
			assert.equal(env.PI_SUBAGENT_PARENT_AGENT, "");
			assert.equal(env.PI_SUBAGENT_PARENT_PID, String(process.pid));
		}

		asSubagentProcess("/s/mid.jsonl", () => {
			assert.equal(launchEnv("/s/mid.jsonl", "standalone").PI_SUBAGENT_PARENT_AGENT, "subagent");
			assert.equal(resumeEnv(undefined).PI_SUBAGENT_PARENT_AGENT, "subagent");
		});

		const wrapUp = await wrapUpParentMessagingEnv({ parentInbox: "/s/parent.jsonl.inbox" });

		assert.deepEqual(wrapUp, {
			PI_SUBAGENT_PARENT_INBOX: "/s/parent.jsonl.inbox",
			PI_SUBAGENT_PARENT_AGENT: "",
			PI_SUBAGENT_PARENT_PID: String(process.pid),
			PI_SUBAGENT_MESSAGE_TO: DEFAULT_RULE,
			PI_SUBAGENT_MESSAGE_FROM: DEFAULT_RULE,
		});
	});
});

function noSessionLaunchEnv(noSession: boolean) {
	return getBaseSubagentEnvVars(
		{
			agentDefs: { noSession },
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: "/s/parent.jsonl",
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "tester", name: "child", title: "Child task", task: "Task" },
		() => "standalone",
	);
}

void describe("a no-session child's ownership of its session file in its environment", () => {
	void it("tells a no-session child at launch and wrap-up that it owns its session file, and blanks the inherited value for every other child", async () => {
		const saved = process.env.PI_SUBAGENT_NO_SESSION;
		process.env.PI_SUBAGENT_NO_SESSION = "1";

		try {
			assert.equal(noSessionLaunchEnv(true).PI_SUBAGENT_NO_SESSION, "1");
			assert.equal(noSessionLaunchEnv(false).PI_SUBAGENT_NO_SESSION, "");
			assert.equal(resumeEnv("/s/resumer.jsonl").PI_SUBAGENT_NO_SESSION, "");

			const keys = ["PI_SUBAGENT_NO_SESSION"];
			assert.deepEqual(await wrapUpParentMessagingEnv({ noSession: true }, keys), { PI_SUBAGENT_NO_SESSION: "1" });
			assert.deepEqual(await wrapUpParentMessagingEnv({ noSession: false }, keys), { PI_SUBAGENT_NO_SESSION: "" });
		} finally {
			if (saved === undefined) delete process.env.PI_SUBAGENT_NO_SESSION;
			else process.env.PI_SUBAGENT_NO_SESSION = saved;
		}
	});
});

void describe("the top-level session's job log folder in a child's environment", () => {
	afterEach(() => {
		forgetSessionJobLogFolder();
	});

	void it("passes the top-level session's folder at every launch, resume and wrap-up, and a child passes it on", async () => {
		noteJobLogSession("01a22dc9-0000-7000-8000-00000000000a", join(createTestDir(), "background-jobs"));
		const top = launchEnv("/s/parent.jsonl", "standalone").PI_SUBAGENT_JOB_LOG_DIR;

		assert.equal(dirname(top), jobLogTempRoot());
		assert.ok(existsSync(top), top);
		assert.equal(resumeEnv("/s/parent.jsonl").PI_SUBAGENT_JOB_LOG_DIR, top);
		assert.equal((await wrapUpParentMessagingEnv({}, ["PI_SUBAGENT_JOB_LOG_DIR"])).PI_SUBAGENT_JOB_LOG_DIR, top);

		forgetSessionJobLogFolder();
		process.env.PI_SUBAGENT_JOB_LOG_DIR = top;

		try {
			assert.equal(launchEnv("/s/mid.jsonl", "standalone").PI_SUBAGENT_JOB_LOG_DIR, top, "a grandchild's too");
		} finally {
			delete process.env.PI_SUBAGENT_JOB_LOG_DIR;
		}
	});
});

void describe("the run usage report file in a child's environment (ADR 0010)", () => {
	void it("names a fresh file at every launch, resume and wrap-up, and records it on the running child", async () => {
		const dir = createTestDir();
		const captured = join(dir, "run-usage-file.txt");
		const parentSession = join(dir, "parent.jsonl");
		writeFileSync(
			parentSession,
			`${JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "", cwd: dir })}\n`,
		);
		const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		const savedRoot = process.env.PI_SUBAGENT_CACHE_DIR;
		process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifacts");
		process.env.PI_SUBAGENT_RUN_USAGE_FILE = "/outer/child.jsonl.run-usage-outer";
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"fake-pi",
			[
				"#!/bin/sh",
				`printf '%s' "$PI_SUBAGENT_RUN_USAGE_FILE" > '${captured}.tmp' && mv '${captured}.tmp' '${captured}'`,
			].join("\n"),
		);

		try {
			const running = await launchBackgroundSubagentWithRuntime(
				{ name: "child", title: "Child", task: "Task", agent: "" },
				{
					cwd: dir,
					sessionManager: { getSessionFile: () => parentSession, getSessionId: () => "p", getLeafId: () => null },
				},
				{ getContextWindow: () => undefined },
			);

			running.childProcess?.ref();

			if (running.childProcess && running.childProcess.exitCode === null) await once(running.childProcess, "exit");

			const launched = readFileSync(captured, "utf8");
			assert.ok(launched.startsWith(`${running.sessionFile}.run-usage-`), launched);
			assert.deepEqual(running.runUsageFiles, [launched]);

			const resumed = [resumeEnv("/s/parent.jsonl"), resumeEnv("/s/parent.jsonl")].map(
				(env) => env.PI_SUBAGENT_RUN_USAGE_FILE,
			);

			assert.ok(
				resumed.every((file) => file.startsWith("/s/child.jsonl.run-usage-")),
				resumed.join(),
			);
			assert.notEqual(resumed[0], resumed[1]);

			const generations = ["/s/first-generation"];
			const wrapUp = await wrapUpParentMessagingEnv({ runUsageFiles: generations }, ["PI_SUBAGENT_RUN_USAGE_FILE"]);
			assert.match(wrapUp.PI_SUBAGENT_RUN_USAGE_FILE, /child\.jsonl\.run-usage-/);
			assert.deepEqual(generations, ["/s/first-generation", wrapUp.PI_SUBAGENT_RUN_USAGE_FILE]);
		} finally {
			delete process.env.PI_SUBAGENT_RUN_USAGE_FILE;

			if (savedCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedCommand;

			if (savedRoot === undefined) delete process.env.PI_SUBAGENT_CACHE_DIR;
			else process.env.PI_SUBAGENT_CACHE_DIR = savedRoot;
		}
	});
});
