import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
	ExtensionContext,
	InputEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import {
	chargeObservationBytes,
	OBSERVATION_TASK_BYTES,
	remainingObservationBytes,
} from "../../src/runtime/observation-ledger.ts";
import { createLetterId, inboxPathForSession, type Letter, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { getTaskBudgetSidecarPath, readTaskBudgetSidecar } from "../../src/session/task-budget-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/tools/subagent-status-tool.ts";
import { assert, createTestDir, describe, it, sleep } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

const PARENT_INBOX = "/sessions/parent.jsonl.inbox";

const WAIT_LIMIT_MS = 3000;

type LoadOrder = "child first" | "main first";

const LOAD_ORDERS: LoadOrder[] = ["child first", "main first"];

/**
 * One child process that loads both task-budget consumers, as a spawning
 * child does: the main extension (observation, `subagent_status`) and the
 * child extension (the message receiver). Pi gives each extension its own
 * API and passes one event object to every handler of one emit. A launch
 * loads the child extension first (`-e subagent-done.ts`); both orders are
 * tested, because nothing else fixes the order.
 */
function spawningChild(env: NodeJS.ProcessEnv, order: LoadOrder) {
	const main = new ExtensionRecorder();
	const child = new ExtensionRecorder();
	registerSubagentStatusTool(main.api, () => true, env);
	installMessageReceiver(child.api, env, { pollIntervalMs: 20 });

	const loaded = order === "child first" ? [child, main] : [main, child];

	return {
		/** One emit whose handlers in the first-loaded extension run, then `between`, then the second's. */
		async emitAround(event: InputEvent, ctx: ExtensionContext, between: () => Promise<void>) {
			loaded[0].emit(event, ctx);
			await between();
			loaded[1].emit(event, ctx);
		},
		start(event: SessionStartEvent, ctx: ExtensionContext) {
			for (const extension of loaded) extension.emit(event, ctx);
		},
		input(event: InputEvent, ctx: ExtensionContext) {
			for (const extension of loaded) extension.emit(event, ctx);
		},
		shutdown(event: SessionShutdownEvent, ctx: ExtensionContext) {
			for (const extension of loaded) extension.emit(event, ctx);
		},
	};
}

async function deliver(inbox: string, body: string): Promise<string> {
	const letter: Letter = {
		id: createLetterId(),
		kind: "note",
		body,
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: PARENT_INBOX, name: "root", agent: "", cwd: "/repo" },
	};

	writeLetter(inbox, letter);
	const deadline = Date.now() + WAIT_LIMIT_MS;

	for (;;) {
		const receipt = takeReceipt(inbox, letter.id);

		if (receipt) return receipt.verdict === "dropped" ? receipt.detail : receipt.verdict;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${letter.id}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

void describe("one task scope for observation; letters count nothing per task (ADR 0006, Flow control)", () => {
	for (const order of LOAD_ORDERS) {
		void it(`keeps the observation spend of a no-session spawning child across a reload, a new task resets it, and its letters count nothing (${order})`, async () => {
			// A no-session child: Pi's session manager has no file, and the launch still names a session path for the inbox.
			const sessionFile = join(createTestDir(), "child.jsonl");
			const env = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX };
			const ctx = extensionContext({ mode: "tui", cwd: "/repo", isIdle: () => true });
			const inbox = inboxPathForSession(sessionFile);
			const first = spawningChild(env, order);
			first.start({ type: "session_start", reason: "startup" }, ctx);
			first.input({ type: "input", text: "the task", source: "interactive" }, ctx);

			for (let index = 0; index < 8; index += 1) {
				// oxlint-disable-next-line no-await-in-loop
				assert.equal(await deliver(inbox, `Step ${index}`), "accepted");
			}

			chargeObservationBytes(OBSERVATION_TASK_BYTES);
			first.shutdown({ type: "session_shutdown", reason: "reload" }, ctx);

			const reloaded = spawningChild(env, order);
			reloaded.start({ type: "session_start", reason: "reload" }, ctx);

			try {
				assert.equal(await deliver(inbox, "after the reload"), "accepted", "the ninth letter of the task is accepted");
				assert.equal(remainingObservationBytes(), 0, "the observation spend survives");
				const stored = readTaskBudgetSidecar(sessionFile);
				assert.equal(stored.kind, "ok");

				if (stored.kind === "ok") {
					assert.equal(stored.budget.observationBytes, OBSERVATION_TASK_BYTES, "the store holds the observation spend");
				}

				reloaded.input({ type: "input", text: "the next task", source: "interactive" }, ctx);
				assert.equal(await deliver(inbox, "in the next task"), "accepted");
				assert.equal(remainingObservationBytes(), OBSERVATION_TASK_BYTES, "a new task resets the observation spend");
			} finally {
				reloaded.shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
			}
		});
	}
});

// Fable's review: every top-level session got a sidecar on its first prompt, even one that never launched a subagent.
void describe("the task budget file exists only once something was spent", () => {
	void it("writes no file for new task input alone, writes it at the first charge, and a new task removes it", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const env = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX };
		const ctx = extensionContext({ mode: "tui", cwd: "/repo", isIdle: () => true });
		const child = spawningChild(env, "child first");
		child.start({ type: "session_start", reason: "startup" }, ctx);

		try {
			child.input({ type: "input", text: "the task", source: "interactive" }, ctx);
			assert.equal(existsSync(getTaskBudgetSidecarPath(sessionFile)), false, "a reset alone writes nothing");

			chargeObservationBytes(10);
			assert.equal(readTaskBudgetSidecar(sessionFile).kind, "ok", "the first charge writes it");

			child.input({ type: "input", text: "the next task", source: "interactive" }, ctx);
			assert.equal(existsSync(getTaskBudgetSidecarPath(sessionFile)), false, "a new task removes the old spend");
			assert.equal(remainingObservationBytes(), OBSERVATION_TASK_BYTES);
		} finally {
			child.shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});
});
