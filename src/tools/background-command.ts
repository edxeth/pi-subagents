import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { formatBinaryBytes, LOG_SIZE_LIMIT_BYTES, LOG_TAIL_BYTES, readLogTail } from "../runtime/background-job-log.ts";
import type { LogTail } from "../runtime/background-job-log.ts";
import { pruneAllJobLogs } from "../runtime/background-job-log-retention.ts";
import { jobRecordsDir, removeJobRecord, writeJobRecord } from "../runtime/background-job-records.ts";
import {
	type BackgroundJob,
	findJob,
	type JobShell,
	type JobState,
	type Leftovers,
	listJobs,
	type OperatorCleanup,
	refreshLeftovers,
	STOP_ESCALATION_MS,
	startJob,
	stopJob,
	stopLeftovers,
} from "../runtime/background-jobs.ts";
import { formatElapsed } from "../runtime/elapsed-format.ts";
import { installJobWidget } from "../runtime/job-widget.ts";
import {
	GONE_LOG_REASON,
	jobLogFileName,
	jobLogFolderForJobs,
	startInJobLogFolder,
} from "../runtime/job-log-folders.ts";
import { parentMessageSink } from "../runtime/parent-delivery.ts";
import { readProcessStart } from "../runtime/process-group-liveness.ts";
import { checkedTitle } from "./job-title.ts";
import { cleanupText, leftoversText, named, operatorText, pidList } from "./background-exit-text.ts";
import { startThroughReplacedBash } from "./replaced-bash-jobs.ts";
import { registerSessionBash } from "./session-bash.ts";
import {
	type BackgroundDisplay,
	cleanupDetails,
	endedStopDisplay,
	type ExitDisplay,
	exitDisplay,
	listDisplay,
	startDisplay,
	statusDisplay,
	stoppingDisplay,
} from "./background-command-display.ts";
import { renderBackgroundCall, renderBackgroundResult } from "./background-command-render.ts";
import { terminalShownLine } from "./terminal-log-text.ts";
import { EXEC_COMMAND_TOOL_NAME } from "./tool-names.ts";

const DEFAULT_TAIL_LINES = 20;

const MAX_TAIL_LINES = 200;

const MS_PER_SECOND = 1000;

const Params = Type.Object(
	{
		action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("stop")], {
			description:
				"start: start a command as a background job and return at once, without its output. status: a job's state and log. stop: end a running job.",
		}),
		title: Type.Optional(
			Type.String({
				description:
					"start, required: what runs and what it is for, in 3-8 words of sentence case, not an instruction, at most 80 characters, e.g. Login server for the browser tests. The operator and any agent that observes this session see it.",
			}),
		),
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
	display?: BackgroundDisplay;
}

interface ExitDetails {
	id: string;
	state: JobState;
	exitCode: number | null | undefined;
	logPath: string;
	logCuts?: number;
	leftovers?: Leftovers;
	display?: ExitDisplay;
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
	title: Type.Optional(Type.String()),
	state: Type.Optional(JobStateSchema),
	exit_code: Type.Optional(
		Type.Union([Type.Number(), Type.Null()], { description: "null when a signal ended the command" }),
	),
	pid: Type.Optional(Type.Number({ description: "The job's process group, when this session started it" })),
	log_path: Type.Optional(Type.String()),
	elapsed_seconds: Type.Optional(Type.Number()),
	log_tail: Type.Optional(Type.String({ description: "status of one job: the last lines of its log" })),
	jobs: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String(),
				title: Type.Optional(Type.String()),
				state: JobStateSchema,
				command: Type.String(),
				elapsed_seconds: Type.Number(),
			}),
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

	if (job.title !== undefined) facts.title = job.title;

	if (job.exitCode !== undefined) facts.exit_code = job.exitCode;

	if (job.pid !== undefined) facts.pid = job.pid;

	return { ...facts, ...extra } satisfies StructuredResult;
}

function listedJob(job: BackgroundJob) {
	const entry: NonNullable<StructuredResult["jobs"]>[number] = {
		id: job.id,
		state: job.state,
		command: job.command,
		elapsed_seconds: elapsedSeconds(job),
	};

	if (job.title !== undefined) entry.title = job.title;

	return entry;
}

function startedText(job: BackgroundJob) {
	const process = job.pid === undefined ? "" : ` (pid ${job.pid})`;

	return (
		`Started job ${job.id}${process}. Log: ${job.logPath}. Its exit status and log tail arrive as a message by themselves: keep working, or end your turn.` +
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
		const how = job.exitCode === null ? `ended by ${job.signal}` : `exited ${job.exitCode}`;

		return `${how} after ${elapsed(job)}`;
	}

	if (job.state === "stopped")
		return `${job.operatorStop ? "was stopped by the operator" : "stopped"} after ${elapsed(job)}`;

	if (job.state === "timed-out") {
		const limit = timeoutSeconds ?? Math.round(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND);

		return `timed out at its ${limit} s limit`;
	}

	return `failed to start: ${job.error}`;
}

function cutText(job: BackgroundJob) {
	if (job.logCuts === 0) return "";

	return ` (cut ${job.logCuts === 1 ? "once" : `${job.logCuts} times`} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)})`;
}

function shownLogTail(logPath: string, lines: number) {
	const tail: LogTail = readLogTail(logPath, lines);

	return { ...tail, lines: tail.lines.map(terminalShownLine) } satisfies LogTail;
}

function logExcerpt(job: BackgroundJob, tail: LogTail, pathWhenMore: boolean) {
	if (tail.gone) return `Its log ${job.logPath} is gone: ${GONE_LOG_REASON}.`;

	if (tail.lines.length === 0 && tail.more) {
		const where = pathWhenMore ? job.logPath : "the log";

		return `No complete line in the last ${formatBinaryBytes(LOG_TAIL_BYTES)} of ${where}${cutText(job)}.`;
	}

	if (tail.lines.length === 0) return `The log is empty${cutText(job)}.`;
	const count = `${tail.lines.length} ${tail.lines.length === 1 ? "line" : "lines"}`;

	const head = !tail.more
		? `Whole log${cutText(job)}`
		: pathWhenMore
			? `Last ${count} of ${job.logPath}${cutText(job)}`
			: `Last ${count} of the log${cutText(job)}`;

	return `${head}:\n${tail.lines.join("\n")}`;
}

function pruneAtJobEnd(job: BackgroundJob) {
	try {
		pruneAllJobLogs(Date.now(), [job.logPath]);

		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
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
	if (!shouldRegister(EXEC_COMMAND_TOOL_NAME)) return;
	const sink = parentMessageSink(pi);
	const sessionBash = registerSessionBash(pi);

	installJobWidget(pi);
	const timeouts = new Map<string, number>();

	function report(job: BackgroundJob) {
		if (job.stoppedBySessionEnd) return;

		const pruneError = pruneAtJobEnd(job);
		const prune = pruneError === undefined ? "" : ` The prune of old job logs failed: ${pruneError}.`;
		const tail = shownLogTail(job.logPath, DEFAULT_TAIL_LINES);
		const timeoutSeconds = timeouts.get(job.id);

		const text =
			`Background job ${named(job)} ${stateText(job, timeoutSeconds)}: ${job.command}.` +
			`${leftoversText(job)}${operatorText(job)}${prune} ${logExcerpt(job, tail, true)}`;

		const details: ExitDetails = { id: job.id, state: job.state, exitCode: job.exitCode, logPath: job.logPath };

		if (job.logCuts > 0) details.logCuts = job.logCuts;

		if (job.leftovers !== undefined) details.leftovers = job.leftovers;
		details.display = exitDisplay(job, { timeoutSeconds, tail, pruneError });
		timeouts.delete(job.id);
		sink.sendMessage(
			{ customType: "background_command_exit", content: text, display: true, details },
			{ deliverAs: "steer", triggerTurn: job.operatorStop?.wake ?? true },
		);
	}

	function reportCleanup(job: BackgroundJob, cleanup: OperatorCleanup) {
		if (job.stoppedBySessionEnd) return;

		const details: ExitDetails = cleanupDetails(job, cleanup);

		sink.sendMessage(
			{ customType: "background_command_exit", content: cleanupText(job, cleanup), display: true, details },
			{ deliverAs: "steer", triggerTurn: job.operatorStop?.wake ?? true },
		);
	}

	type Params = Static<typeof Params>;

	async function startAsOwnBashCall(
		toolCallId: string,
		request: { title: string; command: string; timeout?: number },
		owner: OwnerBirth,
		ctx: ExtensionToolContext,
	) {
		const sessionId = ctx.sessionManager.getSessionId();
		const { cwd } = ctx;
		const recordsDir = jobRecordsDir(cwd);
		const logFolder = jobLogFolderForJobs(sessionId, recordsDir);
		const spawned: SpawnedJob = {};

		const startOwnJob = (command: string, shell: JobShell) => {
			spawned.job = startInJobLogFolder(logFolder, sessionId, recordsDir, (folder) =>
				startJob({
					title: request.title,
					command,
					shell,
					cwd,
					timeoutMs: request.timeout === undefined ? undefined : request.timeout * MS_PER_SECOND,
					logPathFor: (id) => join(folder, jobLogFileName(id)),
					onEnd: report,
					onOperatorCleanup: reportCleanup,
					recordsDir,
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
				}),
			);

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
		const title = checkedTitle(params.title);

		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		if (!ctx.tools.some((tool) => tool.name === "bash")) {
			throw new Error("Refused: this session has no bash tool, so exec_command cannot run a shell command.");
		}

		const sessionId = ctx.sessionManager.getSessionId();
		// WARNING: read the owner first: no later await may separate the check of the bash in effect from the bash call.
		const owner = sessionBash.owned() ? await ownerBirth() : undefined;

		if (signal?.aborted) throw new Error("Not started: the call was stopped before the job started.");

		const own =
			owner !== undefined && sessionBash.owned()
				? await startAsOwnBashCall(toolCallId, { title, command: params.command, timeout: params.timeout }, owner, ctx)
				: undefined;

		if (own === undefined && signal?.aborted) {
			throw new Error("Not started: the call was stopped before the job started.");
		}

		const { command } = params;

		const startReplaced = () => {
			const recordsDir = jobRecordsDir(ctx.cwd);
			const logFolder = jobLogFolderForJobs(sessionId, recordsDir);

			return startInJobLogFolder(logFolder, sessionId, recordsDir, (folder) =>
				startThroughReplacedBash(ctx, {
					title,
					command,
					timeoutSeconds: params.timeout,
					logPathFor: (id) => join(folder, jobLogFileName(id)),
					onEnd: report,
				}),
			);
		};

		const job = own ?? startReplaced();

		if (params.timeout !== undefined) timeouts.set(job.id, params.timeout);

		const structured: StructuredResult = {
			action: "start",
			id: job.id,
			title,
			state: "running",
			log_path: job.logPath,
		};

		if (job.pid !== undefined) structured.pid = job.pid;

		return textResult(
			startedText(job),
			{ action: "start", id: job.id, pid: job.pid, logPath: job.logPath, display: startDisplay(job, Date.now()) },
			structured,
		);
	}

	pi.registerTool({
		name: EXEC_COMMAND_TOOL_NAME,
		label: "Exec Command",
		description:
			"Starts a shell command as a background job and returns at once: it does not wait for the command or its output and does not block your turn. The exit status and the end of the log arrive later by themselves as a message, so keep working or end your turn; do not poll or sleep. For output you need now, use bash. Use exec_command for:\n" +
			"- a command that may run over a minute while another agent can message you (a subagent you launched that still runs, or your parent) or while you do other independent work;\n" +
			"- a command you act on while it runs: one that waits for your input in a GUI, or a server or watcher you probe;\n" +
			"- a wake-up when another process ends.\n" +
			"Otherwise use bash and wait, even for minutes: a job you only wait for adds a turn. When asked for a background job, start one.\n" +
			"A start runs as this session's bash call (its permission rules apply) and logs its output. Use status only for a job that seems stuck. Jobs end with this session.",
		promptSnippet:
			"Start a command as a background job that returns at once, without waiting for its output; its exit status and log tail arrive later as a message. Use it when the command may run over a minute while another agent can message you or you do other independent work, when you act on it while it runs, for a wake-up when another process ends, or when asked for one; otherwise use bash and wait.",
		parameters: Params,
		outputSchema: OutputSchema,
		renderCall: (args, theme, context) => renderBackgroundCall(args, theme, context),
		renderResult: (result, options, theme, context) => renderBackgroundResult(result, options, theme, context),
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === "start") return start(toolCallId, params, signal, ctx);

			if (params.action === "status") {
				if (params.id === undefined) {
					const jobs = listJobs();

					if (jobs.length === 0) {
						return textResult(
							"No job was started in this session.",
							{ action: "status", display: listDisplay([], Date.now()) },
							{ action: "status", jobs: [] },
						);
					}

					return textResult(
						jobs.map((job) => `${named(job)} ${stateText(job, timeouts.get(job.id))}: ${job.command}`).join("\n"),
						{ action: "status", jobs: jobs.map((job) => job.id), display: listDisplay(jobs, Date.now()) },
						{
							action: "status",
							jobs: jobs.map(listedJob),
						},
					);
				}

				const job = findJob(params.id);

				if (!job) throw new Error(`No job ${params.id} in this session.`);

				if (job.leftovers !== undefined) await refreshLeftovers(job.id);
				const tail = shownLogTail(job.logPath, params.tail ?? DEFAULT_TAIL_LINES);

				return textResult(
					`Job ${named(job)} ${stateText(job, timeouts.get(job.id))}.${leftoversText(job)} ` +
						logExcerpt(job, tail, false),
					{ action: "status", id: job.id, state: job.state, display: statusDisplay(job, tail, Date.now()) },
					jobFacts("status", job, { log_tail: tail.lines.join("\n") }),
				);
			}

			if (params.id === undefined) throw new Error("Refused: action stop needs the id of a running job.");
			const job = findJob(params.id);

			if (!job) throw new Error(`No job ${params.id} in this session.`);

			if (job.state !== "running") {
				const base = { action: "stop" as const, id: job.id, state: job.state };
				const facts = jobFacts("stop", job);

				if (job.leftovers === undefined) {
					const ended = { ...base, display: endedStopDisplay(job, undefined, "none", Date.now()) };

					return textResult(`Job ${job.id} ${stateText(job, timeouts.get(job.id))}; nothing to stop.`, ended, facts);
				}

				const seen = job.leftovers;
				const outcome = await stopLeftovers(job.id);
				const ended = { ...base, display: endedStopDisplay(job, job.leftovers ?? seen, outcome, Date.now()) };

				if (outcome === "signaled" && job.leftovers?.kind === "processes") {
					const count = job.leftovers.members.length;

					return textResult(
						`Stopping the ${count} ${count === 1 ? "process" : "processes"} job ${job.id} left behind ` +
							`(${pidList(job.leftovers.members.map((member) => member.pid))}): SIGTERM now, SIGKILL after ` +
							`${STOP_ESCALATION_MS / MS_PER_SECOND} s. No exit message follows.`,
						ended,
						facts,
					);
				}

				if (outcome === "unconfirmed") {
					return textResult(
						`Job ${job.id} already ended; ps could not confirm what its group (pgid ${job.pid}) still holds, so nothing was signaled.`,
						ended,
						facts,
					);
				}

				return textResult(`Job ${job.id} already ended, and what it left behind is gone.`, ended, facts);
			}

			stopJob(job.id);

			const stopping = {
				action: "stop" as const,
				id: job.id,
				state: "stopping" as const,
				display: stoppingDisplay(job, Date.now()),
			};

			const facts = jobFacts("stop", job, { state: "stopping" });

			if (job.exitCode !== undefined) {
				return textResult(
					`The command of job ${job.id} already exited; what it left running in its process group is stopped once the group has been read.`,
					stopping,
					facts,
				);
			}

			if (job.pid === undefined) {
				return textResult(`Stopping job ${job.id}: its bash call is aborted.`, stopping, facts);
			}

			return textResult(
				`Stopping job ${job.id}: SIGTERM now, SIGKILL after ${STOP_ESCALATION_MS / MS_PER_SECOND} s.`,
				stopping,
				facts,
			);
		},
	});
}
