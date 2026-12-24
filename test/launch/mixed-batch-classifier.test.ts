import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import { type BatchMessage, classifyAssistantMessageForMixedBatch } from "../../src/launch/tool/batch-classifier.ts";
import { getLaunchedSubagentResultWithDeps, shouldAwaitSubagentLaunch } from "../../src/child-run/running-registry.ts";
import {
	getSubagentBatchStopMetadata,
	isSubagentBatchBlocking,
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
	stopAfterCurrentSubagentBatch,
} from "../../src/child-run/state.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE } from "../../src/session/session-files.ts";
import { afterEach, assert, beforeEach, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";
import { detailsOf } from "../support/report-details.ts";

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function call(name: string, args: ToolCall["arguments"] = {}) {
	const toolCall: ToolCall = { type: "toolCall", id: `id-${name}`, name, arguments: args };

	return toolCall;
}

function message(...calls: ToolCall[]) {
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: calls,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: EMPTY_USAGE,
		stopReason: "toolUse",
		timestamp: 0,
	};

	return assistantMessage;
}

function loader(agent: string | undefined) {
	if (agent === "scout") return { async: true };

	if (agent === "blocker") return { async: false };

	if (agent === "default-scout") return {};

	if (agent === "sync-pane") return { mode: "interactive" as const, async: false };

	if (agent === "sync-job") return { mode: "background" as const, async: false };

	return null;
}

const refusesPanes = () => true;

function asyncRunning() {
	const runningSubagent: RunningSubagent = {
		id: "running-scout",
		name: "running-scout",
		task: "delegated work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		blocking: false,
		startTime: Date.now(),
		sessionFile: "/tmp/running-scout.jsonl",
	};

	return runningSubagent;
}

type ResumeMode = "background" | "interactive";

function resumeSession(asyncFlags: boolean[], mode: ResumeMode | ResumeMode[] = "background") {
	const dir = createTestDir();
	const file = join(dir, "child.jsonl");
	writeFileSync(
		file,
		asyncFlags
			.map((async, index) =>
				JSON.stringify({
					type: "custom",
					customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
					data: { version: 1, mode: Array.isArray(mode) ? mode[index] : mode, async },
				}),
			)
			.join("\n") + "\n",
	);

	return file;
}

beforeEach(() => {
	resetSubagentBatchStopRequest();
	delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
});

afterEach(() => {
	resetSubagentBatchStopRequest();
	delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
});

void describe("classifyAssistantMessageForMixedBatch", () => {
	void it("returns a started result beside a non-subagent sibling", async () => {
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" }), call("read")), loader);

		const result = await getLaunchedSubagentResultWithDeps(asyncRunning(), {
			formatElapsed: String,
			updateWidget: () => {},
			waitForSubagentResult: async () => {
				throw new Error("An async launch must not enter the wait path.");
			},
		});

		assert.equal(detailsOf(result).status, "started");
		assert.equal(detailsOf(result).deliveryState, "detached");
		assert.equal(detailsOf(result).async, true);
		assert.equal(result.terminate, undefined);
		assert.equal(stopAfterCurrentSubagentBatch, false);
	});

	void it("excludes every non-launch tool from the wait barrier in either order", () => {
		for (const tool of [
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"mcp_custom",
			"mcp__test__probe",
			"codemode",
			"subagent_kill",
		]) {
			for (const launch of ["subagent", "subagent_resume"]) {
				for (const first of [true, false]) {
					resetSubagentBatchStopRequest();
					const child = call(launch, { agent: "scout", sessionFile: "/missing-session.jsonl" });
					const sibling = call(tool, { agent: "blocker", async: false });
					classifyAssistantMessageForMixedBatch(message(...(first ? [child, sibling] : [sibling, child])), loader);
					requestSubagentBatchStop();
					assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false, `${launch} + ${tool}`);
					assert.deepEqual(getSubagentBatchStopMetadata(), {});
					assert.equal(stopAfterCurrentSubagentBatch, false);
				}
			}
		}
	});

	void it("keeps multiple async launches and a children array detached beside ordinary tools", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", { children: [{ agent: "scout" }, { agent: "default-scout" }] }),
				call("subagent", { agent: "scout" }),
				call("bash"),
			),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
	});

	void it("retains the coordinator stop for launch-only async batches", () => {
		classifyAssistantMessageForMixedBatch(
			message(call("subagent", { agent: "scout" }), call("subagent_resume")),
			loader,
		);
		requestSubagentBatchStop();
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
		assert.deepEqual(getSubagentBatchStopMetadata(), { terminate: true });
	});

	void it("restores the solo stop after a mixed batch within the same turn", () => {
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" }), call("read")), loader);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" })), loader);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), { terminate: true });
	});

	void it("clears an already armed stop when a mixed batch continues", () => {
		requestSubagentBatchStop();
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" }), call("read")), loader);
		assert.equal(stopAfterCurrentSubagentBatch, false);
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
	});

	void it("resets continuation at the next turn", () => {
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" }), call("read")), loader);
		resetSubagentBatchStopRequest();
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), { terminate: true });
	});

	void it("marks a genuine sync launch before parallel tools run, regardless of order", () => {
		for (const syncFirst of [true, false]) {
			for (const sibling of [false, true]) {
				resetSubagentBatchStopRequest();
				const sync = call("subagent", { agent: "blocker" });
				const async = call("subagent", { agent: "scout" });
				const calls = syncFirst ? [sync, async] : [async, sync];

				if (sibling) calls.push(call("read"));
				classifyAssistantMessageForMixedBatch(message(...calls), loader);
				assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
				requestSubagentBatchStop();
				assert.deepEqual(getSubagentBatchStopMetadata(), {});
			}
		}
	});

	void it("preserves the barrier when any child in a children array is sync", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", {
					children: [{ agent: "scout" }, { agent: "blocker" }],
				}),
				call("bash"),
			),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
	});

	void it("leaves a batch that the tool rejects for stray top-level fields out of the wait barrier", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", { name: "stray-name", children: [{ agent: "blocker" }] }),
				call("subagent", { agent: "scout" }),
			),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
	});

	void it("reads a single children object as the batch of one that Pi makes of it", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", { name: "stray-name", children: { agent: "blocker" } }),
				call("subagent", { agent: "scout" }),
			),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
		resetSubagentBatchStopRequest();
		classifyAssistantMessageForMixedBatch(
			message(call("subagent", { agent: "scout", children: { agent: "blocker" } }), call("bash")),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
	});

	void it("holds the barrier for a batch whose children take a sync agent from the top level", () => {
		classifyAssistantMessageForMixedBatch(
			message(call("subagent", { agent: "blocker", children: [{ name: "one" }, { agent: "scout" }] }), call("bash")),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
	});

	void it("uses the top-level launch when children is empty or not an array", () => {
		for (const children of [[], "bad"]) {
			resetSubagentBatchStopRequest();
			classifyAssistantMessageForMixedBatch(
				message(call("subagent", { agent: "blocker", children }), call("read")),
				loader,
			);
			assert.equal(isSubagentBatchBlocking(), true);
		}
	});

	void it("does not let call-time async override named-agent frontmatter", () => {
		classifyAssistantMessageForMixedBatch(
			message(call("subagent", { agent: "blocker", async: true }), call("read")),
			loader,
		);
		assert.equal(isSubagentBatchBlocking(), true);
	});

	void it("leaves unknown and malformed launches for tool validation", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", { agent: "missing" }),
				call("subagent", { agent: 17 }),
				call("subagent", { children: [null, 23, {}] }),
				call("subagent_resume", { sessionFile: 23 }),
				call("read"),
			),
			loader,
		);
		assert.equal(isSubagentBatchBlocking(), false);
	});

	void it("parses agent and cwd independently", () => {
		const seen: Array<string | undefined> = [];
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "blocker", cwd: 23 })), (agent, cwd) => {
			seen.push(cwd);

			return loader(agent);
		});
		assert.deepEqual(seen, [undefined]);
		assert.equal(isSubagentBatchBlocking(), true);
	});

	void it("passes a valid cwd to the agent loader", () => {
		classifyAssistantMessageForMixedBatch(
			message(call("subagent", { agent: "blocker", cwd: "/project" })),
			(agent, cwd) => {
				assert.equal(cwd, "/project");

				return loader(agent);
			},
		);
		assert.equal(isSubagentBatchBlocking(), true);
	});

	void it("leaves async resumes detached beside other tools", () => {
		classifyAssistantMessageForMixedBatch(
			message(call("subagent_resume", { sessionFile: resumeSession([true]) }), call("bash")),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
	});

	void it("uses persisted sync resume policy to hold async launch siblings", () => {
		classifyAssistantMessageForMixedBatch(
			message(
				call("subagent", { agent: "scout" }),
				call("subagent_resume", { sessionFile: resumeSession([false]) }),
				call("read"),
			),
			loader,
		);
		assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
	});

	void it("uses the latest resume invocation rather than an older async flag", () => {
		for (const flags of [
			[false, true],
			[true, false],
		]) {
			resetSubagentBatchStopRequest();
			classifyAssistantMessageForMixedBatch(
				message(call("subagent", { agent: "scout" }), call("subagent_resume", { sessionFile: resumeSession(flags) })),
				loader,
			);
			assert.equal(isSubagentBatchBlocking(), flags.at(-1) === false);
		}
	});

	void it("leaves a sync launch that needs the Herdr app it lacks out of the wait barrier, taking a resume's mode from its first launch record as the resume service does", () => {
		for (const refused of [
			call("subagent", { agent: "sync-pane" }),
			call("subagent", { children: [{ agent: "sync-job" }, { agent: "sync-pane" }] }),
			call("subagent_resume", { sessionFile: resumeSession([false], "interactive") }),
			call("subagent_resume", { sessionFile: resumeSession([false, false], ["interactive", "background"]) }),
		]) {
			resetSubagentBatchStopRequest();
			classifyAssistantMessageForMixedBatch(
				message(refused, call("subagent", { agent: "scout" })),
				loader,
				refusesPanes,
			);
			assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), false);
		}
	});

	void it("keeps the barrier for sync launches that need no pane, and for pane launches inside the Herdr app", () => {
		for (const [sync, refuses] of [
			[call("subagent", { agent: "sync-job" }), refusesPanes],
			[call("subagent_resume", { sessionFile: resumeSession([false]) }), refusesPanes],
			[call("subagent", { agent: "sync-pane" }), () => false],
			[call("subagent_resume", { sessionFile: resumeSession([false], "interactive") }), () => false],
		] as const) {
			resetSubagentBatchStopRequest();
			classifyAssistantMessageForMixedBatch(message(sync, call("subagent", { agent: "scout" })), loader, refuses);
			assert.equal(shouldAwaitSubagentLaunch(asyncRunning()), true);
		}
	});

	void it("retains sync barriers when the coordinator-only stop is disabled", () => {
		process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "blocker" }), call("read")), loader);
		assert.equal(isSubagentBatchBlocking(), true);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
	});

	void it("ignores non-assistant messages without resetting the batch", () => {
		classifyAssistantMessageForMixedBatch(message(call("subagent", { agent: "scout" }), call("read")), loader);

		const messages: BatchMessage[] = [
			{ role: "user", content: "hi", timestamp: 0 },
			{ role: "custom", customType: "subagent_result", content: "done", display: true, timestamp: 0 },
			{
				role: "bashExecution",
				command: "ls",
				output: "",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 0,
			},
		];

		for (const msg of messages) classifyAssistantMessageForMixedBatch(msg, loader);
		requestSubagentBatchStop();
		assert.deepEqual(getSubagentBatchStopMetadata(), {});
	});

	void it("ignores assistant text and unknown non-launch arguments", () => {
		classifyAssistantMessageForMixedBatch({ ...message(), content: [{ type: "text", text: "hi" }] }, loader);
		assert.equal(isSubagentBatchBlocking(), false);
		classifyAssistantMessageForMixedBatch(message(call("read", { agent: "blocker" })), loader);
		assert.equal(isSubagentBatchBlocking(), false);
	});
});
