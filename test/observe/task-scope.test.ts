import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
	ExtensionContext,
	InputEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/messaging/message-receiver.ts";
import {
	ATTENTION_ALERTS_PER_TASK,
	chargeAttentionAlert,
	remainingAttentionAlerts,
} from "../../src/observe/observation-ledger.ts";
import {
	createLetterId,
	inboxPathForSession,
	type Letter,
	takeReceipt,
	writeLetter,
} from "../../src/messaging/inbox.ts";
import { getTaskBudgetSidecarPath, readTaskBudgetSidecar } from "../../src/observe/task-budget-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/observe/subagent-status-tool.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";

const PARENT_INBOX = "/sessions/parent.jsonl.inbox";

const WAIT_LIMIT_MS = 3000;

type LoadOrder = "child first" | "main first";

const LOAD_ORDERS: LoadOrder[] = ["child first", "main first"];

function spawningChild(env: NodeJS.ProcessEnv, order: LoadOrder) {
	const main = new ExtensionRecorder();
	const child = new ExtensionRecorder();
	registerSubagentStatusTool(main.api, () => true, env);
	installMessageReceiver(child.api, env, { pollIntervalMs: 20 });

	const loaded = order === "child first" ? [child, main] : [main, child];

	return {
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

async function deliver(inbox: string, body: string) {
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
		// oxlint-disable-next-line no-await-in-loop
		await delay(5);
	}
}

void describe("one task scope for observation; letters count nothing per task (ADR 0006, Flow control)", () => {
	for (const order of LOAD_ORDERS) {
		void it(`keeps the attention alert count of a no-session spawning child across a reload, a new task resets it, and its letters count nothing (${order})`, async () => {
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

			for (let index = 0; index < ATTENTION_ALERTS_PER_TASK; index += 1) chargeAttentionAlert();
			first.shutdown({ type: "session_shutdown", reason: "reload" }, ctx);

			const reloaded = spawningChild(env, order);
			reloaded.start({ type: "session_start", reason: "reload" }, ctx);

			try {
				assert.equal(await deliver(inbox, "after the reload"), "accepted", "the ninth letter of the task is accepted");
				assert.equal(remainingAttentionAlerts(), 0, "the alert count survives");
				const stored = readTaskBudgetSidecar(sessionFile);
				assert.equal(stored.kind, "ok");

				if (stored.kind === "ok") {
					assert.equal(stored.budget.attentionAlerts, ATTENTION_ALERTS_PER_TASK, "the store holds the alert count");
				}

				reloaded.input({ type: "input", text: "the next task", source: "interactive" }, ctx);
				assert.equal(await deliver(inbox, "in the next task"), "accepted");
				assert.equal(remainingAttentionAlerts(), ATTENTION_ALERTS_PER_TASK, "a new task resets the alert count");
			} finally {
				reloaded.shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
			}
		});
	}
});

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

			chargeAttentionAlert();
			assert.equal(readTaskBudgetSidecar(sessionFile).kind, "ok", "the first charge writes it");

			child.input({ type: "input", text: "the next task", source: "interactive" }, ctx);
			assert.equal(existsSync(getTaskBudgetSidecarPath(sessionFile)), false, "a new task removes the old spend");
			assert.equal(remainingAttentionAlerts(), ATTENTION_ALERTS_PER_TASK);
		} finally {
			child.shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});
});
