import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { shortcutLabel } from "../keybindings/extension-keybindings.ts";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { getSpawnWidthConfigError } from "../child-run/spawn-width.ts";
import { isOneShot } from "../messaging/receiver-wake-rule.ts";
import { createSwarmBoard, readBoardProgress, type SwarmPaths } from "./swarm-board.ts";
import { registerSwarmAsks } from "./swarm-continuation.ts";
import { SWARM_ENTRY_TYPE, SWARM_MESSAGE_TYPE } from "../session/swarm-entry-types.ts";
import { claimSwarmFolder } from "./swarm-folder.ts";
import { registerSwarmInstructions } from "./swarm-instructions.ts";
import { readSwarmOnBranch, swarmOffState, swarmOnState } from "./swarm-state.ts";

const USAGE =
	"Usage: /swarm <task> starts a swarm, or adds the task to the active one; /swarm stop stops it; /swarm alone shows this.";

// WARNING: a send that fails before its run starts (no model, no API key) tells an extension nothing, so only a time limit keeps the command from waiting forever.
const PRINT_RUN_START_LIMIT_MS = 10_000;

const STOP_INSTRUCTION =
	"The user stopped the swarm. Start no new tasks for it. Subagents that are still running keep running.";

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

interface SwarmModeOptions {
	environment: Readonly<Record<string, string | undefined>>;
	isOrchestratorMode: () => boolean;
	getRunningChildCount: () => number;
	getRunningJobCount: () => number;
	countEarlierChildren: () => Promise<number>;
}

export function registerSwarmMode(pi: ExtensionAPI, options: SwarmModeOptions) {
	if (isSubagentChildEnvironment(options.environment)) return;

	let active: SwarmPaths | undefined;
	let onRunStart: (() => void) | undefined;
	// WARNING: Pi delivers queued context-only messages before queued steers, so a second start or stop in one busy run would reach the lead out of order.
	let switchQueuedInRun = false;
	const warnedBoardProblems = new Set<string>();
	let warnedEarlierChildren: number | undefined;
	let runCompleted = false;
	const asks = registerSwarmAsks(pi, () => active);
	const instructions = registerSwarmInstructions(pi, () => active);

	function refusesSecondSwitch(ctx: ExtensionCommandContext) {
		if (ctx.isIdle() || !switchQueuedInRun) return false;
		ctx.ui.notify(BUSY_SWITCH_REFUSAL, "error");

		return true;
	}

	function rememberSwitch(ctx: ExtensionCommandContext) {
		if (!ctx.isIdle()) switchQueuedInRun = true;
	}

	function rebuild(ctx: Pick<ExtensionContext, "sessionManager" | "ui">) {
		active = readSwarmOnBranch(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId());
		turnOffWithoutBoard(ctx);
	}

	// WARNING: the board lives in a cache folder, which anyone may clear; a swarm without its board could never finish by itself.
	function turnOffWithoutBoard(ctx: Pick<ExtensionContext, "ui">) {
		if (!active || existsSync(active.boardFile)) return;
		const { boardFile } = active;

		turnOff();
		ctx.ui.notify(`Swarm mode is off: its board ${boardFile} is gone.`, "warning");
	}

	function turnOn(paths: SwarmPaths, sessionId: string) {
		pi.appendEntry(SWARM_ENTRY_TYPE.state, swarmOnState(paths, sessionId));
		active = paths;
	}

	function turnOff() {
		pi.appendEntry(SWARM_ENTRY_TYPE.state, swarmOffState());
		active = undefined;
	}

	async function sendAndHoldInPrintMode(ctx: ExtensionCommandContext, send: () => void) {
		if (!isOneShot(ctx)) {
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
		const claim = await claimSwarmFolder(ctx.cwd, sessionId);

		if (!claim.claimed) {
			ctx.ui.notify(claim.refusal, "error");

			return;
		}

		const paths = createSwarmBoard(claim.folder, task);

		rememberSwitch(ctx);
		turnOn(paths, sessionId);
		ctx.ui.notify(`Swarm mode is on. Board: ${paths.boardFile}`, "info");
		await sendAndHoldInPrintMode(ctx, () => {
			instructions.sendAtStart(ctx, paths);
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
					customType: SWARM_MESSAGE_TYPE.stop,
					content: STOP_INSTRUCTION,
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

			if (active) {
				await sendAndHoldInPrintMode(ctx, () => {
					pi.sendUserMessage(text, TYPED_TASK);
				});

				return;
			}

			if (refusesSecondSwitch(ctx)) return;
			await startSwarm(text, ctx);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		rebuild(ctx);
		instructions.restore(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		rebuild(ctx);
		instructions.restore(ctx);
	});

	pi.on("agent_start", () => {
		runCompleted = false;
		onRunStart?.();
	});

	pi.on("session_compact", (_event, ctx) => {
		instructions.restore(ctx);
	});

	function noteEarlierChildren(ctx: ExtensionContext, count: number) {
		if (warnedEarlierChildren === count) return;
		warnedEarlierChildren = count;
		ctx.ui.notify(
			`${count} subagent(s) of this session that this Pi process did not start still run, so Pi does not ask the lead to go on and keeps the swarm on. When a run of the lead ends after they finish, Pi looks again; /swarm <task> gives the lead work now, /swarm stop ends the swarm.`,
			"warning",
		);
	}

	pi.on("agent_before_settle", (event) => {
		runCompleted = event.outcome === "completed";

		return undefined;
	});

	// WARNING: decided at agent_settled, not agent_before_settle: only there has the lead read every queued report, and an Escape shows as aborted; a boundary draft is committed even when a late Escape suppresses its continuation.
	pi.on("agent_settled", async (event, ctx) => {
		switchQueuedInRun = false;

		turnOffWithoutBoard(ctx);

		if (!active || options.getRunningChildCount() > 0 || options.getRunningJobCount() > 0) return;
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
				asks.askToGoOn(ctx, boardFile, progress.states);
			}

			return;
		}

		turnOff();
		ctx.ui.notify(`The swarm is finished: every row of ${boardFile} is done or dropped. Swarm mode is off.`, "info");
	});
}
