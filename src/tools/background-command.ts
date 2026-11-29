import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { getProjectArtifactsDir, resolveSessionArtifactPath } from "../artifact-storage.ts";
import { formatBinaryBytes, JOB_LOG_FOLDER, LOG_SIZE_LIMIT_BYTES, readLogTail } from "../runtime/background-job-log.ts";
import { protectedJobLogs, pruneJobLogs } from "../runtime/background-job-log-retention.ts";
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
import { jobLogSession } from "../runtime/job-log-place.ts";
import { parentMessageSink } from "../runtime/parent-delivery.ts";
import { readProcessStart } from "../runtime/process-group-liveness.ts";
import { startThroughReplacedBash } from "./replaced-bash-jobs.ts";
import { registerSessionBash } from "./session-bash.ts";
import { BACKGROUND_COMMAND_TOOL_NAME } from "./tool-names.ts";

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

interface BackgroundCommandDetails {
	action: "start" | "status" | "stop";
	id?: string;
	pid?: number;
	logPath?: string;
	state?: JobState | "stopping";
	jobs?: string[];
}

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

function textResult(text: string, details: BackgroundCommandDetails, structured: StructuredResult) {
	return {
		content: [{ type: "text", text }],
		details,
		structuredContent: structured,
	} satisfies AgentToolResult<BackgroundCommandDetails>;
}

function elapsedSeconds(job: BackgroundJob) {
	return Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / MS_PER_SECOND);
}

function jobFacts(action: StructuredResult["action"], job: BackgroundJob, extra: Partial<StructuredResult> = {}) {
	const facts: StructuredResult = {
		action,
		id: job.id,
		state: job.state,
		log_path: job.logPath,
		elapsed_seconds: elapsedSeconds(job),
	};

	if (job.exitCode !== undefined) facts.exit_code = job.exitCode;

	if (job.pid !== undefined) facts.pid = job.pid;

	return { ...facts, ...extra } satisfies StructuredResult;
}

function startedText(job: BackgroundJob) {
	const process = job.pid === undefined ? "" : ` (pid ${job.pid})`;

	return (
		`Started job ${job.id}${process}: ${job.command}. Log: ${job.logPath}. ` +
		"When it ends, its exit status and the end of its log arrive as a message by themselves and start your next turn if you are idle: keep working, or end your turn. Use action status only for a job that seems stuck." +
		(job.recordError === undefined
			? ""
			: ` Warning: ${job.recordError}; a crash of this session would not find the job.`)
	);
}

interface SpawnedJob {
	job?: BackgroundJob;
}

function resultText(result: { content?: Array<{ type: string; text?: string }> }) {
	return (result.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function elapsed(job: BackgroundJob) {
	return formatElapsed(((job.endedAt ?? Date.now()) - job.startedAt) / MS_PER_SECOND);
}

function stateText(job: BackgroundJob, timeoutSeconds: number | undefined) {
	if (job.state === "running") return `running for ${elapsed(job)}`;

	if (job.state === "exited") {
		const how = job.exitCode === null ? `ended by ${job.signal}` : `ended: exit ${job.exitCode}`;

		return `${how} after ${elapsed(job)}`;
	}

	if (job.state === "stopped") return `stopped after ${elapsed(job)}`;

	if (job.state === "timed-out") {
		const limit = timeoutSeconds ?? Math.round(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND);

		return `timed out after ${limit} s (its time limit)`;
	}

	return `failed to start: ${job.error}`;
}

function cutText(job: BackgroundJob) {
	if (job.logCuts === 0) return "";

	return `; cut ${job.logCuts === 1 ? "once" : `${job.logCuts} times`} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)}`;
}

function logExcerpt(job: BackgroundJob, lines: number) {
	const tail = readLogTail(job.logPath, lines);

	if (tail.lines.length === 0) return `Log: ${job.logPath} (empty${cutText(job)})`;
	const count = `last ${tail.lines.length} ${tail.lines.length === 1 ? "line" : "lines"}`;

	return `Log: ${job.logPath} (${count}${tail.more ? "; the log has more" : ""}${cutText(job)}):\n${tail.lines.join("\n")}`;
}

function pidList(pids: number[]) {
	return `${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")}`;
}

function leftoversText(job: BackgroundJob) {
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

function pruneAtJobEnd(job: BackgroundJob) {
	try {
		const keep = protectedJobLogs(job.cwd);

		keep.add(job.logPath);
		pruneJobLogs(getProjectArtifactsDir(job.cwd), Date.now(), { keep });

		return "";
	} catch (error) {
		return ` The prune of the project's old job logs failed: ${error instanceof Error ? error.message : String(error)}.`;
	}
}

async function ownerBirth() {
	try {
		return { pid: process.pid, startedAt: await readProcessStart(process.pid) };
	} catch (error) {
		const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

		return { error: `this process's start could not be read: ${reason}` };
	}
}

type OwnerBirth = Awaited<ReturnType<typeof ownerBirth>>;

export function registerBackgroundCommandTool(pi: ExtensionAPI, shouldRegister: (name: string) => boolean) {
	if (!shouldRegister(BACKGROUND_COMMAND_TOOL_NAME)) return;
	const sink = parentMessageSink(pi);
	const sessionBash = registerSessionBash(pi);

	installJobWidget(pi);
	const timeouts = new Map<string, number>();

	function report(job: BackgroundJob) {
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

	async function startAsOwnBashCall(
		toolCallId: string,
		request: { command: string; timeout?: number },
		owner: OwnerBirth,
		ctx: ExtensionToolContext,
	) {
		const sessionId = ctx.sessionManager.getSessionId();
		const logSession = jobLogSession(process.env, sessionId);
		const { cwd } = ctx;
		const recordsDir = jobRecordsDir(cwd);
		const spawned: SpawnedJob = {};

		const startOwnJob = (command: string) => {
			spawned.job = startJob({
				command,
				cwd,
				timeoutMs: request.timeout === undefined ? undefined : request.timeout * MS_PER_SECOND,
				logPathFor: (id) => resolveSessionArtifactPath(cwd, logSession, join(JOB_LOG_FOLDER, `${id}.log`)),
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

		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		if (!ctx.tools.some((tool) => tool.name === "bash")) {
			throw new Error("Refused: this session has no bash tool, so background_command cannot run a shell command.");
		}

		const sessionId = ctx.sessionManager.getSessionId();
		// WARNING: read the owner first: no later await may separate the check of the bash in effect from the bash call.
		const owner = sessionBash.owned() ? await ownerBirth() : undefined;

		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		const own =
			owner !== undefined && sessionBash.owned()
				? await startAsOwnBashCall(toolCallId, { command: params.command, timeout: params.timeout }, owner, ctx)
				: undefined;

		if (own === undefined && signal?.aborted) {
			throw new Error("Not started: the call was stopped before the job started.");
		}

		const job =
			own ??
			startThroughReplacedBash(ctx, {
				command: params.command,
				timeoutSeconds: params.timeout,
				logPathFor: (id) =>
					resolveSessionArtifactPath(ctx.cwd, jobLogSession(process.env, sessionId), join(JOB_LOG_FOLDER, `${id}.log`)),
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

			if (job.exitCode !== undefined) {
				return textResult(
					`The command of job ${job.id} has already exited; what it left running in its process group is stopped once the group has been read, through the processes it names. Its exit message follows.`,
					stopping,
					facts,
				);
			}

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
