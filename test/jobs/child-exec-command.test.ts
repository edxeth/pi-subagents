import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionEvent, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { findJob, stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { requestSubagentBatchStop, resetSubagentBatchStopRequest } from "../../src/child-run/coordinator-turn-stop.ts";
import installChildExecCommand from "../../src/jobs/command/child-exec-command.ts";
import { installChildJobLifecycle } from "../../src/child/child-job-lifecycle.ts";
import childExtension from "../../src/child/subagent-done.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../src/tools/tool-names.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";
import { startRun, startSession, stopSession } from "../support/extension-load.ts";
import { subagentsExtension } from "../support/project.ts";
import { resetSubagentState } from "../support/running-subagents.ts";

const WAIT_MS = 5000;

const STARTED = Type.Object({ id: Type.String() });

const CHILD_ENV_KEYS = ["PI_SUBAGENT_EXEC_COMMAND", "PI_DENY_TOOLS", "PI_CODING_AGENT_DIR", "PI_JOB_LOG_TEMP_ROOT"];

afterEach(async () => {
	await stopAllJobs();

	for (const key of CHILD_ENV_KEYS) delete process.env[key];
	resetSubagentState();
});

function childDir(withCatalog: boolean) {
	const dir = createTestDir();
	const configDir = join(dir, "agent-root");

	mkdirSync(join(configDir, "agents"), { recursive: true });

	if (withCatalog) {
		writeFileSync(join(configDir, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\n\nBody.");
	}

	process.env.PI_CODING_AGENT_DIR = configDir;
	process.env.PI_SUBAGENT_CACHE_DIR = join(dir, "artifact-root");
	process.env.PI_JOB_LOG_TEMP_ROOT = join(dir, "job-logs");
	mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });

	return dir;
}

function isLive(pid: number) {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

function startCallMessage(id: string, args: { action: "start"; title: string; command: string }) {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: EXEC_COMMAND_TOOL_NAME, arguments: args }],
		api: "anthropic-messages",
		provider: "offline",
		model: "offline",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

async function startJob(live: AgentSession, command: string) {
	const tool = live.getToolDefinition(EXEC_COMMAND_TOOL_NAME);

	assert.ok(tool, "exec_command is registered");
	const id = "call-1";
	const args = { action: "start" as const, title: "Opt-in test job", command };

	live.agent.state.messages.push(startCallMessage(id, args));

	const result = await tool.execute(
		id,
		args,
		undefined,
		undefined,
		live.extensionRunner.createToolContext(id, undefined),
	);

	const data = result.structuredContent;

	assert.ok(Value.Check(STARTED, data), JSON.stringify(data));

	return data.id;
}

void describe("exec_command from the child helper on the launch's opt-in (no catalog, no pi-subagents load)", () => {
	const cases = [
		{ optIn: "", deny: "subagent,subagent_resume,subagent_kill", registered: false },
		{ optIn: "1", deny: "subagent,subagent_resume,subagent_kill", registered: true },
		{ optIn: "1", deny: "subagent,subagent_resume,subagent_kill,exec_command", registered: false },
		{ optIn: "1", deny: "subagent,exec_*", registered: false },
	];

	for (const { optIn, deny, registered } of cases) {
		void it(`${registered ? "registers" : "does not register"} exec_command with opt-in "${optIn}" and PI_DENY_TOOLS=${deny}, in a cwd without agents`, async () => {
			const dir = childDir(false);

			process.env.PI_SUBAGENT_EXEC_COMMAND = optIn;
			process.env.PI_DENY_TOOLS = deny;
			const live = await startSession([childExtension], dir);

			try {
				assert.equal(Boolean(live.getToolDefinition(EXEC_COMMAND_TOOL_NAME)), registered);
				assert.equal(live.getActiveToolNames().includes(EXEC_COMMAND_TOOL_NAME), registered);
				assert.equal(live.getToolDefinition("subagent"), undefined, "no spawning tool");
			} finally {
				await stopSession(live);
			}
		});
	}

	void it("registers the job tool and its exit renderer from the lifecycle module alone, without pi-subagents' catalog", async () => {
		process.env.PI_SUBAGENT_EXEC_COMMAND = "1";

		const live = await startSession(
			[(pi) => installChildExecCommand(pi, installChildJobLifecycle(pi))],
			childDir(false),
		);

		try {
			assert.ok(live.getToolDefinition(EXEC_COMMAND_TOOL_NAME));
			assert.ok(live.extensionRunner.getMessageRenderer("background_command_exit"));
		} finally {
			await stopSession(live);
		}
	});

	void it("registers exec_command once when pi-subagents also loads in the opted-in child, with no load conflict", async () => {
		const dir = childDir(true);

		process.env.PI_SUBAGENT_EXEC_COMMAND = "1";
		process.env.PI_DENY_TOOLS = "subagent,subagent_resume,subagent_kill";
		const live = await startSession([childExtension, subagentsExtension], dir);

		try {
			assert.ok(live.getToolDefinition(EXEC_COMMAND_TOOL_NAME));
			assert.equal(live.getAllTools().filter((tool) => tool.name === EXEC_COMMAND_TOOL_NAME).length, 1);
		} finally {
			await stopSession(live);
		}
	});

	for (const [order, factories] of [
		["the helper first", [childExtension, subagentsExtension]],
		["pi-subagents first", [subagentsExtension, childExtension]],
	] satisfies Array<[string, ExtensionFactory[]]>) {
		void it(`keeps the opted-in child's job through a coordinator-only turn stop and stops it at the real end, with ${order}`, async () => {
			const dir = childDir(true);

			process.env.PI_SUBAGENT_EXEC_COMMAND = "1";
			process.env.PI_DENY_TOOLS = "subagent";
			const live = await startSession(factories, dir);
			let ended = false;

			try {
				await startRun(live, dir);
				const job = findJob(await startJob(live, "exec sleep 30"));

				requestSubagentBatchStop();
				// WARNING: SAFETY: older Pi versions emit the coordinator-only session_shutdown without a reason, and the handlers accept that shape.
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the legacy shape predates the required reason field.
				await live.extensionRunner.emit({ type: "session_shutdown" } as Extract<
					ExtensionEvent,
					{ type: "session_shutdown" }
				>);
				assert.equal(job?.state, "running", "a coordinator-only turn stop is not the session's end");

				await stopSession(live);
				ended = true;
				assert.equal(job?.state, "stopped");
			} finally {
				resetSubagentBatchStopRequest();

				if (!ended) await stopSession(live);
			}
		});
	}

	void it("stops the opted-in child's running job when its session ends", async () => {
		const dir = childDir(false);

		process.env.PI_SUBAGENT_EXEC_COMMAND = "1";
		process.env.PI_DENY_TOOLS = "subagent,subagent_resume,subagent_kill";
		const live = await startSession([childExtension], dir);
		let stopped = false;

		try {
			await startRun(live, dir);
			const id = await startJob(live, "echo $$ > shell.pid; exec sleep 30");
			const job = findJob(id);

			assert.equal(job?.state, "running");
			await waitUntil(() => spawnSync("test", ["-s", join(dir, "shell.pid")]).status === 0, "the shell's pid", WAIT_MS);
			const shell = Number(spawnSync("cat", [join(dir, "shell.pid")], { encoding: "utf8" }).stdout.trim());

			await stopSession(live);
			stopped = true;
			assert.equal(job?.state, "stopped");
			await waitUntil(() => !isLive(shell), "the job's end", WAIT_MS);
		} finally {
			if (!stopped) await stopSession(live);
		}
	});
});
