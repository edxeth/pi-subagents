import { PI_SUBAGENT_DISABLE_SESSION_BASH, sessionBashOff } from "../../launch-contract/child-launch-env.ts";
import {
	type BashToolOptions,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	getShellConfig,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { listJobs } from "../background-jobs.ts";
import type { JobShell } from "../started-jobs.ts";
import { DISABLE_DURABLE_TURN_ENV, durableTurnEnabled } from "../../child-run/durable-turn.ts";
import {
	noteRunStart,
	reopenBashMoves,
	setBashUnavailable,
	setMoveRefusal,
} from "../../child-state/foreground-bash-calls.ts";
import { isOneShotMode } from "../../session/one-shot-mode.ts";
import { EXIT_MESSAGE_TYPE } from "./exit-message-type.ts";
import { runMovableCall, type OpenCall } from "./movable-bash-call.ts";
import { BASH_TOOL_NAME, isBuiltinTool, startedResult } from "./pi-bash-result.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../tools/tool-names.ts";

export type BackgroundStart = (command: string, shell: JobShell) => string;

export interface BackgroundStartExpectation {
	readonly turnedAway: boolean;
	release(): void;
}

const DISABLED_REASON = `${PI_SUBAGENT_DISABLE_SESSION_BASH}=1 turns off pi-subagents' bash in this session`;

const REPLACED_REASON = "another extension replaced this session's bash";

const NO_BASH_REASON = "this session has no bash tool";

const DURABLE_TURN_OFF_REASON = `this pi -p session has its durable turn turned off (${DISABLE_DURABLE_TURN_ENV}=1), so it would end before a moved command`;

export interface SessionBashOptions {
	exitRendererOnMove?: boolean;
}

export interface SessionBash {
	owned(): boolean;
	expectBackgroundStart(callerId: string, start: BackgroundStart): BackgroundStartExpectation;
}

const TURNED_AWAY =
	"Turned away by pi-subagents: the background start runs this command through the session's bash, which another extension replaced.";

// WARNING: ADR 0008: asked again after every await of a start, so a call stopped meanwhile starts nothing.
export function refuseStoppedStart(signal: AbortSignal | undefined) {
	if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");
}

function callerOf(toolCallId: string) {
	const slash = toolCallId.lastIndexOf("/");

	return slash === -1 ? "" : toolCallId.slice(0, slash);
}

// WARNING: Pi exports neither its shell environment nor its prefixing, so its own bash definition resolves both: its exec receives what it would run and runs nothing.
async function jobShell(
	options: BashToolOptions,
	call: { toolCallId: string; command: string; signal: AbortSignal | undefined; ctx: ExtensionToolContext },
) {
	const config = getShellConfig(options.shellPath);

	if ((config.commandTransport ?? "argv") !== "argv") {
		throw new Error(
			`the shell ${config.shell} takes its command by ${config.commandTransport}, which a background job does not support`,
		);
	}

	let resolved: JobShell | undefined;

	const resolver = createBashToolDefinition(call.ctx.cwd, {
		...options,
		operations: {
			exec: async (command, _cwd, { env }) => {
				resolved = { shell: config.shell, args: config.args, command, env: env ?? process.env };

				return { exitCode: 0 };
			},
		},
	});

	await resolver.execute(call.toolCallId, { command: call.command }, call.signal, undefined, call.ctx);

	if (resolved === undefined) throw new Error(`Pi's bash resolved no command to run for: ${call.command}`);

	return resolved;
}

// WARNING: the renderer loads typebox and pi-tui, so a child loads it only when it holds a job or shows an exit message: after /reload or in a resumed session no move may follow.
function exitMessageCanShow(ctx: ExtensionContext) {
	return (
		listJobs().length > 0 ||
		ctx.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom_message" && entry.customType === EXIT_MESSAGE_TYPE)
	);
}

function moveRefusalFor(mode: string) {
	return isOneShotMode(mode) && !durableTurnEnabled(mode) ? DURABLE_TURN_OFF_REASON : undefined;
}

// WARNING: one call per process (child-exec-command-owner.ts): the registry of movable calls (foreground-bash-calls.ts) is process-wide.
export function registerSessionBash(pi: ExtensionAPI, options: SessionBashOptions = {}) {
	const optedOut = sessionBashOff();
	let ownSource: string | undefined;
	const pendingStarts = new Map<string, { start: BackgroundStart; turnedAway: boolean }>();
	const openCalls = new Map<string, OpenCall>();
	const bashInEffect = () => pi.getAllTools().find((tool) => tool.name === BASH_TOOL_NAME);
	const owned = () => ownSource !== undefined && bashInEffect()?.sourceInfo.path === ownSource;
	let rendererPending = options.exitRendererOnMove === true;

	const registerExitRenderer = async () => {
		if (!rendererPending) return;
		const { registerBackgroundExitRenderer } = await import("./background-exit-render.ts");

		if (rendererPending) registerBackgroundExitRenderer(pi);
		rendererPending = false;
	};

	const loadMoveWithRenderer = async () => {
		const module = await import("./moved-bash-job.ts");

		await registerExitRenderer();

		return module;
	};

	const unavailableReason = () => {
		if (optedOut) return DISABLED_REASON;

		if (!pi.getActiveTools().includes(BASH_TOOL_NAME)) return NO_BASH_REASON;

		return owned() ? undefined : REPLACED_REASON;
	};

	pi.on("session_start", async (_event, ctx) => {
		reopenBashMoves();
		setMoveRefusal(moveRefusalFor(ctx.mode));
		setBashUnavailable(optedOut ? DISABLED_REASON : REPLACED_REASON);

		if (rendererPending && exitMessageCanShow(ctx)) await registerExitRenderer();
	});

	pi.on("agent_start", () => noteRunStart());

	pi.on("tool_execution_start", (event) => {
		openCalls.set(event.toolCallId, { name: event.toolName, parentId: event.parentToolCallId });
	});

	pi.on("tool_execution_end", (event) => {
		openCalls.delete(event.toolCallId);
	});

	pi.on("agent_end", () => openCalls.clear());

	pi.on("tool_call", (event) => {
		if (event.toolName !== BASH_TOOL_NAME) return undefined;
		const pending = pendingStarts.get(callerOf(event.toolCallId));

		if (!pending || owned()) return undefined;
		pending.turnedAway = true;

		return { block: true, reason: TURNED_AWAY };
	});

	pi.on("before_agent_start", (_event, ctx) => {
		registerOwnBash(ctx);
		setBashUnavailable(unavailableReason());
	});

	function registerOwnBash(ctx: { cwd: string }) {
		if (optedOut || ownSource !== undefined || !pi.getActiveTools().includes(BASH_TOOL_NAME)) return;

		if (!isBuiltinTool(bashInEffect())) return;
		const settings = SettingsManager.inMemory(pi.getSettings());

		const shellOptions: BashToolOptions = {
			commandPrefix: settings.getShellCommandPrefix(),
			shellPath: settings.getShellPath(),
		};

		const builtin = createBashToolDefinition(ctx.cwd, shellOptions);

		pi.registerTool({
			...builtin,
			async execute(toolCallId, params, signal, onUpdate, toolCtx) {
				const caller = callerOf(toolCallId);
				const pending = pendingStarts.get(caller);

				if (!pending) {
					return runMovableCall({
						execute: (inner, ownUpdate) => builtin.execute(toolCallId, params, inner, ownUpdate, toolCtx),
						callId: toolCallId,
						params,
						signal,
						onUpdate,
						ctx: toolCtx,
						sink: pi,
						openCalls,
						execCommandActive: () => pi.getActiveTools().includes(EXEC_COMMAND_TOOL_NAME),
						loadMove: loadMoveWithRenderer,
					});
				}

				pendingStarts.delete(caller);
				const shell = await jobShell(shellOptions, { toolCallId, command: params.command, signal, ctx: toolCtx });

				refuseStoppedStart(signal);

				if (!owned()) {
					pending.turnedAway = true;
					throw new Error(TURNED_AWAY);
				}

				return startedResult(pending.start(params.command, shell));
			},
		});
		ownSource = bashInEffect()?.sourceInfo.path;
	}

	return {
		owned,
		expectBackgroundStart(callerId, start) {
			const pending = { start, turnedAway: false };

			pendingStarts.set(callerId, pending);

			return {
				get turnedAway() {
					return pending.turnedAway;
				},
				release: () => {
					if (pendingStarts.get(callerId) === pending) pendingStarts.delete(callerId);
				},
			};
		},
	} satisfies SessionBash;
}
