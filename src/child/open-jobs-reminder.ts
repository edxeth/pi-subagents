import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { durableTurnHolding, onDurableHoldStart } from "../child-run/durable-turn.ts";
import { getPublishedRunningSubagentCount } from "../child-run/nested-lifecycle.ts";
import { subscribeRunning } from "../child-run/outstanding-work.ts";
import { type BackgroundJob, runningJobsNotEnding } from "../jobs/background-jobs.ts";
import { parentMessageSink } from "../messaging/parent-delivery.ts";
import { openQuestion } from "../messaging/questions/open-question.ts";
import { steerStartsTurnSoon } from "../messaging/steer-survives-escape.ts";
import { isOneShotMode } from "../session/one-shot-mode.ts";
import { commandPreview } from "../text/command-preview.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../tools/tool-names.ts";
import { reportPhaseStarted } from "./limits/limits-state.ts";

export const OPEN_JOBS_MESSAGE_TYPE = "subagent_open_jobs";

const COMMAND_CHARS = 160;

declare global {
	// WARNING: survives /reload, as the jobs do, so that a job is never named in a second reminder of its own.
	var piSubagentsRemindedJobsV1: WeakSet<BackgroundJob> | undefined;
}

const reminded = (globalThis.piSubagentsRemindedJobsV1 ??= new WeakSet());

function jobLine(job: BackgroundJob) {
	const title = job.title === undefined ? "" : ` (${job.title})`;

	return `- ${job.id}${title}: ${commandPreview(job.command, COMMAND_CHARS)}`;
}

function reminder(jobs: readonly BackgroundJob[]) {
	const count = `${jobs.length} background ${jobs.length === 1 ? "job" : "jobs"}`;

	return {
		customType: OPEN_JOBS_MESSAGE_TYPE,
		content: [
			`You ended your turn, but your run cannot end yet: ${count} of yours still ${jobs.length === 1 ? "runs" : "run"}.`,
			...jobs.map(jobLine),
			`If you no longer need a job, stop it: ${EXEC_COMMAND_TOOL_NAME}({ action: "stop", id: "<job id>" }). Then write your complete final report again, because your parent gets only your last message.`,
			"If you are waiting for a job to end, end your turn again: its exit message wakes you. Do not poll.",
			"The runtime sends this reminder once per job.",
		].join("\n"),
		display: true,
		details: {
			headline: `${count} still running`,
			commands: jobs.map((job) => commandPreview(job.command, COMMAND_CHARS)),
		},
	};
}

export interface OpenJobsReminderDeps {
	// WARNING: false while a person holds the pane: it then stays open anyway.
	closesWhenDone: () => boolean;
}

// WARNING: the model cannot know when its run would end, and the runtime can: this is the moment when only its jobs hold the run open.
export function installOpenJobsReminder(pi: ExtensionAPI, { closesWhenDone }: OpenJobsReminderDeps) {
	const sink = parentMessageSink(pi);
	let ctx: ExtensionContext | undefined;
	let rendererLoaded = false;
	let stopWatches: Array<() => void> = [];

	async function loadRenderer(current: ExtensionContext) {
		if (rendererLoaded || current.mode !== "tui") return;
		rendererLoaded = true;

		try {
			const { registerCommandCard } = await import("./command-card-render.ts");

			registerCommandCard(pi, OPEN_JOBS_MESSAGE_TYPE, () => "Background jobs");
		} catch (error) {
			console.error(
				`[pi-subagents] the renderer of the background job reminder could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	function jobsToName(current: ExtensionContext) {
		const parked = isOneShotMode(current.mode) ? durableTurnHolding() : current.isIdle();

		if (!parked || !closesWhenDone() || reportPhaseStarted() || openQuestion() !== undefined) return [];

		if (getPublishedRunningSubagentCount() > 0 || current.hasPendingMessages() || steerStartsTurnSoon()) return [];

		// WARNING: without the tool the agent cannot stop a job, so the reminder would only cost a turn.
		if (!pi.getActiveTools().includes(EXEC_COMMAND_TOOL_NAME)) return [];
		const jobs = runningJobsNotEnding().filter((job) => job.timeLimitMs === undefined);

		return jobs.some((job) => !reminded.has(job)) ? jobs : [];
	}

	function remind() {
		if (!ctx) return;
		const jobs = jobsToName(ctx);

		if (jobs.length === 0) return;

		for (const job of jobs) reminded.add(job);
		sink.sendMessage(reminder(jobs), { triggerTurn: true, deliverAs: "steer" });
	}

	pi.on("session_start", async (_event, startCtx) => {
		ctx = startCtx;

		for (const stop of stopWatches.splice(0)) stop();
		stopWatches = [
			onDurableHoldStart(remind),
			// WARNING: a subagent leaves the running list just before its report is sent, and one without a report starts no turn: look only after the report could have come.
			subscribeRunning(() => setImmediate(remind)),
		];

		const shown = startCtx.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom_message" && entry.customType === OPEN_JOBS_MESSAGE_TYPE);

		if (shown) await loadRenderer(startCtx);
	});

	pi.on("agent_settled", async (event, settledCtx) => {
		if (event.aborted || isOneShotMode(settledCtx.mode) || jobsToName(settledCtx).length === 0) return;
		await loadRenderer(settledCtx);
		remind();
	});

	pi.on("session_shutdown", () => {
		for (const stop of stopWatches.splice(0)) stop();
		ctx = undefined;
	});
}
