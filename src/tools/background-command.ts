import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { getProjectArtifactsDir, resolveSessionArtifactPath } from "../artifact-storage.ts";
import { formatBinaryBytes, LOG_SIZE_LIMIT_BYTES, readLogTail } from "../runtime/background-job-log.ts";
import { JOB_LOG_FOLDER, protectedJobLogs, pruneJobLogs } from "../runtime/background-job-log-retention.ts";
import { jobRecordsDir, removeJobRecord, writeJobRecord } from "../runtime/background-job-records.ts";
import {
	type BackgroundJob,
	findJob,
	type JobState,
	type Leftovers,
	listJobs,
	refreshLeftovers,
	STOP_ESCALATION_MS,
	startJob,
	stopJob,
	stopLeftovers,
} from "../runtime/background-jobs.ts";
import { formatElapsed } from "../runtime/elapsed-format.ts";
import { installJobWidget } from "../runtime/job-widget.ts";
import { parentMessageSink } from "../runtime/parent-delivery.ts";
import { readProcessStart } from "../runtime/process-group-liveness.ts";
import { startThroughReplacedBash } from "./replaced-bash-jobs.ts";
import { registerSessionBash } from "./session-bash.ts";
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
 * Jobs end with the session: `stopBackgroundJobsAtSessionEnd`
 * (`background-jobs-session-end.ts`) runs from the extension's real-exit
 * shutdown path (`src/subagents.ts`), not on a /reload, and from a child's
 * forced exit after a "needs input" outcome (`question-outcome.ts`), and
 * sends no exit message for the jobs it stops. A crash of the session
 * stops nothing: each job's crash record (`background-job-records.ts`) lets
 * the sweep at the next session start find it. The agent list tells a
 * parent whose children can ask when to use the tool
 * (`src/agents/agent-list.ts`).
 *
 * The exit message names what the command left running in its process
 * group (its leftovers), and `stop` of an ended job stops them; the log is
 * cut at `LOG_SIZE_LIMIT_BYTES` (the message says so), and the end of a job
 * prunes the project's old job logs (`background-job-log-retention.ts`).
 *
 * A start runs as this session's bash call (ADR 0008, `session-bash.ts`): the session's tool_call handlers (a
 * permission gate) see it and may block it, a session without bash refuses it, and a bash another extension
 * replaced runs it itself (`replaced-bash-jobs.ts`, an adopted job with less process control). Its guidance names the
 * uses a job serves (ADR 0008): a long command while another agent can message the session or while the model does other
 * work, a command the model acts on while it runs, and a wake-up; bash and a wait otherwise. It is a hint that an explicit
 * request for a job overrides. A codemode script receives the start's structured result, never its text, so the
 * description carries the guidance and the start text repeats it for direct calls.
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

/** What the exit message's details say (the live benchmark reads `exitCode`). */
interface ExitDetails {
	id: string;
	state: JobState;
	exitCode: number | null | undefined;
	logPath: string;
	logCuts?: number;
	leftovers?: Leftovers;
}

const JobStateSchema = Type.Union([
	Type.Literal("running"),
	Type.Literal("exited"),
	Type.Literal("stopped"),
	Type.Literal("timed-out"),
	Type.Literal("failed"),
	Type.Literal("stopping"),
]);

/** The structured result codemode scripts receive; the model reads the text. */
const OutputSchema = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("stop")]),
	id: Type.Optional(Type.String()),
	state: Type.Optional(JobStateSchema),
	exit_code: Type.Optional(
		Type.Union([Type.Number(), Type.Null()], { description: "null when a signal ended the command" }),
	),
	pid: Type.Optional(Type.Number({ description: "The job's process group, when this session spawned it" })),
	log_path: Type.Optional(Type.String()),
	elapsed_seconds: Type.Optional(Type.Number()),
	log_tail: Type.Optional(Type.String({ description: "status of one job: the last lines of its log" })),
	jobs: Type.Optional(
		Type.Array(
			Type.Object({ id: Type.String(), state: JobStateSchema, command: Type.String(), elapsed_seconds: Type.Number() }),
			{ description: "status without an id: every job of this session" },
		),
	),
});

type StructuredResult = Static<typeof OutputSchema>;

function textResult(
	text: string,
	details: BackgroundCommandDetails,
	structured: StructuredResult,
): AgentToolResult<BackgroundCommandDetails> {
	return { content: [{ type: "text", text }], details, structuredContent: structured };
}

function elapsedSeconds(job: BackgroundJob): number {
	return Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / MS_PER_SECOND);
}

/** A job's structured state; absent facts stay absent. */
function jobFacts(
	action: StructuredResult["action"],
	job: BackgroundJob,
	extra: Partial<StructuredResult> = {},
): StructuredResult {
	const facts: StructuredResult = {
		action,
		id: job.id,
		state: job.state,
		log_path: job.logPath,
		elapsed_seconds: elapsedSeconds(job),
	};

	if (job.exitCode !== undefined) facts.exit_code = job.exitCode;

	if (job.pid !== undefined) facts.pid = job.pid;

	return { ...facts, ...extra };
}

/** What a start says to the model. */
function startedText(job: BackgroundJob): string {
	const process = job.pid === undefined ? "" : ` (pid ${job.pid})`;

	return (
		`Started job ${job.id}${process}: ${job.command}. Log: ${job.logPath}. ` +
		"When it ends, its exit status and the end of its log arrive as a message by themselves and start your next turn if you are idle: keep working, or end your turn. Use action status only for a job that seems stuck." +
		(job.recordError === undefined
			? ""
			: ` Warning: ${job.recordError}; a crash of this session would not find the job.`)
	);
}

/** The job a background start's bash call spawned, once it has. */
interface SpawnedJob {
	job?: BackgroundJob;
}

/** The text blocks of a tool result. */
function resultText(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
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

/** "cut 3 times at 64 MiB": the log lost its earlier output at the size limit. */
function cutText(job: BackgroundJob): string {
	if (job.logCuts === 0) return "";

	return `; cut ${job.logCuts === 1 ? "once" : `${job.logCuts} times`} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)}`;
}

function logExcerpt(job: BackgroundJob, lines: number): string {
	const tail = readLogTail(job.logPath, lines);

	if (tail.lines.length === 0) return `Log: ${job.logPath} (empty${cutText(job)})`;
	const count = `last ${tail.lines.length} ${tail.lines.length === 1 ? "line" : "lines"}`;

	return `Log: ${job.logPath} (${count}${tail.more ? "; the log has more" : ""}${cutText(job)}):\n${tail.lines.join("\n")}`;
}

function pidList(pids: number[]): string {
	return `${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")}`;
}

/** What an ended job left running in its group, and what to do about it; empty when nothing is known to run there. */
function leftoversText(job: BackgroundJob): string {
	if (job.leftovers === undefined) return "";

	if (job.leftovers.kind === "unconfirmed") {
		return ` Its process group (pgid ${job.pid}) still exists; ps could not confirm whether processes remain, so nothing was signaled.`;
	}

	const count = job.leftovers.members.length;

	return (
		` Its process group still holds ${count} running ${count === 1 ? "process" : "processes"} the command left behind ` +
		`(${pidList(job.leftovers.members.map((member) => member.pid))}); stop ${count === 1 ? "it" : "them"} with ` +
		`background_command stop ${job.id}, or by hand.`
	);
}

/**
 * Prune the project's old job logs at a job's end (`background-job-log-retention.ts`); the sweep at a session start is
 * the other time. The ending job's own log stays whatever its age: its tail is read right after. Returns what went
 * wrong, as a sentence for the exit message: housekeeping never breaks a job's end.
 */
function pruneAtJobEnd(job: BackgroundJob): string {
	try {
		const keep = protectedJobLogs(job.cwd);

		keep.add(job.logPath);
		pruneJobLogs(getProjectArtifactsDir(job.cwd), Date.now(), { keep });

		return "";
	} catch (error) {
		return ` The prune of the project's old job logs failed: ${error instanceof Error ? error.message : String(error)}.`;
	}
}

/**
 * This process, with its birth as `ps` sees it now: what a later session's sweep compares its listing with. Read at
 * every start, together with the job's own start, so a clock step after that moment shifts both the same way.
 */
async function ownerBirth(): Promise<{ pid: number; startedAt: number } | { error: string }> {
	try {
		return { pid: process.pid, startedAt: await readProcessStart(process.pid) };
	} catch (error) {
		// One line: a failed `ps` names its command and ends with a line break.
		const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

		return { error: `this process's start could not be read: ${reason}` };
	}
}

/** This process's birth as an own job's crash record names it, or why it could not be read. */
type OwnerBirth = Awaited<ReturnType<typeof ownerBirth>>;

export function registerBackgroundCommandTool(pi: ExtensionAPI, shouldRegister: (name: string) => boolean): void {
	if (!shouldRegister(BACKGROUND_COMMAND_TOOL_NAME)) return;
	const sink = parentMessageSink(pi);
	// Pi's built-in bash, re-registered so that a start runs as this session's bash call (ADR 0008).
	const sessionBash = registerSessionBash(pi);

	installJobWidget(pi);
	/** The time limits of the jobs this evaluation started, for their exit messages. */
	const timeouts = new Map<string, number>();

	function report(job: BackgroundJob): void {
		// The session is ending: nobody reads the end of a job it stopped.
		if (job.stoppedBySessionEnd) return;

		const text =
			`Background job ${job.id} ${stateText(job, timeouts.get(job.id))}. Command: ${job.command}.` +
			`${leftoversText(job)}${pruneAtJobEnd(job)} ${logExcerpt(job, DEFAULT_TAIL_LINES)}`;

		const details: ExitDetails = { id: job.id, state: job.state, exitCode: job.exitCode, logPath: job.logPath };

		if (job.logCuts > 0) details.logCuts = job.logCuts;

		if (job.leftovers !== undefined) details.leftovers = job.leftovers;
		timeouts.delete(job.id);
		sink.sendMessage(
			{ customType: "background_command_exit", content: text, display: true, details },
			{ deliverAs: "steer", triggerTurn: true },
		);
	}

	type Params = Static<typeof Params>;

	/**
	 * A job with this process's own process group, crash record and log cap: the bash call that started it ran here.
	 * Undefined when the call was turned away because another extension's bash took effect: that bash runs it then.
	 */
	async function startAsOwnBashCall(
		toolCallId: string,
		request: { command: string; timeout?: number },
		owner: OwnerBirth,
		ctx: ExtensionToolContext,
	): Promise<BackgroundJob | undefined> {
		const sessionId = ctx.sessionManager.getSessionId();
		const { cwd } = ctx;
		const recordsDir = jobRecordsDir(cwd);
		const spawned: SpawnedJob = {};

		const startOwnJob = (command: string) => {
			spawned.job = startJob({
				command,
				cwd,
				timeoutMs: request.timeout === undefined ? undefined : request.timeout * MS_PER_SECOND,
				logPathFor: (id) => resolveSessionArtifactPath(cwd, sessionId, join(JOB_LOG_FOLDER, `${id}.log`)),
				onEnd: report,
				records: {
					write: (started) => {
						if (started.pid === undefined) throw new Error("the job has no process");

						if ("error" in owner) throw new Error(owner.error);
						mkdirSync(recordsDir, { recursive: true });

						return writeJobRecord(recordsDir, {
							version: 1,
							sessionId,
							jobId: started.id,
							command: started.command,
							cwd,
							logPath: started.logPath,
							job: { pid: started.pid, startedAt: started.startedAt },
							owner,
						});
					},
					remove: removeJobRecord,
				},
			});

			return startedText(spawned.job);
		};

		const expectation = sessionBash.expectBackgroundStart(toolCallId, startOwnJob);
		let outcome: Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

		try {
			// The session's tool_call handlers (a permission gate) see this bash call first and may block it. The call
			// keeps the caller's cancellation, so a start cancelled before its job exists starts nothing.
			outcome = await ctx.executeTool("bash", { command: request.command });
		} finally {
			expectation.release();
		}

		if (spawned.job) return spawned.job;

		if (expectation.turnedAway) return undefined;

		throw new Error(`Not started: ${resultText(outcome.result) || "the bash call did not run"}`);
	}

	async function start(toolCallId: string, params: Params, signal: AbortSignal | undefined, ctx: ExtensionToolContext) {
		if (!params.command) throw new Error("Refused: action start needs a command.");

		// The job outlives the call on purpose; a call stopped before the start starts nothing.
		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		// The job runs as this session's bash call: without a callable bash, no shell command runs.
		if (!ctx.tools.some((tool) => tool.name === "bash")) {
			throw new Error("Refused: this session has no bash tool, so background_command cannot run a shell command.");
		}

		const sessionId = ctx.sessionManager.getSessionId();
		// This process's birth, for an own job's crash record: the sweep of a later session tells by it whether this
		// process is gone, not by its pid alone. Read first, so no await of this start separates the check of the bash
		// in effect from the bash call.
		const owner = sessionBash.owned() ? await ownerBirth() : undefined;

		// The lookup yielded: a call stopped meanwhile starts nothing either.
		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		const own =
			owner !== undefined && sessionBash.owned()
				? await startAsOwnBashCall(toolCallId, { command: params.command, timeout: params.timeout }, owner, ctx)
				: undefined;

		// A turned-away call runs again through the bash in effect; a call stopped meanwhile starts nothing.
		if (own === undefined && signal?.aborted) {
			throw new Error("Not started: the call was stopped before the job started.");
		}

		const job =
			own ??
			startThroughReplacedBash(ctx, {
				command: params.command,
				timeoutSeconds: params.timeout,
				logPathFor: (id) => resolveSessionArtifactPath(ctx.cwd, sessionId, join(JOB_LOG_FOLDER, `${id}.log`)),
				onEnd: report,
			});

		if (params.timeout !== undefined) timeouts.set(job.id, params.timeout);
		const structured: StructuredResult = { action: "start", id: job.id, state: "running", log_path: job.logPath };

		if (job.pid !== undefined) structured.pid = job.pid;

		return textResult(
			startedText(job),
			{ action: "start", id: job.id, pid: job.pid, logPath: job.logPath },
			structured,
		);
	}

	pi.registerTool({
		name: BACKGROUND_COMMAND_TOOL_NAME,
		label: "Background Command",
		description:
			"Run a shell command as a background job; the call returns at once. Use it for:\n" +
			"- a command that may run over a minute while another agent can message you (a subagent you launched that still runs, or your parent) or while you do other independent work;\n" +
			"- a command you act on while it runs: one that waits for your input in a GUI, or a server or watcher you probe;\n" +
			"- a wake-up when another process ends.\n" +
			"Otherwise use bash and wait, even for minutes: a job you only wait for adds a turn. When asked for a background job, start one.\n" +
			"A start runs as this session's bash call (its permission rules apply) and logs its output. Its exit status and log tail arrive as a message when it ends; use status only for a job that seems stuck. Jobs end with this session.",
		promptSnippet:
			"Run a command as a background job when it may run over a minute while another agent can message you or you do other independent work, when you act on it while it runs, for a wake-up when another process ends, or when asked for one; otherwise use bash and wait.",
		parameters: Params,
		outputSchema: OutputSchema,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === "start") return start(toolCallId, params, signal, ctx);

			if (params.action === "status") {
				if (params.id === undefined) {
					const jobs = listJobs();

					if (jobs.length === 0) {
						return textResult(
							"No job was started in this session.",
							{ action: "status" },
							{ action: "status", jobs: [] },
						);
					}

					return textResult(
						jobs.map((job) => `${job.id} ${stateText(job, timeouts.get(job.id))}: ${job.command}`).join("\n"),
						{ action: "status", jobs: jobs.map((job) => job.id) },
						{
							action: "status",
							jobs: jobs.map((job) => ({
								id: job.id,
								state: job.state,
								command: job.command,
								elapsed_seconds: elapsedSeconds(job),
							})),
						},
					);
				}

				const job = findJob(params.id);

				if (!job) throw new Error(`No job ${params.id} in this session.`);

				// What the command left behind may have ended since the exit scan: look again.
				if (job.leftovers !== undefined) await refreshLeftovers(job.id);
				const lines = params.tail ?? DEFAULT_TAIL_LINES;

				return textResult(
					`Job ${job.id} ${stateText(job, timeouts.get(job.id))}: ${job.command}.${leftoversText(job)} ` +
						logExcerpt(job, lines),
					{ action: "status", id: job.id, state: job.state },
					jobFacts("status", job, { log_tail: readLogTail(job.logPath, lines).lines.join("\n") }),
				);
			}

			if (params.id === undefined) throw new Error("Refused: action stop needs the id of a running job.");
			const job = findJob(params.id);

			if (!job) throw new Error(`No job ${params.id} in this session.`);

			if (job.state !== "running") {
				const ended = { action: "stop" as const, id: job.id, state: job.state };
				const facts = jobFacts("stop", job);

				if (job.leftovers === undefined) {
					return textResult(`Job ${job.id} already ended (${stateText(job, timeouts.get(job.id))}).`, ended, facts);
				}

				const outcome = await stopLeftovers(job.id);

				if (outcome === "signaled" && job.leftovers?.kind === "processes") {
					const count = job.leftovers.members.length;

					return textResult(
						`Stopping the ${count} ${count === 1 ? "process" : "processes"} job ${job.id} left behind ` +
							`(${pidList(job.leftovers.members.map((member) => member.pid))}): SIGTERM now, SIGKILL after ` +
							`${STOP_ESCALATION_MS / MS_PER_SECOND} s. No exit message follows; a status shows when ${count === 1 ? "it is" : "they are"} gone.`,
						ended,
						facts,
					);
				}

				if (outcome === "unconfirmed") {
					return textResult(
						`Job ${job.id} already ended; ps could not confirm what its process group (pgid ${job.pid}) still holds, so nothing was signaled.`,
						ended,
						facts,
					);
				}

				return textResult(`Job ${job.id} already ended, and what it left behind is gone.`, ended, facts);
			}

			stopJob(job.id);
			const stopping = { action: "stop" as const, id: job.id, state: "stopping" as const };
			const facts = jobFacts("stop", job, { state: "stopping" });

			// The command exited a moment ago and its group is being read: the stop reaches what it left behind, by identity.
			if (job.exitCode !== undefined) {
				return textResult(
					`The command of job ${job.id} has already exited; what it left running in its process group is stopped once the group has been read, through the processes it names. Its exit message follows.`,
					stopping,
					facts,
				);
			}

			// A job that runs through another extension's bash has no process group here: its bash call is aborted.
			if (job.pid === undefined) {
				return textResult(
					`Stopping job ${job.id}: its bash call is aborted. Its exit message follows.`,
					stopping,
					facts,
				);
			}

			return textResult(
				`Stopping job ${job.id}: SIGTERM now, SIGKILL after ${STOP_ESCALATION_MS / MS_PER_SECOND} s. Its exit message follows.`,
				stopping,
				facts,
			);
		},
	});
}
