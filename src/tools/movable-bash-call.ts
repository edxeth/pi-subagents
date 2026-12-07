import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	BashToolDetails,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
	currentRunId,
	type MoveOutcome,
	type MoveRequest,
	registerForegroundCall,
} from "../runtime/foreground-bash-calls.ts";
import type { MovedJob } from "./moved-bash-job.ts";

type MoveModule = (typeof import("./moved-bash-job.ts"))["default"];

type BashDetails = BashToolDetails | undefined;

type BashResult = AgentToolResult<BashDetails>;

export interface OpenCall {
	name: string;
	parentId: string | undefined;
}

export interface MovableCallDeps {
	execute: (signal: AbortSignal, onUpdate: AgentToolUpdateCallback<BashDetails> | undefined) => Promise<BashResult>;
	callId: string;
	params: { command: string; timeout?: number };
	signal: AbortSignal | undefined;
	onUpdate: AgentToolUpdateCallback<BashDetails> | undefined;
	ctx: ExtensionToolContext;
	sink: MoveFacts["pi"];
	openCalls: ReadonlyMap<string, OpenCall>;
	execCommandActive: () => boolean;
	loadMove: () => Promise<MoveModule>;
}

type MoveFacts = Parameters<MoveModule["commitMove"]>[0];

type Ending =
	| { kind: "result"; result: BashResult }
	| { kind: "error"; error: Error }
	| { kind: "moved"; text: string; nested: boolean };

function ancestorsOf(callId: string, openCalls: ReadonlyMap<string, OpenCall>) {
	const ancestors = new Set<string>();

	for (let parent = openCalls.get(callId)?.parentId; parent; parent = openCalls.get(parent)?.parentId) {
		ancestors.add(parent);
	}

	return ancestors;
}

function otherOpenCalls(callId: string, openCalls: ReadonlyMap<string, OpenCall>) {
	const ancestors = ancestorsOf(callId, openCalls);

	return [...openCalls.entries()].flatMap(([id, call]) =>
		id !== callId && !ancestors.has(id) && call.parentId === undefined ? [call.name] : [],
	);
}

// WARNING: one owner per command (ADR 0011): the call's own result or error until a move commits, the job after it; the state changes only in synchronous steps.
export async function runMovableCall(deps: MovableCallDeps) {
	const { signal, onUpdate } = deps;
	const startedAt = Date.now();
	const inner = new AbortController();
	const forward = () => inner.abort(signal?.reason);

	if (signal?.aborted) inner.abort(signal.reason);
	else signal?.addEventListener("abort", forward, { once: true });

	let state: "foreground" | "settled" | "moved" = "foreground";
	let latest: BashResult | undefined;
	let job: MovedJob | undefined;
	let moveModule: MoveModule | undefined;
	let release!: (ending: Ending) => void;

	const ending = new Promise<Ending>((resolve) => {
		release = resolve;
	});

	const ownUpdate: AgentToolUpdateCallback<BashDetails> | undefined =
		onUpdate &&
		((partial) => {
			if (state === "moved") {
				job?.show(partial);

				return;
			}

			latest = partial;
			onUpdate(partial);
		});

	const parentId = deps.openCalls.get(deps.callId)?.parentId;
	const nested = parentId !== undefined;
	let unregister: (() => void) | undefined;

	const settle = (end: { result: BashResult } | { error: Error }) => {
		if (state === "moved") {
			job?.settle(end);

			return;
		}

		state = "settled";
		unregister?.();
		release("result" in end ? { kind: "result", result: end.result } : { kind: "error", error: end.error });
	};

	const commit = (request: MoveRequest) => {
		if (state !== "foreground") return { moved: false, reason: "that bash call already ended" } satisfies MoveOutcome;

		if (signal?.aborted || inner.signal.aborted) {
			return { moved: false, reason: "that bash call is being stopped" } satisfies MoveOutcome;
		}

		if (!moveModule) return { moved: false, reason: "the move code is not loaded" } satisfies MoveOutcome;

		const committed = commitWith(moveModule, request, (moved) => {
			state = "moved";
			job = moved;
			signal?.removeEventListener("abort", forward);
		});

		if (!committed.moved) return committed;
		unregister?.();
		release({ kind: "moved", text: committed.text, nested });

		return committed.outcome;
	};

	const commitWith = (module: MoveModule, request: MoveRequest, takeOver: (moved: MovedJob) => void) =>
		module.commitMove({
			pi: deps.sink,
			request,
			callId: deps.callId,
			command: deps.params.command,
			startedAt,
			timeoutSeconds: deps.params.timeout,
			output: module.partialText(latest),
			latestDetails: latest?.details,
			cwd: deps.ctx.cwd,
			sessionId: deps.ctx.sessionManager.getSessionId(),
			execCommand: deps.execCommandActive(),
			nested,
			otherCalls: otherOpenCalls(deps.callId, deps.openCalls),
			abort: () => inner.abort(),
			takeOver,
		});

	const running = deps.execute(inner.signal, ownUpdate);

	running.then(
		(result) => settle({ result }),
		(reason) => settle({ error: reason instanceof Error ? reason : new Error(String(reason)) }),
	);

	if (state === "foreground") {
		unregister = registerForegroundCall(
			{ callId: deps.callId, runId: currentRunId(), command: deps.params.command, startedAt, parentId },
			{
				prepare: async () => {
					moveModule ??= await deps.loadMove();
				},
				commit,
			},
		);
	}

	try {
		const end = await ending;

		if (end.kind === "result") return end.result;

		if (end.kind === "error") throw end.error;

		if (end.nested) throw new Error(end.text);

		return { content: [{ type: "text", text: end.text }], details: undefined } satisfies BashResult;
	} finally {
		unregister?.();
		signal?.removeEventListener("abort", forward);
	}
}
