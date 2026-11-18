import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { createLetterId, inboxPathForSession, type Letter } from "../../src/session/inbox.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";
import { extensionContext } from "./extension-context.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { createTestDir } from "./fixture-kit.ts";

export function textOf(content: string | Array<{ type: string; text?: string }>) {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

export const PARENT_INBOX = "/sessions/parent.jsonl.inbox";

export const FAST_POLL_MS = 20;

export const NO_POLL_MS = 60_000;

const WAIT_LIMIT_MS = 3000;

export async function waitFor(condition: () => boolean, what: string) {
	const deadline = Date.now() + WAIT_LIMIT_MS;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await delay(5);
	}
}

export function letter(overrides: Partial<Letter> = {}) {
	const sent: Letter = {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: PARENT_INBOX, name: "root", agent: "", cwd: "/repo" },
		...overrides,
	};

	return sent;
}

interface ReceiverHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	sessionManager: SessionManager;
	sessionFile: string;
	inbox: string;
	setIdle(idle: boolean): void;
	start(): void;
	stop(): void;
}

export function receiverHarness(
	options: {
		mode?: ExtensionContext["mode"];
		pollIntervalMs?: number;
		env?: NodeJS.ProcessEnv;
		messageFrom?: string;
		parentAgent?: string | null;
		persisted?: boolean;
	} = {},
) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const recorder = new ExtensionRecorder();
	let idle = true;
	const mode = options.mode ?? "tui";

	const launchEnv: NodeJS.ProcessEnv = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX };

	if (options.parentAgent !== null) launchEnv.PI_SUBAGENT_PARENT_AGENT = options.parentAgent ?? "";

	if (options.messageFrom !== undefined) launchEnv.PI_SUBAGENT_MESSAGE_FROM = options.messageFrom;
	installMessageReceiver(recorder.api, options.env ?? launchEnv, {
		pollIntervalMs: options.pollIntervalMs ?? FAST_POLL_MS,
	});

	const sessionManager = options.persisted
		? SessionManager.open(sessionFile, dirname(sessionFile), "/repo")
		: SessionManager.inMemory("/repo");

	const loop = new AbortController();

	const ctx = extensionContext({
		mode,
		hasUI: mode === "tui",
		cwd: "/repo",
		isIdle: () => idle,
		liveSignal: () => (idle ? undefined : loop.signal),
		sessionManager,
	});

	const harness: ReceiverHarness = {
		recorder,
		ctx,
		sessionManager,
		sessionFile,
		inbox: inboxPathForSession(sessionFile),
		setIdle: (value) => {
			idle = value;
		},
		start: () => recorder.emit(sessionStartEvent(), ctx),
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};

	return harness;
}

export function recordedEntry(letterId: string) {
	return {
		type: "custom_message",
		id: "e1",
		parentId: null,
		customType: "subagent_message",
		content: "envelope",
		display: true,
		details: { letterId },
	};
}
