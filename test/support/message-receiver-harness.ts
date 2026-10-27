import { join } from "node:path";
import {
	type AgentBeforeSettleEvent,
	type ExtensionContext,
	type SessionBoundaryDraft,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { createLetterId, inboxPathForSession, type Letter } from "../../src/session/inbox.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";
import { extensionContext } from "./extension-context.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { createTestDir, sleep } from "./fixtures.ts";

/**
 * A child's message receiver (`installMessageReceiver`) on an
 * `ExtensionRecorder`, launched the way a launch, resume or wrap-up launches
 * it: with its parent's inbox and its parent's agent in the environment.
 */

/** The text of a custom message's content, which Pi allows as a string or text blocks. */
export function textOf(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

export const PARENT_INBOX = "/sessions/parent.jsonl.inbox";

export const FAST_POLL_MS = 20;

/** Long enough that only the file watcher can claim a letter within a test. */
export const NO_POLL_MS = 60_000;

const WAIT_LIMIT_MS = 3000;

export async function waitFor(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + WAIT_LIMIT_MS;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

/** A letter from the top-level parent at `PARENT_INBOX`. */
export function letter(overrides: Partial<Letter> = {}): Letter {
	return {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: PARENT_INBOX, name: "root", agent: "", cwd: "/repo" },
		...overrides,
	};
}

export interface ReceiverHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	/** The session the context reads; a test appends to it what Pi would record. */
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
		/** The `message-from` rule the launch passed; unset means the variable is absent. */
		messageFrom?: string;
		/**
		 * The parent's agent the launch passed in `PI_SUBAGENT_PARENT_AGENT`: "" (the default) is the top-level
		 * session, null a launch from before the variable existed.
		 */
		parentAgent?: string | null;
		/** Pi reports the session file it was launched with; otherwise the session has no file, as a `no-session` child. */
		persisted?: boolean;
	} = {},
): ReceiverHarness {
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

	const sessionManager = SessionManager.inMemory("/repo");

	if (options.persisted) sessionManager.getSessionFile = () => sessionFile;
	const ctx = extensionContext({ mode, hasUI: mode === "tui", cwd: "/repo", isIdle: () => idle, sessionManager });
	// Pi's agent loop has a live abort signal while the session is busy with a run (`ctx.signal` is a getter in Pi).
	const loop = new AbortController();
	Object.defineProperty(ctx, "signal", { get: () => (idle ? undefined : loop.signal) });

	return {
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
}

/** A boundary event; `entries` holds what earlier handlers at the same boundary drafted. */
export function beforeSettleEvent(entries: SessionBoundaryDraft[] = []): AgentBeforeSettleEvent {
	return {
		type: "agent_before_settle",
		entries,
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
	};
}

/** The entry Pi persists for a delivered letter. */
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
