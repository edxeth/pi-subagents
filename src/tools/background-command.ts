import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { resolveSessionArtifactPath } from "../artifact-storage.ts";
import {
	type BackgroundJob,
	findJob,
	type JobState,
	listJobs,
	readLogTail,
	STOP_ESCALATION_MS,
	startJob,
	stopAllJobs,
	stopJob,
} from "../runtime/background-jobs.ts";
import { formatElapsed } from "../runtime/elapsed-format.ts";
import { parentMessageSink } from "../runtime/parent-delivery.ts";
import { BACKGROUND_COMMAND_TOOL_NAME } from "./tool-names.ts";

/**
 * `background_command` (ADR 0007): a parent runs a long shell command in the
 * background so its tool calls stay short. Pi delivers a steer only after the
 * whole tool batch returns (ADR 0006, "Delivery by receiver state"), so a
 * parent inside a long `bash` call cannot read a child's question until the
 * call returns; the child waits in `subagent_wait_answer` up to its reply
 * deadline. With the command in a job (`src/runtime/background-jobs.ts`),
 * the start call returns at once, the question is delivered at that boundary,
 * and the job's exit status and the end of its log arrive later as a message
 * through the route of a child's result (`parent-delivery.ts`): a steer that
 * starts a turn when the session is idle, kept across a /reload, and recorded
 * once after a stopped run when Escape cleared Pi's queues. A `pi -p` parent's
 * run stays open while a job runs (`durable-turn.ts`).
 *
 * Jobs end with the session: `stopBackgroundJobsAtSessionEnd` runs from the
 * extension's real-exit shutdown path (`src/subagents.ts`), not on a /reload,
 * and sends no exit message for the jobs it stops. The agent list tells a
 * parent whose children can ask when to use the tool
 * (`src/agents/agent-list.ts`).
 *
 * Registered with the spawning tools and denied like any tool. Its exposure
 * is Pi's default: a codemode script may start a job too (no turn contract).
 * The orchestrator-mode allowlist leaves it out (a delegation-only parent runs
 * no commands), and the worktree guard checks its command as it checks
 * `bash`'s.
 */

/** Lines of the log the exit message and a status without `tail` show. */
const DEFAULT_TAIL_LINES = 20;

const MAX_TAIL_LINES = 200;

const MS_PER_SECOND = 1000;

const Params = Type.Object(
	{
		action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("stop")], {
			description: "start: run a command in the background. status: a job's state and log. stop: end a running job.",
		}),
		command: Type.Optional(
			Type.String({ description: "start: the shell command, run with bash in the session's working directory." }),
		),
		id: Type.Optional(
			Type.String({
				description: "status or stop: the job id a start returned (j-…). A status without it lists every job.",
			}),
		),
		timeout: Type.Optional(
			Type.Integer({ minimum: 1, description: "start: whole seconds after which the job is stopped. Default: none." }),
		),
		tail: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: MAX_TAIL_LINES,
				description: `status: lines of the log to show, from its end. Default ${DEFAULT_TAIL_LINES}.`,
			}),
		),
	},
	{ additionalProperties: false },
);

/** What a call's result details say, for a reader of the transcript (the live benchmark reads `action` and `id`). */
interface BackgroundCommandDetails {
	action: "start" | "status" | "stop";
	id?: string;
	pid?: number;
	logPath?: string;
	state?: JobState | "stopping";
	/** The ids a status without an id lists. */
	jobs?: string[];
}

function textResult(text: string, details: BackgroundCommandDetails): AgentToolResult<BackgroundCommandDetails> {
	return { content: [{ type: "text", text }], details };
}

function elapsed(job: BackgroundJob): string {
	return formatElapsed(((job.endedAt ?? Date.now()) - job.startedAt) / MS_PER_SECOND);
}

/** The job's state as the status and the exit message say it. */
function stateText(job: BackgroundJob, timeoutSeconds: number | undefined): string {
	if (job.state === "running") return `running for ${elapsed(job)}`;

	if (job.state === "exited") {
		// A signal from outside (an OOM kill, a kill by hand): the shell left no exit code.
		const how = job.exitCode === null ? `ended by ${job.signal}` : `ended: exit ${job.exitCode}`;

		return `${how} after ${elapsed(job)}`;
	}

	if (job.state === "stopped") return `stopped after ${elapsed(job)}`;

	if (job.state === "timed-out") {
		// A job of an evaluation before a /reload has no recorded limit here: its run time is the limit.
		const limit = timeoutSeconds ?? Math.round(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND);

		return `timed out after ${limit} s (its time limit)`;
	}

	return `failed to start: ${job.error}`;
}

function logExcerpt(job: BackgroundJob, lines: number): string {
	const tail = readLogTail(job.logPath, lines);

	if (tail.lines.length === 0) return `Log: ${job.logPath} (empty)`;
	const count = `last ${tail.lines.length} ${tail.lines.length === 1 ? "line" : "lines"}`;

	return `Log: ${job.logPath} (${count}${tail.more ? "; the log has more" : ""}):\n${tail.lines.join("\n")}`;
}

export function registerBackgroundCommandTool(pi: ExtensionAPI, shouldRegister: (name: string) => boolean): void {
	if (!shouldRegister(BACKGROUND_COMMAND_TOOL_NAME)) return;
	const sink = parentMessageSink(pi);
	/** The time limits of the jobs this evaluation started, for their exit messages. */
	const timeouts = new Map<string, number>();

	function report(job: BackgroundJob): void {
		// The session is ending: nobody reads the end of a job it stopped.
		if (job.stoppedBySessionEnd) return;
		const text = `Background job ${job.id} ${stateText(job, timeouts.get(job.id))}. Command: ${job.command}. ${logExcerpt(job, DEFAULT_TAIL_LINES)}`;

		timeouts.delete(job.id);
		sink.sendMessage(
			{
				customType: "background_command_exit",
				content: text,
				display: true,
				details: { id: job.id, state: job.state, exitCode: job.exitCode, logPath: job.logPath },
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
	}

	pi.registerTool({
		name: BACKGROUND_COMMAND_TOOL_NAME,
		label: "Background Command",
		description:
			"Run a shell command in the background so your tool calls stay short and messages from your subagents reach you. " +
			"action start: runs command with its output in a log file and returns a job id at once; when the command ends, its exit status and the end of its log arrive as a message. " +
			"action status: the state and the last tail lines of a job's log (omit id to list all jobs). " +
			"action stop: stops a running job. Jobs end with this session.",
		promptSnippet:
			"Run a command that may take more than a minute in the background; its exit status arrives as a message.",
		parameters: Params,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === "start") {
				if (!params.command) throw new Error("Refused: action start needs a command.");

				// The job outlives the call on purpose; a call stopped before the start starts nothing.
				if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");
				const sessionId = ctx.sessionManager.getSessionId();

				const job = startJob({
					command: params.command,
					cwd: ctx.cwd,
					timeoutMs: params.timeout === undefined ? undefined : params.timeout * MS_PER_SECOND,
					logPathFor: (id) => resolveSessionArtifactPath(ctx.cwd, sessionId, join("background-command", `${id}.log`)),
					onEnd: report,
				});

				if (params.timeout !== undefined) timeouts.set(job.id, params.timeout);

				return textResult(
					`Started job ${job.id} (pid ${job.pid}): ${job.command}. Log: ${job.logPath}. ` +
						"When it ends, its exit status and the end of its log arrive as a message; until then, action status shows the log so far.",
					{ action: "start", id: job.id, pid: job.pid, logPath: job.logPath },
				);
			}

			if (params.action === "status") {
				if (params.id === undefined) {
					const jobs = listJobs();

					if (jobs.length === 0) return textResult("No job was started in this session.", { action: "status" });

					return textResult(
						jobs.map((job) => `${job.id} ${stateText(job, timeouts.get(job.id))}: ${job.command}`).join("\n"),
						{ action: "status", jobs: jobs.map((job) => job.id) },
					);
				}

				const job = findJob(params.id);

				if (!job) throw new Error(`No job ${params.id} in this session.`);

				return textResult(
					`Job ${job.id} ${stateText(job, timeouts.get(job.id))}: ${job.command}. ${logExcerpt(job, params.tail ?? DEFAULT_TAIL_LINES)}`,
					{ action: "status", id: job.id, state: job.state },
				);
			}

			if (params.id === undefined) throw new Error("Refused: action stop needs the id of a running job.");
			const job = findJob(params.id);

			if (!job) throw new Error(`No job ${params.id} in this session.`);

			if (job.state !== "running") {
				return textResult(`Job ${job.id} already ended (${stateText(job, timeouts.get(job.id))}).`, {
					action: "stop",
					id: job.id,
					state: job.state,
				});
			}

			stopJob(job.id);

			return textResult(
				`Stopping job ${job.id}: SIGTERM now, SIGKILL after ${STOP_ESCALATION_MS / MS_PER_SECOND} s. Its exit message follows.`,
				{ action: "stop", id: job.id, state: "stopping" },
			);
		},
	});
}

/** What the session's end says about a job whose process group was not seen stopped. */
export function unprovenStopWarning(job: BackgroundJob): string {
	return `[pi-subagents] background job ${job.id} (process group ${job.pid}) was not seen stopped at the session's end; stop it by hand if it still runs: ${job.command}`;
}

/**
 * The session ends for good (not a /reload): stop every running job and wait
 * for the stops, without exit messages. Pi's print mode exits the process
 * right after the shutdown handlers, so the stops are awaited here. A job
 * whose group may still have a live member after the SIGKILL is named on
 * stderr: nothing else can reach a user at that point.
 */
export async function stopBackgroundJobsAtSessionEnd(
	warn: (message: string) => void = console.warn,
	stop: () => Promise<BackgroundJob[]> = stopAllJobs,
): Promise<void> {
	for (const job of await stop()) warn(unprovenStopWarning(job));
}
