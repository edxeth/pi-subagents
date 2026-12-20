import { existsSync } from "node:fs";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isSubagentChildEnvironment } from "../runtime/child-environment.ts";
import { getSpawnWidthConfigError, getSpawnWidthLimit } from "../runtime/spawn-width.ts";
import { createSwarmBoard, readBoardProgress } from "./swarm-board.ts";
import {
	hasContinuedBoardState,
	isStaleAsk,
	readContinueDetails,
	SWARM_CONTINUE_STALE_ENTRY_TYPE,
	staleAskNote,
	staleAskRecord,
	staleAskTimestamps,
	swarmContinueMessage,
} from "./swarm-continuation.ts";
import { checkoutHoldingSwarmRoot, swarmRootOf } from "./swarm-folder.ts";
import {
	SWARM_STOP_INSTRUCTION,
	swarmAddition,
	swarmInstructions,
	swarmReminder,
	swarmRestart,
	type SwarmPaths,
} from "./swarm-instructions.ts";
import {
	SWARM_INSTRUCTIONS_MESSAGE_TYPE,
	SWARM_RESTART_MESSAGE_TYPE,
	SWARM_STOP_MESSAGE_TYPE,
} from "./swarm-message-types.ts";
import { readSwarmOnBranch, SWARM_STATE_ENTRY_TYPE, swarmOffState, swarmOnState } from "./swarm-state.ts";
import { shortcutLabel } from "../runtime/extension-keybindings.ts";

const USAGE =
	"Usage: /swarm <task> starts a swarm, or adds the task to the active one; /swarm stop stops it; /swarm alone shows this.";

const PRINT_RUN_START_LIMIT_MS = 10_000;

const TYPED_TASK = { deliverAs: "steer", expandPromptTemplates: true } as const;

function orchestratorRefusal() {
	const key = shortcutLabel("agents.list.toggle");
	const open = key === undefined ? "/subagents" : `/subagents or ${key}`;

	return `/swarm does not run in orchestrator mode: the lead of a swarm reads, writes and runs commands itself, and orchestrator mode takes those tools away. Turn orchestrator mode off (${open}, then Orchestrator), then run /swarm again.`;
}

const NO_SESSION_FILE_REFUSAL =
	"/swarm needs a saved session: the swarm's state lives in the session file. Start pi with a session that is saved (not --no-session), then run /swarm again.";

const BUSY_SWITCH_REFUSAL =
	"/swarm changes nothing now: the lead has not read the last /swarm yet; run the command again when its turn ends.";

export interface SwarmModeOptions {
	environment: Readonly<Record<string, string | undefined>>;
	isOrchestratorMode: () => boolean;
	getRunningChildCount: () => number;
	getRunningJobCount: () => number;
	countEarlierChildren: () => Promise<number>;
}

function holdsSwarmInstructions(messages: readonly { role: string; customType?: string }[]) {
	return messages.some(
		(message) => message.role === "custom" && message.customType === SWARM_INSTRUCTIONS_MESSAGE_TYPE,
	);
}

function readBranch(ctx: Pick<ExtensionContext, "sessionManager">) {
	return ctx.sessionManager.getBranch() satisfies readonly SessionEntry[];
}

function waitsForRunInCommand(ctx: Pick<ExtensionContext, "mode">) {
	return ctx.mode === "print" || ctx.mode === "json";
}

export function registerSwarmMode(pi: ExtensionAPI, options: SwarmModeOptions) {
	if (isSubagentChildEnvironment(options.environment)) return;

	let active: SwarmPaths | undefined;
	let onRunStart: (() => void) | undefined;
	// WARNING: Pi queues a message sent during a run outside the projection until the turn ends; this remembers instructions queued and not yet in the projection, until the run settles.
	let instructionsSent = false;
	// WARNING: Pi delivers queued context-only messages before queued steers, so a second start or stop in one busy run would reach the lead out of order.
	let switchQueuedInRun = false;
	const warnedBoardProblems = new Set<string>();
	let warnedStalledBoard: string | undefined;
	let warnedEarlierChildren: number | undefined;
	let queuedAsk: string | undefined;
	let runCompleted = false;

	function refusesSecondSwitch(ctx: ExtensionCommandContext) {
		if (ctx.isIdle() || !switchQueuedInRun) return false;
		ctx.ui.notify(BUSY_SWITCH_REFUSAL, "error");

		return true;
	}

	function rememberSwitch(ctx: ExtensionCommandContext) {
		if (!ctx.isIdle()) switchQueuedInRun = true;
	}

	function rulesInConversation(ctx: Pick<ExtensionContext, "sessionManager">) {
		return instructionsSent || holdsSwarmInstructions(ctx.sessionManager.buildSessionProjection().messages);
	}

	function rebuild(ctx: Pick<ExtensionContext, "sessionManager" | "ui">) {
		active = readSwarmOnBranch(readBranch(ctx), ctx.sessionManager.getSessionId());
		turnOffWithoutBoard(ctx);
	}

	// WARNING: the board lives in a cache folder, which anyone may clear; a swarm without its board could never finish by itself.
	function turnOffWithoutBoard(ctx: Pick<ExtensionContext, "ui">) {
		if (!active || existsSync(active.boardFile)) return false;
		const { boardFile } = active;

		turnOff();
		ctx.ui.notify(`Swarm mode is off: its board ${boardFile} is gone.`, "warning");

		return true;
	}

	function restoreInstructions(ctx: Pick<ExtensionContext, "sessionManager">) {
		instructionsSent = false;

		if (!active || getSpawnWidthConfigError() !== undefined || rulesInConversation(ctx)) return;

		// WARNING: triggerTurn false: an idle session stores the reminder without a run, a streaming one appends it after the turn.
		pi.sendMessage(
			{
				customType: SWARM_INSTRUCTIONS_MESSAGE_TYPE,
				content: swarmReminder(getSpawnWidthLimit(), active),
				display: false,
				details: { ...active, reminder: true },
			},
			{ triggerTurn: false },
		);
		instructionsSent = true;
	}

	function turnOn(paths: SwarmPaths, sessionId: string) {
		pi.appendEntry(SWARM_STATE_ENTRY_TYPE, swarmOnState(paths, sessionId));
		active = paths;
	}

	function turnOff() {
		pi.appendEntry(SWARM_STATE_ENTRY_TYPE, swarmOffState());
		active = undefined;
	}

	async function sendAndHoldInPrintMode(ctx: ExtensionCommandContext, send: () => void) {
		if (!waitsForRunInCommand(ctx)) {
			send();

			return;
		}

		let timer: NodeJS.Timeout | undefined;

		const started = new Promise<boolean>((resolve) => {
			onRunStart = () => resolve(true);
			timer = setTimeout(() => resolve(false), PRINT_RUN_START_LIMIT_MS);
			timer.unref();
		});

		try {
			send();

			// WARNING: print mode ends the process once the command returns, so the run the command starts must end first.
			if (await started) await ctx.waitForIdle();
		} finally {
			clearTimeout(timer);
			onRunStart = undefined;
		}
	}

	async function startSwarm(task: string, ctx: ExtensionCommandContext) {
		const sessionFile = ctx.sessionManager.getSessionFile();

		if (!sessionFile) {
			ctx.ui.notify(NO_SESSION_FILE_REFUSAL, "error");

			return;
		}

		const sessionId = ctx.sessionManager.getSessionId();
		const swarmRoot = swarmRootOf(ctx.cwd, sessionId);
		let checkout: string | undefined;

		try {
			checkout = await checkoutHoldingSwarmRoot(swarmRoot, ctx.cwd);
		} catch (error) {
			ctx.ui.notify(
				`/swarm cannot tell whether ${swarmRoot} is inside a checkout of this repository, so it keeps no board there: ${error instanceof Error ? error.message : String(error)}. Fix that, then run /swarm again.`,
				"error",
			);

			return;
		}

		if (checkout !== undefined) {
			ctx.ui.notify(
				`/swarm cannot keep its board in ${swarmRoot}: that folder is inside ${checkout}, a checkout of this repository, and a worktree child would use its own copy of that folder. Set PI_SUBAGENT_CACHE_DIR to a folder outside every checkout of the repository, then run /swarm again.`,
				"error",
			);

			return;
		}

		const paths = createSwarmBoard(swarmRoot, task);
		const limit = getSpawnWidthLimit();
		const restart = rulesInConversation(ctx);

		rememberSwitch(ctx);
		turnOn(paths, sessionId);
		ctx.ui.notify(`Swarm mode is on. Board: ${paths.boardFile}`, "info");
		await sendAndHoldInPrintMode(ctx, () => {
			// WARNING: triggerTurn false, never a steer: Pi steers one message per turn, so a busy lead would read the instructions in a turn without the task. Held until the turn ends, they land just before the steered task.
			pi.sendMessage(
				{
					customType: restart ? SWARM_RESTART_MESSAGE_TYPE : SWARM_INSTRUCTIONS_MESSAGE_TYPE,
					content: restart ? swarmRestart(limit, paths) : swarmInstructions(limit, paths),
					display: false,
					details: { ...paths, limit },
				},
				{ triggerTurn: false },
			);
			instructionsSent = true;
			pi.sendUserMessage(task, TYPED_TASK);
		});
	}

	async function stopSwarm(ctx: ExtensionCommandContext) {
		if (!active) {
			ctx.ui.notify("No swarm is active.", "info");

			return;
		}

		if (refusesSecondSwitch(ctx)) return;
		const { boardFile } = active;

		rememberSwitch(ctx);
		turnOff();
		ctx.ui.notify(`Swarm mode is off. Running subagents keep running. Board: ${boardFile}`, "info");
		await sendAndHoldInPrintMode(ctx, () => {
			pi.sendMessage(
				{
					customType: SWARM_STOP_MESSAGE_TYPE,
					content: SWARM_STOP_INSTRUCTION,
					display: false,
					details: { boardFile },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		});
	}

	function showStatus(ctx: ExtensionCommandContext) {
		const state = active ? `A swarm is active. Board: ${active.boardFile}` : "No swarm is active.";

		ctx.ui.notify(`${state}\n${USAGE}`, "info");
	}

	pi.registerCommand("swarm", {
		description: "Lead the task as a swarm of parallel subagents: /swarm <task>, /swarm stop, /swarm",
		handler: async (args, ctx) => {
			const text = args.trim();

			turnOffWithoutBoard(ctx);

			if (text === "") {
				showStatus(ctx);

				return;
			}

			if (text === "stop") {
				await stopSwarm(ctx);

				return;
			}

			if (options.isOrchestratorMode()) {
				ctx.ui.notify(orchestratorRefusal(), "error");

				return;
			}

			const widthError = getSpawnWidthConfigError();

			if (widthError !== undefined) {
				ctx.ui.notify(`/swarm cannot start: ${widthError}`, "error");

				return;
			}

			const current = active;

			if (current) {
				await sendAndHoldInPrintMode(ctx, () => {
					pi.sendUserMessage(swarmAddition(current.boardFile, text), TYPED_TASK);
				});

				return;
			}

			if (refusesSecondSwitch(ctx)) return;
			await startSwarm(text, ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		queuedAsk = undefined;
		rebuild(ctx);
		restoreInstructions(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		rebuild(ctx);
		restoreInstructions(ctx);
	});

	pi.on("agent_start", () => {
		onRunStart?.();
	});

	pi.on("session_compact", (_event, ctx) => {
		restoreInstructions(ctx);
	});

	// WARNING: a queued ask can reach the lead after a report finished the board, after /swarm stop or after a /tree move to another swarm, also inside a run another message started; it is judged once, at the first request that carries it unanswered, and a stale one gets a note right after it in every request.
	function judgeUnansweredAsks(
		messages: readonly { role: string; customType?: string; details?: unknown; timestamp?: number }[],
		stale: Set<number>,
	) {
		const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");

		for (const message of messages.slice(lastAnswer + 1)) {
			const sent = message.role === "custom" ? readContinueDetails(message) : undefined;

			if (!sent) continue;

			if (queuedAsk === JSON.stringify([sent.boardFile, sent.states])) queuedAsk = undefined;

			if (message.timestamp === undefined || stale.has(message.timestamp)) continue;

			if (active?.boardFile === sent.boardFile && !readBoardProgress(sent.boardFile).finished) continue;
			stale.add(message.timestamp);
			pi.appendEntry(SWARM_CONTINUE_STALE_ENTRY_TYPE, staleAskRecord(message.timestamp));
		}
	}

	// WARNING: a reminder sent while a run streams lands only after the turn; until then each request carries a copy that is not stored.
	pi.on("context", (event, ctx) => {
		const stale = staleAskTimestamps(readBranch(ctx));

		judgeUnansweredAsks(event.messages, stale);

		// WARNING: add, never remove: a removed message can leave a request that ends on the lead's own answer, which providers refuse, and it comes back once the lead answers anything.
		const messages = event.messages.some((message) => isStaleAsk(message, stale))
			? event.messages.flatMap((message) =>
					isStaleAsk(message, stale) ? [message, staleAskNote(message.timestamp)] : [message],
				)
			: event.messages;

		if (!active || getSpawnWidthConfigError() !== undefined || holdsSwarmInstructions(messages)) {
			return messages === event.messages ? undefined : { messages };
		}

		return {
			messages: [
				...messages,
				{
					role: "custom" as const,
					customType: SWARM_INSTRUCTIONS_MESSAGE_TYPE,
					content: swarmReminder(getSpawnWidthLimit(), active),
					display: false,
					timestamp: Date.now(),
				},
			],
		};
	});

	// WARNING: decided at agent_settled, not agent_before_settle: only there has the lead read every queued report, and an Escape shows as aborted; a boundary draft is committed even when a late Escape suppresses its continuation.
	function askLeadToGoOn(ctx: ExtensionContext, boardFile: string, states: readonly string[]) {
		const ask = JSON.stringify([boardFile, states]);

		// WARNING: Pi delivers the message only after the runs queued before it in the same settle, and such a run can settle on the same board first; the first request that carries the message clears this.
		if (queuedAsk === ask) return;

		if (hasContinuedBoardState(readBranch(ctx), boardFile, states)) {
			const stalled = JSON.stringify([boardFile, states]);

			if (warnedStalledBoard !== stalled) {
				warnedStalledBoard = stalled;
				ctx.ui.notify(
					`The swarm board ${boardFile} is not finished, and the lead stopped again on a board state Pi already asked it to go on from. Swarm mode stays on: /swarm <task> gives it more work, /swarm stop ends it.`,
					"warning",
				);
			}

			return;
		}

		queuedAsk = ask;
		pi.sendMessage(swarmContinueMessage(boardFile, states), { triggerTurn: true });
	}

	function noteEarlierChildren(ctx: ExtensionContext, count: number) {
		if (warnedEarlierChildren === count) return;
		warnedEarlierChildren = count;
		ctx.ui.notify(
			`${count} subagent(s) of this session that this Pi process did not start still run, so Pi does not ask the lead to go on and keeps the swarm on. When a run of the lead ends after they finish, Pi looks again; /swarm <task> gives the lead work now, /swarm stop ends the swarm.`,
			"warning",
		);
	}

	pi.on("agent_start", () => {
		runCompleted = false;
	});

	pi.on("agent_before_settle", (event) => {
		runCompleted = event.outcome === "completed";

		return undefined;
	});

	pi.on("agent_settled", async (event, ctx) => {
		instructionsSent = false;
		switchQueuedInRun = false;

		if (turnOffWithoutBoard(ctx) || !active || options.getRunningChildCount() > 0 || options.getRunningJobCount() > 0)
			return;
		const swarm = active;
		const earlierChildren = await options.countEarlierChildren();

		// WARNING: Pi reports idle before it awaits settle handlers, so a /tree move or a session switch can replace the swarm during the ps read.
		if (active !== swarm) return;

		if (earlierChildren > 0) {
			noteEarlierChildren(ctx, earlierChildren);

			return;
		}

		warnedEarlierChildren = undefined;
		const { boardFile } = active;
		const progress = readBoardProgress(boardFile);

		if (!progress.parsed) {
			const key = JSON.stringify([boardFile, progress.reason]);

			if (warnedBoardProblems.has(key)) return;
			warnedBoardProblems.add(key);
			ctx.ui.notify(
				`Cannot read swarm board ${boardFile}: ${progress.reason}. Swarm mode stays on. Fix the board so Pi can check for completion or ask the lead to continue.`,
				"warning",
			);

			return;
		}

		if (!progress.finished) {
			if (!event.aborted && runCompleted && progress.rows > 0 && getSpawnWidthConfigError() === undefined) {
				askLeadToGoOn(ctx, boardFile, progress.states);
			}

			return;
		}

		turnOff();
		ctx.ui.notify(`The swarm is finished: every row of ${boardFile} is done or dropped. Swarm mode is off.`, "info");
	});
}
