import type { BackgroundJob } from "../../jobs/background-jobs.ts";
import { describeStoppedCalls, type StoppedCall } from "../../messaging/run-interrupt.ts";
import { commandPreview } from "../../text/command-preview.ts";
import { formatElapsed } from "../../text/elapsed-format.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../tools/tool-names.ts";
import { type LimitMessage, limitMessage } from "./limit-message.ts";

const MS_PER_SECOND = 1000;

const COMMAND_CHARS = 160;

export const WAKE_UPS_BEFORE_STOP = 3;

export interface IdleFacts {
	limitMs: number;
	execCommand: boolean;
	// WARNING: false in a pane that stays open for a person: the runtime never wakes it about a job, so no text may announce that.
	wakesForJobs: boolean;
}

export interface MovedCommand {
	command: string;
	// WARNING: undefined for a command that still prints: only its output alone no longer counts as activity.
	silentMs: number | undefined;
	ranMs: number;
	jobId: string;
	logPath: string;
	nested: boolean;
	timeLimitMs: number | undefined;
}

export interface UnmovedCommand {
	command: string;
	reason: string;
}

export interface QuietJob {
	job: BackgroundJob;
	silentMs: number;
	silent: boolean;
	counts: boolean;
	wakeUp: number;
	stopped: boolean;
}

function duration(ms: number) {
	return formatElapsed(ms / MS_PER_SECOND);
}

function command(text: string) {
	return commandPreview(text, COMMAND_CHARS);
}

function lookOrStop(jobId: string, execCommand: boolean, stopped = false) {
	const look = `${EXEC_COMMAND_TOOL_NAME}({ action: "status", id: "${jobId}" })`;

	if (stopped) return execCommand ? `To look at its log: ${look}.` : undefined;

	return execCommand
		? `To look at it: ${look}. To end it: action "stop".`
		: "You have no tool to look at it or to stop it; its log is a file you can read.";
}

function countLine(wakeUp: number, timeLimitMs: number | undefined, { execCommand, wakesForJobs }: IdleFacts) {
	const ownLimit = timeLimitMs === undefined ? undefined : `Its own time limit of ${duration(timeLimitMs)} ends it`;

	if (!wakesForJobs) {
		return `This session stays open for a person, so the runtime does not wake you about it again and does not stop it.${ownLimit ? ` ${ownLimit}.` : ""}`;
	}

	if (ownLimit) return `This is wake-up ${wakeUp} about it. ${ownLimit}, not the runtime.`;
	const count = `This is wake-up ${wakeUp} of ${WAKE_UPS_BEFORE_STOP} about it`;

	return execCommand
		? `${count}: at the third without output, the runtime stops it.`
		: `${count}: at the third, the runtime stops it, also when it still prints.`;
}

const ONLY_OUTPUT = "nothing else happened, and output alone does not count as activity for ever";

function movedLines(moved: MovedCommand, facts: IdleFacts) {
	const what =
		moved.silentMs === undefined
			? `Your bash command ran for ${duration(moved.ranMs)} and still prints, but ${ONLY_OUTPUT}`
			: `Your bash command gave no output for ${duration(moved.silentMs)}`;

	return [
		`${what}: ${command(moved.command)}`,
		`The runtime moved it to background job ${moved.jobId}, where it still runs. Its exit status and the end of its log arrive later as a message by themselves.`,
		...(moved.nested
			? [
					"The call failed in the script that made it, so the script's later steps did not run unless it caught that error.",
				]
			: []),
		`${lookOrStop(moved.jobId, facts.execCommand)} Log: ${moved.logPath}`,
		countLine(1, moved.timeLimitMs, facts),
	];
}

function head(limitMs: number) {
	return `Idle limit: ${duration(limitMs)} passed without activity.`;
}

export function movedMessage(moved: readonly MovedCommand[], facts: IdleFacts) {
	const [only] = moved;

	const headline =
		moved.length === 1 && only
			? `command moved to the background after ${duration(only.ranMs)}`
			: `${moved.length} commands moved to the background`;

	return limitMessage([head(facts.limitMs), ...moved.flatMap((each) => movedLines(each, facts))].join("\n"), {
		limit: "idle",
		headline,
		commands: moved.map((each) => command(each.command)),
	});
}

export function stoppedCallMessage(
	stopped: readonly StoppedCall[],
	silentMs: number | undefined,
	unmoved: readonly UnmovedCommand[],
	moved: readonly MovedCommand[],
	facts: IdleFacts,
) {
	const names = [...new Set(stopped.map((call) => call.name))].join(", ");

	const why =
		silentMs === undefined
			? `Your running calls still gave output, but ${ONLY_OUTPUT}`
			: `Nothing came from your running calls for ${duration(silentMs)}`;

	const lines = [
		head(facts.limitMs),
		`${why}, so the runtime stopped them: ${describeStoppedCalls(stopped)}.`,
		...unmoved.map(
			(each) => `This command could not move to the background (${each.reason}): ${command(each.command)}`,
		),
		"Calls that ran beside them ended too, and later steps of a stopped script did not run. What they already changed stays.",
		"The count of three wake-ups ends with a stopped call: a new call starts its own.",
		...moved.flatMap((each) => movedLines(each, facts)),
	];

	return limitMessage(lines.join("\n"), {
		limit: "idle",
		headline:
			silentMs === undefined
				? `${names} stopped: only output, no other activity`
				: `${names} stopped after ${duration(silentMs)} of silence`,
		commands: unmoved.map((each) => command(each.command)),
	});
}

export function silentRequestMessage(silentMs: number, wakeUp: number, facts: IdleFacts) {
	const count =
		wakeUp < WAKE_UPS_BEFORE_STOP
			? `This is wake-up ${wakeUp} of ${WAKE_UPS_BEFORE_STOP} about silent model requests in a row.`
			: `This is silent model request ${wakeUp} in a row. Until one completes, your parent gets no sign of life from you and can stop this run.`;

	return limitMessage(
		[
			head(facts.limitMs),
			`Your model request gave nothing for ${duration(silentMs)}, so the runtime cancelled it. No tool call was running. Go on where you were.`,
			count,
		].join("\n"),
		{ limit: "idle", headline: `model request cancelled after ${duration(silentMs)} of silence`, commands: [] },
	);
}

export interface Standstill {
	compacting: boolean;
	lastedMs: number;
	cameBack: boolean;
}

export function stillnessMessage({ compacting, lastedMs, cameBack }: Standstill, facts: IdleFacts) {
	const lasted = duration(lastedMs);

	const what = compacting
		? `Pi's summary of your conversation did not finish within ${lasted}, so the runtime cancelled it. Your conversation is unchanged.`
		: `In this session, neither a tool call nor a model request ran for ${lasted}: Pi paused before it repeated a failed request, or an extension was busy. The runtime cancelled that.`;

	return limitMessage(
		[
			head(facts.limitMs),
			`${what} Go on where you were.`,
			...(cameBack
				? ["Until a model request completes, your parent gets no sign of life from you and can stop this run."]
				: []),
		].join("\n"),
		{
			limit: "idle",
			headline: `${compacting ? "compaction" : "standstill"} cancelled after ${lasted}`,
			commands: [],
		},
	);
}

function jobLines(quiet: QuietJob, facts: IdleFacts) {
	const { job, silentMs, silent, counts, wakeUp, stopped } = quiet;
	const title = job.title === undefined ? "" : ` (${job.title})`;
	const state = silent ? `no output for ${duration(silentMs)}` : `last output ${duration(silentMs)} ago`;
	const lines = [`Job ${job.id}${title}, ${state}: ${command(job.command)}`];

	if (stopped) {
		lines.push(
			`The runtime stops it now: this is wake-up ${wakeUp} of ${WAKE_UPS_BEFORE_STOP} about it${silent ? " without output" : " and you have no tool to stop it"}, and it has no time limit of its own.`,
		);
	} else {
		lines.push(
			counts
				? `It still runs${silent ? "" : " and prints"}. ${countLine(wakeUp, job.timeLimitMs, facts)}`
				: "It still runs and prints, so this wake-up does not count towards a stop.",
		);
	}

	const look = lookOrStop(job.id, facts.execCommand, stopped);

	lines.push(`${look === undefined ? "" : `${look} `}Log: ${job.logPath}`);

	return lines;
}

export function jobsMessage(jobs: readonly QuietJob[], facts: IdleFacts) {
	const stopped = jobs.filter((each) => each.stopped).length;
	const count = `${jobs.length} background ${jobs.length === 1 ? "job" : "jobs"}`;

	return limitMessage(
		[
			head(facts.limitMs),
			`Your run is finished except for ${count}. The exit message of a job arrives by itself, so waiting on is fine when it should take this long.`,
			...jobs.flatMap((each) => jobLines(each, facts)),
		].join("\n"),
		{
			limit: "idle",
			headline:
				stopped > 0 ? `${stopped} of ${count} stopped after ${WAKE_UPS_BEFORE_STOP} wake-ups` : `waiting for ${count}`,
			commands: jobs.map((each) => command(each.job.command)),
		},
	);
}

export interface WholeRunFacts {
	now: number;
	startedAt: number;
	reportAt: number;
	endAt: number;
}

function clockTime(at: number) {
	return new Date(at).toISOString();
}

export function warningMessage({ now, startedAt, reportAt, endAt }: WholeRunFacts) {
	return limitMessage(
		[
			`Time limit: ${duration(now - startedAt)} of this run's ${duration(endAt - startedAt)} are used. Nothing was stopped, and every tool still works.`,
			`The report phase starts in ${duration(reportAt - now)}, at ${clockTime(reportAt)}. Then the runtime stops your running calls, background jobs and subagents, refuses further tool calls, and asks for your final report.`,
			"Save or commit what must not be lost before that.",
		].join("\n"),
		{ limit: "warning", headline: `report phase starts in ${duration(reportAt - now)}`, commands: [] },
	);
}

export interface StoppedWork {
	calls: readonly StoppedCall[];
	jobs: readonly BackgroundJob[];
	subagents: readonly string[];
}

export function reportRequest(
	{ now, startedAt, endAt }: WholeRunFacts,
	{ calls, jobs, subagents }: StoppedWork,
	openQuestion: string | undefined,
) {
	const stopped = [
		...(calls.length > 0 ? [`your running calls (${describeStoppedCalls(calls)})`] : []),
		...jobs.map((job) => `background job ${job.id} (${command(job.command)})`),
		...subagents.map((name) => `subagent ${name}`),
	];

	return limitMessage(
		[
			`Time limit: the report phase of this run started after ${duration(now - startedAt)}. The run ends at ${clockTime(endAt)} at the latest.`,
			...(stopped.length > 0 ? [`The runtime stopped ${stopped.join("; ")}.`] : []),
			"Tool calls are refused from now on. Write your final report now: what is done, what is not, and where the work is. This session ends after it.",
			...(openQuestion === undefined
				? []
				: [
						`Your question to your parent got no answer, and none can arrive any more. Put it into the report: ${openQuestion}`,
					]),
		].join("\n"),
		{
			limit: "report",
			headline: "tools are off, the final report is due",
			commands: jobs.map((job) => command(job.command)),
		},
	) satisfies LimitMessage;
}
