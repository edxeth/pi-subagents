import { createHerdrCoreWorkReporter, HERDR_CORE_WORK_LABEL } from "../../src/mux/herdr-core-work.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { ExtensionContext, MessageRenderer, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { registerOutstandingWorkReporting, type WorkReporter } from "../../src/runtime/work-reporting.ts";
import { join } from "node:path";
import { findJob, startJob, stopJob } from "../../src/runtime/background-jobs.ts";
import { createTestDir, waitUntil } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import {
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
	runningSubagents,
	resetRuntimeStateForTest,
} from "../../src/runtime/state.ts";
import {
	getLaunchedSubagentResultWithDeps,
	wireSubagentSteerBackWithDeps,
} from "../../src/runtime/running-registry.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";

function child(id: string): RunningSubagent {
	return {
		id,
		name: id,
		task: "test",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		sessionFile: "child.jsonl",
		startTime: Date.now(),
	};
}

/** The tool_result event a subagent launch produces; the handler only reads the flush timing. */
function subagentToolResultEvent(): ToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-subagent",
		toolName: "subagent",
		input: {},
		content: [],
		isError: false,
		details: {},
	};
}

/** Sent subagent reports as the custom transcript messages the `context` event carries. */
function transcriptOf(sent: ExtensionRecorder["sentMessages"]): Array<Parameters<MessageRenderer>[0]> {
	return sent.map((record) => ({
		role: "custom",
		customType: record.message.customType,
		content: record.message.content,
		display: record.message.display,
		details: record.message.details,
		timestamp: Date.now(),
	}));
}

void test("async launch publishes before yielding and falls to zero when the child terminalizes, even with its report queued unread", async () => {
	resetRuntimeStateForTest(() => {});
	const pi = new ExtensionRecorder();
	const ctx = extensionContext();
	const counts: number[] = [];

	const reporting = registerOutstandingWorkReporting(pi, async (started) =>
		createHerdrCoreWorkReporter({ mode: started.mode }, { HC_TERMINAL_ID: "t1" }, async (terminal, [assignment]) => {
			assert.equal(terminal, "t1");
			assert.ok(assignment);
			const value = assignment.slice(`${HERDR_CORE_WORK_LABEL}=`.length);
			// An empty value removes the label: no outstanding work.
			counts.push(value === "" ? 0 : Number(value.split(":")[0]));
		}),
	);

	await reporting.start(ctx);
	const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
	delete process.env.PI_SUBAGENT_AUTO_EXIT;

	try {
		let finish: ((result: SubagentResult) => void) | undefined;

		const result = new Promise<SubagentResult>((resolve) => {
			finish = resolve;
		});

		const running = child("hidden-one");
		runningSubagents.set(running.id, running);
		wireSubagentSteerBackWithDeps(pi, running, result, String, () => {});

		const launch = await getLaunchedSubagentResultWithDeps(running, {
			formatElapsed: String,
			updateWidget() {},
			waitForSubagentResult: async () => assert.fail("must remain async"),
		});

		await pi.emitAndCollect(subagentToolResultEvent(), ctx);
		assert.partialDeepStrictEqual(launch.details, { status: "started" });
		assert.equal(counts.at(-1), 1);
		await pi.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);
		assert.equal(counts.at(-1), 1, "the child is still running");
		resetSubagentBatchStopRequest();
		assert.ok(finish);
		finish({ name: running.name, task: running.task, summary: "done", exitCode: 0, elapsed: 1 });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(runningSubagents.size, 0);
		assert.equal(pi.sentMessages.length, 1, "the report is still delivered exactly once");
		assert.equal(pi.sentMessages.at(-1)?.options?.deliverAs, "steer");
		assert.equal(counts.at(-1), 0, "a terminalized child is not work, even with its report queued unread");
		await pi.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);
		assert.equal(counts.at(-1), 0, "a queued report is not work");
		await pi.emitAndCollect({ type: "context", messages: transcriptOf(pi.sentMessages) }, ctx);
		assert.equal(counts.at(-1), 0, "a consumed report is not work");
		await pi.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);
		assert.equal(counts.at(-1), 0);
	} finally {
		if (savedAutoExit === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
		else process.env.PI_SUBAGENT_AUTO_EXIT = savedAutoExit;
		await reporting.stop();
		resetRuntimeStateForTest(() => {});
	}
});

void test("a second start while connected opens no second connection (single-flight)", async () => {
	resetRuntimeStateForTest(() => {});
	const pi = new ExtensionRecorder();
	const ctx = extensionContext();
	let connects = 0;
	let release: ((reporter: WorkReporter) => void) | undefined;

	const reporting = registerOutstandingWorkReporting(
		pi,
		() =>
			new Promise<WorkReporter | undefined>((resolve) => {
				connects += 1;
				release = resolve;
			}),
	);

	const started = reporting.start(ctx);
	assert.ok(release);
	// Land the first connect so a live reporter exists; start() awaits this
	// connect promise, so resolve it before awaiting start.
	release({ publish: async () => {}, stop: async () => {} });
	await started;

	await reporting.start(ctx);

	assert.equal(connects, 1, "a second start over a live reporter must not open a second connection");
	await reporting.stop();
});

async function harness(connect?: (ctx: ExtensionContext) => Promise<WorkReporter | undefined>) {
	resetRuntimeStateForTest(() => {});
	const pi = new ExtensionRecorder();
	const ctx = extensionContext();
	const counts: number[] = [];

	const reporting = registerOutstandingWorkReporting(
		pi,
		connect ??
			(async () => ({
				publish: async (count) => {
					counts.push(count);
				},
				stop: async () => {},
			})),
	);

	await reporting.start(ctx);

	return {
		pi,
		counts,
		get sentMessages() {
			return pi.sentMessages;
		},
		emitToolResult: () => pi.emitAndCollect(subagentToolResultEvent(), ctx),
		emitSettled: () => pi.emitAndCollect({ type: "agent_settled", aborted: false }, ctx),
		emitContextFromSent: () => pi.emitAndCollect({ type: "context", messages: transcriptOf(pi.sentMessages) }, ctx),
		stop: async () => {
			await reporting.stop();
			resetRuntimeStateForTest(() => {});
		},
	};
}

void test("a transient connect failure heals on the retry timer with no further Pi events", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	let connects = 0;
	const published: number[] = [];

	const h = await harness(async () => {
		connects += 1;

		if (connects === 1) throw new Error("herdr-core timed out");

		return {
			publish: async (count: number) => {
				published.push(count);
			},
			stop: async () => {},
		};
	});

	try {
		await h.emitToolResult();
		assert.equal(h.counts.length, 0, "no reporter yet, nothing published");
		assert.equal(connects, 1);
		runningSubagents.set("late", child("late"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 1, "inside the throttle window no connect runs");
		t.mock.timers.tick(9_999);
		assert.equal(connects, 1, "the timer is armed for the full window, not 0ms");
		t.mock.timers.tick(1);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 2, "the timer reconnects without any Pi event");
		assert.equal(published.at(-1), 1);
		await h.stop();
		t.mock.timers.tick(30_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 2, "stop clears the retry timer");
	} finally {
		if (connects === 1) await h.stop();
	}
});

void test("a stop during a pending connect shuts down the in-flight reporter before it publishes", async () => {
	resetRuntimeStateForTest(() => {});
	let connects = 0;
	const writes: string[] = [];
	let release: ((reporter: WorkReporter) => void) | undefined;
	const pi = new ExtensionRecorder();
	const ctx = extensionContext();

	const reporting = registerOutstandingWorkReporting(
		pi,
		() =>
			new Promise<WorkReporter | undefined>((resolve) => {
				connects += 1;
				release = (reporter) => resolve(reporter);
			}),
	);

	const started = reporting.start(ctx);

	try {
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 1, "the start connect is still in flight");
		const stopping = reporting.stop();
		assert.ok(release);
		// The connect lands after stop() already flipped the flag: attempt() must
		// stop the late reporter instead of adopting it, so its heartbeat cannot
		// outlive the reporting registration.
		release({
			publish: async (count: number) => {
				writes.push(`set:${count}`);
			},
			stop: async () => {
				writes.push("stop");
			},
		});
		await started;
		await stopping;
		assert.deepEqual(writes, ["stop"], "the late reporter is stopped exactly once and never publishes");
	} finally {
		await reporting.stop();
		resetRuntimeStateForTest(() => {});
	}
});

void test("a watcher that rejects with a non-Error still names the thrown value", async () => {
	const h = await harness();

	try {
		const running = child("throwing");
		runningSubagents.set(running.id, running);
		wireSubagentSteerBackWithDeps(h.pi, running, Promise.reject("registry blew up"), String, () => {});
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(h.sentMessages.length, 1);
		const content = h.sentMessages[0].message.content;
		assert.ok(!Array.isArray(content), "the watcher error goes out as one plain string");
		assert.match(content, /Sub-agent "throwing" error: registry blew up/);
		assert.equal(runningSubagents.has("throwing"), false, "the failed child still leaves the registry");
	} finally {
		await h.stop();
	}
});

void test("a registry change during a pending connect cannot fork a second reporter", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	resetRuntimeStateForTest(() => {});
	let connects = 0;
	const writes: string[] = [];
	let release: ((reporter: WorkReporter) => void) | undefined;
	const pi = new ExtensionRecorder();
	const ctx = extensionContext();

	const reporting = registerOutstandingWorkReporting(
		pi,
		() =>
			new Promise<WorkReporter | undefined>((resolve) => {
				connects += 1;
				release = (reporter) => resolve(reporter);
			}),
	);

	// start() is intentionally NOT awaited: the deferred connect is the window
	// the registry event must land inside.
	const started = reporting.start(ctx);

	try {
		runningSubagents.set("fork", child("fork"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		t.mock.timers.tick(0);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 1, "no concurrent second connect from the registry event");
		assert.ok(release);
		release({
			publish: async (count: number) => {
				writes.push(`set:${count}`);
			},
			stop: async () => {
				writes.push("stop");
			},
		});
		await started;
		assert.ok(writes.includes("set:1"), "the single reporter published the outstanding work");
		await reporting.stop();
		assert.ok(writes.includes("stop"), "stop reached the owning reporter");
		t.mock.timers.tick(60_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(writes.length - (writes.lastIndexOf("stop") + 1), 0, "no orphan writes after stop");
	} finally {
		await reporting.stop();
		resetRuntimeStateForTest(() => {});
	}
});

void test("a dead connect keeps retrying every window while work is outstanding", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	let connects = 0;
	const published: number[] = [];

	const h = await harness(async () => {
		connects += 1;

		if (connects <= 2) throw new Error("herdr-core down");

		return {
			publish: async (count: number) => {
				published.push(count);
			},
			stop: async () => {},
		};
	});

	try {
		runningSubagents.set("gap", child("gap"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 1, "start failed; the launch event armed the timer");
		t.mock.timers.tick(10_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 2, "second failure re-armed while count > 0");
		t.mock.timers.tick(10_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 3);
		assert.equal(published.at(-1), 1);
	} finally {
		await h.stop();
	}
});

void test("a running background command is published as jobs, and its end without any other Pi event", async () => {
	const published: Array<[number, number, number]> = [];

	const h = await harness(async () => ({
		publish: async (count: number, background: number, jobs: number) => {
			published.push([count, background, jobs]);
		},
		stop: async () => {},
	}));

	const dir = createTestDir();

	const job = startJob({ command: "sleep 30", cwd: dir, logPathFor: (id) => join(dir, `${id}.log`), onEnd: () => {} });

	try {
		await waitUntil(() => published.at(-1)?.[2] === 1, "the start of the job to be published", 5000);
		assert.deepEqual(published.at(-1), [0, 0, 1], "a job is not a child");
		stopJob(job.id);
		await waitUntil(() => findJob(job.id)?.state !== "running", "the job to stop", 5000);
		await waitUntil(() => published.at(-1)?.[2] === 0, "the end of the job to be published", 5000);
	} finally {
		if (findJob(job.id)?.state === "running") stopJob(job.id);
		await h.stop();
	}
});

void test("a dead connect keeps retrying while only a background command runs", async (t) => {
	const dir = createTestDir();
	let connects = 0;
	let job: ReturnType<typeof startJob> | undefined;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });

	const h = await harness(async () => {
		connects += 1;

		throw new Error("herdr-core down");
	});

	try {
		job = startJob({ command: "sleep 30", cwd: dir, logPathFor: (id) => join(dir, `${id}.log`), onEnd: () => {} });
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 1, "the job's start armed the retry after the failed start connect");
		t.mock.timers.tick(10_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 2, "the job's publish ran the retry");
		t.mock.timers.tick(10_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(connects, 3, "the failure re-armed the retry while the job runs");
	} finally {
		t.mock.timers.reset();

		if (job && findJob(job.id)?.state === "running") stopJob(job.id);
		await h.stop();
	}
});

void test("a connect that returns undefined is definitive and never retried", async () => {
	let connects = 0;

	const h = await harness(async () => {
		connects += 1;

		return undefined;
	});

	try {
		runningSubagents.set("hidden", child("hidden"));
		await h.emitToolResult();
		await h.emitSettled();
		assert.equal(connects, 1);
		assert.equal(h.counts.length, 0);
	} finally {
		await h.stop();
	}
});

for (const outcome of ["completed", "cancelled", "ping", "watcher-error"] as const) {
	void test(`${outcome} leaves a second child outstanding and routes the first report without a zero gap`, async () => {
		const h = await harness();

		try {
			const first = child("first");
			const second = child("second");
			runningSubagents.set(first.id, first);
			runningSubagents.set(second.id, second);
			await h.emitToolResult();
			assert.equal(h.counts.at(-1), 2);

			const settled: SubagentResult = {
				name: first.name,
				task: first.task,
				summary: "report",
				exitCode: outcome === "cancelled" ? 1 : 0,
				elapsed: 1,
			};

			if (outcome === "cancelled") settled.error = "cancelled";

			if (outcome === "ping") settled.ping = { name: first.name, message: "need help" };

			const result =
				outcome === "watcher-error" ? Promise.reject(new Error("watcher failed")) : Promise.resolve(settled);

			wireSubagentSteerBackWithDeps(h.pi, first, result, String, () => {});
			await new Promise<void>((resolve) => setImmediate(resolve));
			await h.emitContextFromSent();
			await h.emitSettled();
			assert.equal(h.counts.at(-1), 1);
			assert.ok(h.counts.slice(1).every((count) => count > 0));
			assert.equal(h.sentMessages.length, 1);
		} finally {
			await h.stop();
		}
	});
}

// The members the shared registry's class had at e68a13ccc, the release before the background count existed.
const RELEASED_REGISTRY_MEMBERS = [
	"subscribe",
	"subscribeRunning",
	"watchCancellation",
	"delegatedRunningCount",
	"count",
];

void test("after an upgrade and /reload, reporting reads a registry kept from the older evaluation", async () => {
	// /reload re-evaluates this package but keeps the registry object an older version created
	// (globalThis.piSubagentsOutstandingWorkV1): its prototype has only the members that version had.
	const current: object = Object.getPrototypeOf(outstandingWork);

	const older = Object.create(
		Object.prototype,
		Object.fromEntries(
			RELEASED_REGISTRY_MEMBERS.map((name) => [name, Object.getOwnPropertyDescriptor(current, name) ?? {}]),
		),
	);

	const published: Array<[number, number]> = [];

	Object.setPrototypeOf(outstandingWork, older);

	const h = await harness(async () => ({
		publish: async (count, background) => {
			published.push([count, background]);
		},
		stop: async () => {},
	}));

	try {
		runningSubagents.set("headless", child("headless"));
		runningSubagents.set("pane", { ...child("pane"), mode: "interactive" });
		await h.emitToolResult();
		assert.deepEqual(published.at(-1), [2, 1]);
	} finally {
		await h.stop();
		Object.setPrototypeOf(outstandingWork, current);
	}
});

void test("the background part leaves out interactive children and foreign observations", async () => {
	const published: Array<[number, number]> = [];

	const h = await harness(async () => ({
		publish: async (count, background) => {
			published.push([count, background]);
		},
		stop: async () => {},
	}));

	try {
		runningSubagents.set("headless", child("headless"));
		runningSubagents.set("pane", { ...child("pane"), mode: "interactive" });
		runningSubagents.set("foreign", { ...child("foreign"), verifiedRunCancelDenied: true });
		await h.emitToolResult();
		assert.deepEqual(published.at(-1), [2, 1]);
		runningSubagents.delete("headless");
		await h.emitToolResult();
		assert.deepEqual(published.at(-1), [1, 0]);
	} finally {
		await h.stop();
	}
});

void test("the background part leaves out a background child that a herdr-core terminal hosts", async () => {
	const published: Array<[number, number]> = [];

	const h = await harness(async () => ({
		publish: async (count, background) => {
			published.push([count, background]);
		},
		stop: async () => {},
	}));

	try {
		runningSubagents.set("headless", child("headless"));
		runningSubagents.set("hosted", { ...child("hosted"), hostedTerminal: "t9" });
		await h.emitToolResult();
		// Both are running work; only the headless one has no terminal of its own.
		assert.deepEqual(published.at(-1), [2, 1]);
	} finally {
		await h.stop();
	}
});

void test("awaited children and manual-close children count, foreign adopted observations do not", async () => {
	const h = await harness();

	try {
		const sync = {
			...child("sync"),
			blocking: true,
			async: false,
			deliveryState: "awaited" as const,
			allowSteerDelivery: false,
		};

		const manual = { ...child("manual"), mode: "interactive" as const, autoExit: false };
		runningSubagents.set(sync.id, sync);
		runningSubagents.set(manual.id, manual);
		runningSubagents.set("foreign", { ...child("foreign"), verifiedRunCancelDenied: true });
		await h.emitToolResult();
		assert.equal(h.counts.at(-1), 2);
		wireSubagentSteerBackWithDeps(
			h.pi,
			sync,
			Promise.resolve({ name: sync.name, task: sync.task, summary: "done", exitCode: 0, elapsed: 1 }),
			String,
			() => {},
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		await h.emitSettled();
		assert.equal(h.counts.at(-1), 1);
		assert.equal(h.sentMessages.length, 0, "synchronous ownership must not gain a steer");
		runningSubagents.clear();
		await h.emitToolResult();
		assert.equal(h.counts.at(-1), 0);
	} finally {
		await h.stop();
	}
});

void test("a report delivered while the stop flag is set leaves zero outstanding once the child terminalizes", async () => {
	const h = await harness();
	const savedAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
	delete process.env.PI_SUBAGENT_AUTO_EXIT;

	try {
		const running = child("parked");
		runningSubagents.set(running.id, running);
		await h.emitToolResult();
		assert.equal(h.counts.at(-1), 1);
		requestSubagentBatchStop();
		wireSubagentSteerBackWithDeps(
			h.pi,
			running,
			Promise.resolve({ name: running.name, task: running.task, summary: "done", exitCode: 0, elapsed: 1 }),
			String,
			() => {},
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(h.sentMessages.at(-1)?.options?.deliverAs, "steer");
		assert.equal(runningSubagents.size, 0);
		assert.equal(h.counts.at(-1), 0, "the terminalized child does not hold the count");
		await h.emitSettled();
		assert.equal(h.counts.at(-1), 0, "an unread report is not work");
		await h.emitContextFromSent();
		await h.emitSettled();
		assert.equal(h.counts.at(-1), 0);
	} finally {
		if (savedAutoExit === undefined) delete process.env.PI_SUBAGENT_AUTO_EXIT;
		else process.env.PI_SUBAGENT_AUTO_EXIT = savedAutoExit;
		await h.stop();
	}
});

void test("an aborted child stays counted until its watcher removes it from the registry", () => {
	outstandingWork.running.clear();

	try {
		const running = child("aborting");
		running.abortController = new AbortController();
		outstandingWork.running.set(running.id, running);
		assert.equal(outstandingWork.count, 1);
		running.abortController.abort();
		assert.equal(outstandingWork.count, 1, "cancellation alone does not terminalize the run");
		outstandingWork.running.delete(running.id);
		assert.equal(outstandingWork.count, 0);
	} finally {
		outstandingWork.running.clear();
	}
});

void test("session stop detaches reporting before registry cleanup or late watcher outcomes", async () => {
	const h = await harness();
	const running = child("late");
	runningSubagents.set(running.id, running);
	await h.emitToolResult();
	await h.stop();
	const count = h.counts.length;
	running.allowSteerDelivery = false;
	wireSubagentSteerBackWithDeps(
		h.pi,
		running,
		Promise.resolve({ name: running.name, task: running.task, summary: "done", exitCode: 0, elapsed: 1 }),
		String,
		() => {},
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	await h.emitSettled();
	assert.equal(h.counts.length, count);
	assert.equal(h.sentMessages.length, 0);
});
