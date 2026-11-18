import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	claimLetter,
	inboxPathForSession,
	listPendingLetters,
	type ReceiptVerdict,
	writeReceipt,
} from "../../src/session/inbox.ts";
import { isJsonObject, type JsonObject, parseJson } from "../../src/session/session-json.ts";
import { assert } from "./node.ts";
import { extensionContext, toolContext } from "./extension-context.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { createTestDir } from "./fixture-kit.ts";
import { subagentDoneExtension } from "./project.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";

/**
 * The real child extension asking its parent a question (ADR 0006,
 * "Questions"), and a parent faked as a receiver: it claims letters and
 * writes receipts. Timers are mocked so a test drives the receipt poll, the
 * shutdown request and the 750 ms forced exit itself; `process.exit` is mocked.
 */

const CHILD_KEYS = [
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_PARENT_INBOX",
	"PI_SUBAGENT_PARENT_PID",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AGENT",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_SURFACE",
	"PI_SUBAGENT_PARENT_AGENT",
	"PI_SUBAGENT_MESSAGE_TO",
	"PI_SUBAGENT_MESSAGE_FROM",
	"PI_SUBAGENT_REPLY_DEADLINE",
	"PI_SUBAGENT_TREE_DIR",
	"PI_SUBAGENT_IDLE_TIMEOUT",
	"PI_SUBAGENT_TIMEOUT_STARTED_AT",
] as const;

export type ChildEnv = Partial<Record<(typeof CHILD_KEYS)[number], string>>;

/** The ADR's forced-exit delay of an ask-and-end question, plus one tick. */
export const PAST_FORCED_EXIT_MS = 751;

export const QUESTION = "Which schema version does the import use: v1 or v2?";

/** A pid that no process has: a process that has already exited. */
export function exitedPid(): string {
	const done = spawnSync(process.execPath, ["-e", ""]);

	return String(done.pid);
}

export interface Child {
	sessionFile: string;
	parentInbox: string;
	recorder: ExtensionRecorder;
	/** The context of the run that asks. */
	ctx: ExtensionContext;
	/** The context's session; a test appends to it what Pi would record. */
	sessionManager: SessionManager;
	ask(params: { to?: string; message?: string; kind?: string }, signal?: AbortSignal): Promise<ToolResult>;
	/** How many times the run asked Pi to shut the session down. */
	shutdowns(): number;
	start(): void;
}

export type ToolResult = { content: Array<{ type: string; text?: string }>; details: unknown; terminate?: boolean };

export function childSessionFile(): string {
	return join(createTestDir(), "scout.jsonl");
}

/** Load the real child extension: a background `pi -p` child (no auto-exit) of a live parent unless `env` says otherwise. */
export function loadChild(
	t: TestContext,
	options: { env?: ChildEnv; sessionFile?: string; parentInbox?: string } = {},
): Child {
	const sessionFile = options.sessionFile ?? childSessionFile();
	const inbox = options.parentInbox ?? inboxPathForSession(join(createTestDir(), "parent.jsonl"));
	const env = options.env ?? {};

	const full: ChildEnv = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: inbox,
		PI_SUBAGENT_PARENT_PID: String(process.pid),
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "worker",
		PI_DENY_TOOLS: "subagent,subagent_resume,subagent_wait,subagent_kill,subagent_status",
		PI_SUBAGENT_PARENT_AGENT: "",
		...env,
	};

	const saved = CHILD_KEYS.map((key) => [key, process.env[key]] as const);

	for (const key of CHILD_KEYS) {
		if (full[key] === undefined) delete process.env[key];
		else process.env[key] = full[key];
	}

	const recorder = new ExtensionRecorder();

	const sessionManager = SessionManager.inMemory();

	// The run is inside Pi's agent loop, which has a live abort signal.
	const ctx = extensionContext({
		mode: "print",
		hasUI: false,
		cwd: "/repo",
		sessionManager,
		isIdle: () => false,
		signal: new AbortController().signal,
	});

	subagentDoneExtension(recorder.api);
	let shutdowns = 0;

	t.after(() => {
		recorder.emit(sessionShutdownEvent(), ctx);

		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	return {
		sessionFile,
		parentInbox: inbox,
		recorder,
		ctx,
		sessionManager,
		ask: async (params, signal) => {
			const tool = recorder.tools.get("subagent_message");
			assert.ok(tool, "the child has subagent_message");

			const result: ToolResult = await tool.execute(
				"call",
				{ to: "parent", message: QUESTION, kind: "question", ...params },
				signal,
				undefined,
				toolContext({
					cwd: "/repo",
					shutdown: () => {
						shutdowns += 1;
					},
				}),
			);

			return result;
		},
		shutdowns: () => shutdowns,
		start: () => recorder.emit(sessionStartEvent(), ctx),
	};
}

/** A parent's receiver, faked: claim every pending letter and answer it with `verdict`. Returns the claimed ids. */
export function answerLetters(inbox: string, verdict: ReceiptVerdict, detail: string): string[] {
	const ids: string[] = [];

	for (const name of listPendingLetters(inbox)) {
		const claimed = claimLetter(inbox, name);

		if (!claimed) continue;
		ids.push(claimed.id);
		writeReceipt(inbox, { id: claimed.id, verdict, detail });
	}

	return ids;
}

/**
 * Settle `pending` while the mocked `setTimeout` (the sender's receipt poll,
 * the shutdown request) advances by `tickMs` per step; `step` plays the
 * parent between steps. Real I/O runs between steps.
 */
/** Enough steps for the 2 s receipt wait at the smallest tick, with room to spare. */
const MAX_DRIVE_STEPS = 5000;

export async function drive<T>(
	t: TestContext,
	pending: Promise<T>,
	step: () => void = () => {},
	tickMs = 10,
): Promise<T> {
	const state = { settled: false };

	const tracked = pending.finally(() => {
		state.settled = true;
	});

	// The caller awaits `tracked` after the loop; a rejection is handled there, not lost.
	tracked.catch(() => {});

	for (let steps = 0; !state.settled && steps < MAX_DRIVE_STEPS; steps += 1) {
		step();
		t.mock.timers.tick(tickMs);
		// Sequential by nature: each step lets real I/O and promise callbacks run before the next tick.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setImmediate(resolve));
	}

	// A pending call that waits on real time the mocked timers cannot reach would otherwise hang the test.
	if (!state.settled) throw new Error(`The call did not settle within ${MAX_DRIVE_STEPS} steps of ${tickMs} ms`);

	return tracked;
}

export function textOf(result: ToolResult): string {
	return result.content.map((block) => block.text ?? "").join("");
}

/** The child's `.exit` sidecar as JSON, or undefined while no outcome is recorded. */
export function sidecar(sessionFile: string): JsonObject | undefined {
	const path = `${sessionFile}.exit`;

	if (!existsSync(path)) return undefined;
	const parsed = parseJson(readFileSync(path, "utf8"));
	assert.ok(isJsonObject(parsed), `the sidecar at ${path} is a JSON object`);

	return parsed;
}

/** Mock process.exit and the timers; returns the exit mock. */
export function mockExit(t: TestContext, apis: Array<"setTimeout" | "setInterval" | "Date"> = ["setTimeout"]) {
	t.mock.timers.enable({ apis });

	return t.mock.method(process, "exit", () => {});
}
