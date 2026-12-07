import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { Mock, TestContext } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	claimLetter,
	inboxPathForSession,
	listPendingLetters,
	type ReceiptVerdict,
	writeReceipt,
} from "../../src/session/inbox.ts";
import { isJsonObject, parseJson } from "../../src/session/session-json.ts";
import { assert } from "./node.ts";
import { extensionContext, toolContext } from "./extension-context.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { createTestDir } from "./fixture-kit.ts";
import { subagentDoneExtension } from "./project.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";

const CHILD_KEYS = [
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_RUN_USAGE_FILE",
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

export const PAST_FORCED_EXIT_MS = 751;

export const QUESTION = "Which schema version does the import use: v1 or v2?";

export function exitedPid() {
	const done = spawnSync(process.execPath, ["-e", ""]);

	return String(done.pid);
}

export interface Child {
	sessionFile: string;
	parentInbox: string;
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	sessionManager: SessionManager;
	ask(params: { to?: string; message?: string; kind?: string }, signal?: AbortSignal): Promise<ToolResult>;
	shutdowns(): number;
	start(): void;
	exit: Mock<(code: number) => void>;
}

export type ToolResult = { content: Array<{ type: string; text?: string }>; details: unknown; terminate?: boolean };

export function childSessionFile() {
	return join(createTestDir(), "scout.jsonl");
}

export function loadChild(
	t: TestContext,
	options: { env?: ChildEnv; sessionFile?: string; parentInbox?: string; exit?: (code: number) => void } = {},
) {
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

	const ctx = extensionContext({
		mode: "print",
		hasUI: false,
		cwd: "/repo",
		sessionManager,
		isIdle: () => false,
		signal: new AbortController().signal,
	});

	const exit = t.mock.fn(options.exit ?? (() => {}));
	subagentDoneExtension(recorder.api, { exit });
	let shutdowns = 0;

	t.after(() => {
		recorder.emit(sessionShutdownEvent(), ctx);

		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const child: Child = {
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
		exit,
	};

	return child;
}

export function answerLetters(inbox: string, verdict: ReceiptVerdict, detail: string) {
	const ids: string[] = [];

	for (const name of listPendingLetters(inbox)) {
		const claimed = claimLetter(inbox, name);

		if (!claimed) continue;
		ids.push(claimed.id);
		writeReceipt(inbox, { id: claimed.id, verdict, detail });
	}

	return ids;
}

const MAX_DRIVE_STEPS = 5000;

export async function drive<T>(t: TestContext, pending: Promise<T>, step: () => void = () => {}, tickMs = 10) {
	const state = { settled: false };

	const tracked = pending.finally(() => {
		state.settled = true;
	});

	tracked.catch(() => {});

	for (let steps = 0; !state.settled && steps < MAX_DRIVE_STEPS; steps += 1) {
		step();
		t.mock.timers.tick(tickMs);
		// oxlint-disable-next-line no-await-in-loop -- each step lets real I/O and promise callbacks run before the next tick
		await new Promise((resolve) => setImmediate(resolve));
	}

	if (!state.settled) throw new Error(`The call did not settle within ${MAX_DRIVE_STEPS} steps of ${tickMs} ms`);

	return tracked;
}

export function textOf(result: ToolResult) {
	return result.content.map((block) => block.text ?? "").join("");
}

export function sidecar(sessionFile: string) {
	const path = `${sessionFile}.exit`;

	if (!existsSync(path)) return undefined;
	const parsed = parseJson(readFileSync(path, "utf8"));
	assert.ok(isJsonObject(parsed), `the sidecar at ${path} is a JSON object`);

	return parsed;
}

export function mockForcedExitTimer(
	t: TestContext,
	apis: Array<"setTimeout" | "setInterval" | "Date"> = ["setTimeout"],
) {
	t.mock.timers.enable({ apis });
}
