import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AgentToolResult, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/messaging/message-receiver.ts";
import { readReceiptState } from "../../src/messaging/receipt-state.ts";
import {
	inboxPathForSession,
	type Letter,
	type Receipt,
	takeMoveReceipt,
	takeReceipt,
	writeLetter,
} from "../../src/messaging/inbox.ts";
import { createTestDir } from "./index.ts";
import { letter, PARENT_INBOX } from "./message-receiver-harness.ts";
import { type ModelScript, type MovableBashOptions, movableBashSession } from "./movable-bash-session.ts";
import { recordChildState } from "./recorded-child-state.ts";

const POLL_MS = 20;

function stallTool(dir: () => string) {
	const factory: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "stall",
			label: "Stall",
			description: "Waits until released.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: (_id, _params, signal) =>
				new Promise<AgentToolResult<undefined>>((resolve) => {
					const end = () => {
						clearInterval(poll);
						resolve({ content: [{ type: "text", text: "stall ended" }], details: undefined });
					};

					const poll = setInterval(() => {
						if (existsSync(join(dir(), "stall-go"))) end();
					}, POLL_MS);

					signal?.addEventListener("abort", end, { once: true });
				}),
		});
		pi.on("session_start", () => pi.setActiveTools([...new Set([...pi.getActiveTools(), "stall"])]));
	};

	return factory;
}

// WARNING: `recordState` installs the child's state recorder on the receiver's extension, as the child extension does: a move's target names the invocation nonce that file records.
export async function backgroundLetterChild(
	t: TestContext,
	script: ModelScript,
	options: MovableBashOptions & { recordState?: boolean } = {},
) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const inbox = inboxPathForSession(sessionFile);
	let passes = 0;
	let dir = "";
	let changed: (() => void) | undefined;

	const env: NodeJS.ProcessEnv = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX,
		PI_SUBAGENT_PARENT_AGENT: "",
	};

	const receiver: ExtensionFactory = (pi) => {
		if (options.recordState === true) recordChildState(pi, sessionFile);
		installMessageReceiver(pi, env, {
			pollIntervalMs: POLL_MS,
			onPass: () => {
				passes += 1;
				changed?.();
			},
		});
	};

	const h = await movableBashSession(t, script, {
		...options,
		extra: [stallTool(() => dir), receiver, ...(options.extra ?? [])],
	});

	dir = h.dir;
	changed = h.changed;

	return {
		...h,
		inbox,
		sessionFile,
		send(overrides: Partial<Letter>) {
			const sent = letter({ kind: "background", ...overrides });

			writeLetter(inbox, sent);

			return sent;
		},
		async sendMove(body: string, origin?: Letter["origin"]) {
			const [call] = await h.running();

			if (!call) throw new Error("Cannot send a move without a running call.");
			await h.until(() => Date.now() > call.startedAt);

			return this.send({ body, origin });
		},
		async receipt(id: string) {
			let receipt: Receipt | undefined;

			await h.until(() => (receipt = takeReceipt(inbox, id)) !== undefined);

			if (!receipt) throw new Error(`no receipt for ${id}`);

			return receipt;
		},
		async notMoved(id: string) {
			const receipt = await this.receipt(id);
			const state = readReceiptState(receipt.detail);

			if (state.kind !== "not-moved") throw new Error(`not a nothing-moved receipt: ${receipt.detail}`);

			return { reason: state.reason, delivery: state.delivery };
		},
		async moveReceipt(id: string) {
			let moved: ReturnType<typeof takeMoveReceipt>;

			await h.until(() => (moved = takeMoveReceipt(inbox, id)) !== undefined);

			if (!moved) throw new Error(`no move receipt for ${id}`);

			return moved;
		},
		async passes(count: number) {
			const target = passes + count;

			await h.until(() => passes >= target);
		},
		letterMessages() {
			return h.customMessages("subagent_message");
		},
	};
}
