import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBackgroundSubagentWithRuntime } from "../../src/launch/background.ts";
import { getBaseSubagentEnvVars } from "../../src/launch/prep.ts";
import { getSkillVisibilitySpec } from "../../src/launch/skill-visibility.ts";
import { buildResumeEnvVars } from "../../src/runtime/resume-env.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import { buildResumeSpawnEnv } from "../../src/spawn/policy.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	readFileSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

/** Launch env for a child of a parent whose session file is `parentSessionFile`. */
function launchEnv(parentSessionFile: string | null, sessionMode: "standalone" | "lineage-only") {
	return getBaseSubagentEnvVars(
		{
			agentDefs: null,
			denySet: new Set<string>(),
			runtimePaths: { localAgentConfigDir: null },
			sessionFile: parentSessionFile,
			skillLaunchPlan: { visibilitySpec: getSkillVisibilitySpec(undefined) },
		},
		{ agent: "tester", name: "child", title: "Child task", task: "Task" },
		() => sessionMode,
	);
}

function resumeEnv(parentSessionFile: string | undefined) {
	return buildResumeEnvVars({
		sessionFile: "/s/child.jsonl",
		name: "child",
		invocationMetadata: undefined,
		launchMetadata: undefined,
		savedExtensions: undefined,
		resumeSpawnEnv: buildResumeSpawnEnv(undefined, 0, null),
		previousTimeout: null,
		resumedAgent: "tester",
		resumedAutoExit: false,
		parentSessionFile,
	}).envVars;
}

/** Run `body` with `PI_SUBAGENT_SESSION` set as in a subagent process, then restore it. */
function asSubagentProcess<T>(sessionFile: string, body: () => T): T {
	const saved = process.env.PI_SUBAGENT_SESSION;
	process.env.PI_SUBAGENT_SESSION = sessionFile;

	try {
		return body();
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_SESSION;
		else process.env.PI_SUBAGENT_SESSION = saved;
	}
}

/** The variables a child reads to message its parent, as a wrap-up restart receives them. */
const PARENT_MESSAGING_KEYS = [
	"PI_SUBAGENT_PARENT_INBOX",
	"PI_SUBAGENT_PARENT_AGENT",
	"PI_SUBAGENT_PARENT_PID",
	"PI_SUBAGENT_MESSAGE_TO",
	"PI_SUBAGENT_MESSAGE_FROM",
] as const;

/** The parent messaging variables a background wrap-up restart of `running` receives, read by a stand-in for pi. */
async function wrapUpParentMessagingEnv(running: Partial<RunningSubagent>): Promise<Record<string, string>> {
	const dir = createTestDir();
	const captured = join(dir, "parent-messaging-env.json");
	const savedCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	const saved = PARENT_MESSAGING_KEYS.map((key) => [key, process.env[key]] as const);
	process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
		dir,
		"capture-pi.cjs",
		`#!/usr/bin/env node
const keys = ${JSON.stringify(PARENT_MESSAGING_KEYS)};
require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key] ?? "<unset>"]))));
process.stdin.resume();
process.stdin.on("end", () => {});
`,
	);

	// The process that restarts the child may itself carry a grandparent's values; they must not leak through.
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
		// The restart unrefs its child; the test owns this wait.
		record.childProcess.ref();
		await once(record.childProcess, "exit");
		assert.ok(existsSync(captured), "the stand-in for pi ran");

		return JSON.parse(readFileSync(captured, "utf8"));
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

	void it("names the resuming session's inbox on resume", () => {
		assert.equal(resumeEnv("/s/resumer.jsonl").PI_SUBAGENT_PARENT_INBOX, "/s/resumer.jsonl.inbox");
	});

	void it("names a subagent parent's own inbox, the one its receiver reads, also when Pi gives it no session file", () => {
		// A no-session subagent runs with --no-session: Pi reports no file, but its inbox sits beside PI_SUBAGENT_SESSION.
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
		const savedRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
		process.env.PI_ARTIFACT_PROJECT_ROOT = join(dir, "artifacts");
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

			if (savedRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
			else process.env.PI_ARTIFACT_PROJECT_ROOT = savedRoot;
		}
	});

	void it("passes the inbox the child was launched with to its timeout wrap-up restart", async () => {
		const env = await wrapUpParentMessagingEnv({ parentInbox: "/s/parent.jsonl.inbox" });

		assert.equal(env.PI_SUBAGENT_PARENT_INBOX, "/s/parent.jsonl.inbox");
	});

	// Ticket 07 merged with 04: the child's own rules and its parent's identity reach every start of the child.
	// Ticket 08: the launching process's pid tells a child's question a parent with no running process.
	void it("names the child's launch rules, its parent's agent and process at every launch, resume and wrap-up, standalone included", async () => {
		const DEFAULT_RULE = "parent, children";

		for (const env of [
			launchEnv("/s/parent.jsonl", "standalone"),
			launchEnv("/s/parent.jsonl", "lineage-only"),
			resumeEnv("/s/resumer.jsonl"),
		]) {
			assert.equal(env.PI_SUBAGENT_MESSAGE_TO, DEFAULT_RULE);
			assert.equal(env.PI_SUBAGENT_MESSAGE_FROM, DEFAULT_RULE);
			// The top-level session writes "" as its agent, in its letters and here.
			assert.equal(env.PI_SUBAGENT_PARENT_AGENT, "");
			assert.equal(env.PI_SUBAGENT_PARENT_PID, String(process.pid));
		}

		// A subagent parent launched without an agent file names the placeholder its letters carry.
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
