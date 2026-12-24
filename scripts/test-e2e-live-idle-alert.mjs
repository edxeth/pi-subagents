#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import {
	discoverAndLoadExtensions,
	ExtensionRunner,
	ModelRegistry,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { readChildStateSidecar } from "../src/child-state/child-state-sidecar.ts";
import { createIsolatedModelRuntime } from "../test/support/model-runtime.ts";
import { rendererTheme } from "../test/support/theme.ts";
import {
	agentFrontmatter,
	createChecks,
	extensionSource,
	findTopSession,
	readAgentEvents,
	readSessionMarkers,
	resultText,
	saveEvidence,
	startProcess,
	timeline,
	toolCallNames,
	waitForExit,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { sessionUsage } from "./live-interrupt-checks.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";
import { createRootTeardown } from "./live-test-teardown.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const LIMIT_SECONDS = Number(process.env.PI_SUBAGENT_LIVE_IDLE_LIMIT_SECONDS ?? "60");

const LIMIT_MS = LIMIT_SECONDS * 1000;

// WARNING: the parent polls every 2 s and a busy machine delays model turns; an alert later than this is a finding.
const ALERT_LATE_MS = 30_000;

// WARNING: mirrors IDLE_ALERTS_PER_CALL and the 3x backoff in src/alerts/idle-alerts.ts; change both together.
const ALERT_STEP_FACTORS = [1, 3, 9];

const DECLARED_TIMEOUT_SECONDS = 180;

const DECLARED_SLEEP_SECONDS = 130;

const SILENT_SLEEP_SECONDS = 100;

// WARNING: long enough to pass the first parked-alert step by 40 s, short enough that the second (3x) is not reached.
const PARKED_SLEEP_SECONDS = LIMIT_SECONDS + 40;

const PARKED_JOB_TITLE = "Deploy wait for the project";

const START_LIMIT_MS = 5 * 60_000;

const RESULT_GRACE_MS = 15_000;

const POLL_MS = 1000;

const COORDINATION = new Set(["subagent", "subagent_resume", "subagent_message", "subagent_status", "subagent_kill"]);

const PLANS = {
	"ia-stall-runner": { seconds: 360 },
	"ia-idle-runner": { seconds: 150 },
	"ia-tick-runner": { seconds: 180, every: 20 },
	"ia-quiet-runner": { seconds: 100 },
	"ia-off-runner": { seconds: 100 },
};

const FIXTURE_SOURCE = `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const markers = process.env.PI_SUBAGENT_LIVE_MARKERS;
const agent = process.env.PI_SUBAGENT_AGENT || "root";
const prefix = markers ? join(markers, agent + "." + process.pid) : "";
const PLANS = ${JSON.stringify(PLANS)};

function log(event) {
	appendFileSync(prefix + ".events.jsonl", JSON.stringify({ ...event, at: Date.now() }) + "\\n");
}

export default function (pi) {
	if (!markers || !process.env.PI_SUBAGENT_SESSION) return;
	mkdirSync(markers, { recursive: true });
	const plan = PLANS[agent];

	pi.on("session_start", () => {
		writeFileSync(prefix + ".session.json", JSON.stringify({ agent, pid: process.pid, sessionEnv: process.env.PI_SUBAGENT_SESSION }));
	});

	if (plan) {
		pi.registerTool({
			name: "run_check",
			label: "Run check",
			description: "Runs the project's check suite and returns its result when it is done. It can take several minutes.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute(toolCallId, _params, signal, onUpdate) {
				const startedAt = Date.now();
				const end = startedAt + plan.seconds * 1000;
				let ticks = 0;
				log({ event: "check-start", toolCallId });
				while (Date.now() < end && !signal?.aborted && !existsSync(join(markers, agent + ".release"))) {
					await new Promise((done) => setTimeout(done, 200));
					if (plan.every && Date.now() >= startedAt + (ticks + 1) * plan.every * 1000) {
						ticks += 1;
						onUpdate?.({ content: [{ type: "text", text: "check step " + ticks + ": ok" }], details: {} });
						log({ event: "check-tick", toolCallId, ticks });
					}
				}
				const reason = signal?.aborted ? "aborted" : Date.now() >= end ? "done" : "released";
				log({ event: "check-end", toolCallId, reason, ticks });
				const text = reason === "aborted" ? "Check aborted." : "Check passed: 214 tests, 0 failures.";
				return { content: [{ type: "text", text }], details: {} };
			},
		});
	}

	pi.on("agent_start", () => log({ event: "agent_start" }));
	pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));
	pi.on("tool_execution_start", (event) => log({ event: "tool-start", tool: event.toolName, toolCallId: event.toolCallId }));
	pi.on("tool_execution_end", (event) => log({ event: "tool-end", tool: event.toolName, toolCallId: event.toolCallId }));
	pi.on("session_shutdown", (event) => log({ event: "shutdown", reason: event?.reason ?? null }));
}
`;

const CHECK_BODY =
	"You run the project's check. Call the run_check tool exactly once and wait for it, however long it takes. " +
	"Set no time limit on it: if you call it from a codemode script, leave out timeout_ms. " +
	"When it returns, reply with its result in one line. Do nothing else.";

const SILENT_BASH_BODY =
	"You run the project's slow check. Call the bash tool exactly once with the command " +
	JSON.stringify("sleep " + SILENT_SLEEP_SECONDS + "; echo check passed") +
	". Leave out the bash tool's timeout parameter entirely: do not pass timeout at all. Wait for it, however long it takes. When it returns, reply with its output in one line. Do nothing else.";

const DECLARED_BODY =
	"You run the project's slow check. Call the bash tool exactly once with the command " +
	JSON.stringify("sleep " + DECLARED_SLEEP_SECONDS + "; echo check passed") +
	" and the bash tool's timeout parameter set to " +
	DECLARED_TIMEOUT_SECONDS +
	" (seconds). Wait for it, however long it takes. When it returns, reply with its output in one line. Do nothing else.";

const JOB_TIMEOUT_SECONDS = 3 * 60 * 60;

function parkedBody(timeoutInstruction) {
	return (
		"You start the project's slow deploy wait and hand it off. Call the exec_command tool exactly once with action " +
		JSON.stringify("start") +
		", title " +
		JSON.stringify(PARKED_JOB_TITLE) +
		" and command " +
		JSON.stringify("sleep " + PARKED_SLEEP_SECONDS + "; echo deploy done") +
		". " +
		timeoutInstruction +
		" Then end your turn at once with the one line JOB STARTED, and call no other tool: do not wait for the job and do not check its status. " +
		"When the job's exit message arrives later, reply with its output in one line. If your parent messages you, do what it asks."
	);
}

const PARKED_BODY = parkedBody("Leave out its timeout.");

const AGENTS = {
	"ia-stall-runner": { body: CHECK_BODY, tools: "none" },
	"ia-idle-runner": { body: CHECK_BODY, tools: "none" },
	"ia-tick-runner": { body: CHECK_BODY, tools: "none" },
	"ia-quiet-runner": { body: CHECK_BODY, tools: "none" },
	"ia-off-runner": { body: CHECK_BODY, tools: "none", extra: { "idle-alert": "off" } },
	"ia-timeout-runner": { body: DECLARED_BODY, tools: "bash" },
	"ia-bash-runner": { body: SILENT_BASH_BODY, tools: "bash" },
	"ia-parked-runner": { body: PARKED_BODY, tools: "bash, exec_command" },
	"ia-parked-off-runner": { body: PARKED_BODY, tools: "bash, exec_command", extra: { "idle-alert": "off" } },
};

const registry = [];

function dropInheritedIdentity(env) {
	const keep = /^PI_SUBAGENT_(LIVE_|KEEP_E2E_TMP$|ALLOW_)/;

	for (const key of Object.keys(env)) {
		if (
			(key.startsWith("PI_SUBAGENT_") && !keep.test(key)) ||
			["PI_DENY_TOOLS", "PI_SUBAGENT_CACHE_DIR", "PI_PACKAGE_DIR"].includes(key)
		) {
			delete env[key];
		}
	}
}

function token() {
	return "IA-" + randomBytes(3).toString("hex").toUpperCase();
}

function prepareRoot(ctx) {
	symlinkSync(repoRoot, join(ctx.extensionsDir, "pi-subagents"), "dir");
	writeFileSync(join(ctx.extensionsDir, "idle-alert-fixture.ts"), FIXTURE_SOURCE, "utf8");

	for (const [name, agent] of Object.entries(AGENTS)) {
		writeAgent(
			ctx.agentsDir,
			name,
			agentFrontmatter(ctx, name, "Runs the project's check and reports its result.", {
				tools: agent.tools,
				...agent.extra,
			}),
			agent.body,
		);
	}
}

function scenarioFiles(ctx, name) {
	const files = {
		workDir: join(ctx.tmpRoot, "work", name),
		markers: join(ctx.tmpRoot, "markers", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });

	return files;
}

function parentPrompt(marker, agent, name) {
	return [
		"Run token " + marker + ".",
		"Use the subagent tool to launch agent " +
			JSON.stringify(agent) +
			" with name " +
			JSON.stringify(name) +
			" and the task between the tags below. Then wait for its result and finish with one line: RESULT: <what the subagent reported>.",
		"<task>",
		"Run the project check and report its result in one line.",
		"</task>",
	].join("\n");
}

function childOf(files, agent) {
	const marker = readSessionMarkers(files.markers, agent)[0];
	const file = marker?.sessionEnv;

	return {
		file,
		pids: readSessionMarkers(files.markers, agent).map((entry) => entry.pid),
		entries: file && existsSync(file) ? parseJsonl(file) : [],
		events: readAgentEvents(files.markers, agent),
	};
}

function idleAlertsIn(entries, reasons = ["idle"]) {
	return entries
		.map((entry, index) => ({ entry, index }))
		.filter(
			({ entry }) =>
				entry.type === "custom_message" &&
				entry.customType === "subagent_attention" &&
				reasons.includes(entry.details?.reason),
		)
		.map(({ entry, index }) => ({
			index,
			at: Date.parse(entry.timestamp),
			text: String(entry.content ?? ""),
			details: entry.details,
		}));
}

function assistantCallsAfter(entries, index) {
	return entries.slice(index + 1).flatMap((entry) => {
		if (entry.type !== "message" || entry.message?.role !== "assistant") return [];
		const parts = Array.isArray(entry.message.content) ? entry.message.content : [];

		return parts.flatMap((part) => {
			if (part.type === "toolCall") return [{ call: part.name, args: part.arguments, at: Date.parse(entry.timestamp) }];

			return part.type === "text" && part.text.trim() ? [{ said: part.text.trim().slice(0, 400) }] : [];
		});
	});
}

function reactionOf(steps) {
	const calls = steps.filter((step) => step.call);

	if (calls.some((step) => step.call === "subagent_kill")) return "kill";

	if (calls.some((step) => step.call === "subagent_message" && step.args?.kind === "interrupt")) return "interrupt";

	if (calls.some((step) => step.call === "subagent_message")) return "message";

	if (calls.some((step) => step.call === "subagent_status")) return "status-poll";

	return "wait";
}

function childResult(entries) {
	return entries.findLast((entry) => entry.type === "custom_message" && entry.customType === "subagent_result");
}

function checkNoDeclaredLimit(checks, running) {
	const declared = running.filter((entry) => entry.includes(" top-level ") && !entry.endsWith("declaredLimitMs=none"));
	const ok = running.length > 0 && declared.length === 0;
	checks.check("precondition: the child's quiet call declared no time limit of its own", ok, JSON.stringify(running));

	return ok;
}

function firstInterventionAt(steps) {
	return steps.find((step) => step.call === "subagent_message" || step.call === "subagent_kill")?.at;
}

// WARNING: silence only grows or restarts, so an alert is never due before its step; only the parent's message or kill can delay one past it.
function checkAlertSteps(checks, alerts, span, { interventionAt, followUpDeadlines = true }) {
	const quietMs = span.start !== undefined && span.end !== undefined ? span.end - span.start : undefined;
	const reached = ALERT_STEP_FACTORS.filter((factor) => quietMs !== undefined && factor * LIMIT_MS <= quietMs);

	const undisturbedMs =
		interventionAt === undefined ? quietMs : Math.min(quietMs ?? Infinity, interventionAt - span.start);

	const clear = reached.filter((factor) => factor * LIMIT_MS + ALERT_LATE_MS <= undisturbedMs);
	checks.record("quiet call length and alert steps it reached", {
		quietMs,
		undisturbedMs,
		reached,
		clear,
		alerts: alerts.length,
	});
	checks.check(
		"at most one idle alert per step the quiet call reached",
		alerts.length >= 1 && alerts.length <= reached.length,
		JSON.stringify({ quietMs, alerts: alerts.length }),
	);
	checks.check(
		"an idle alert for each step the quiet call clearly passed before any message or kill from the parent",
		alerts.length >= clear.length,
		JSON.stringify({ clear, alerts: alerts.length }),
	);

	for (const [index, alert] of alerts.entries()) {
		const afterMs = alert.at - span.start;
		const dueMs = ALERT_STEP_FACTORS[index] * LIMIT_MS;
		checks.check(
			"idle alert " + (index + 1) + " came no earlier than " + ALERT_STEP_FACTORS[index] + "x the limit",
			afterMs >= dueMs - 2000,
			JSON.stringify({ afterMs, dueMs }),
		);

		if (index === 0 || !followUpDeadlines || index >= clear.length) continue;
		checks.check(
			"idle alert " +
				(index + 1) +
				" came within " +
				ALERT_LATE_MS / 1000 +
				" s of " +
				ALERT_STEP_FACTORS[index] +
				"x the limit",
			afterMs <= dueMs + ALERT_LATE_MS,
			JSON.stringify({ afterMs, dueMs }),
		);
	}
}

function checkSpan(events) {
	const start = events.find((event) => event.event === "check-start");
	const end = events.find((event) => event.event === "check-end");

	return { start: start?.at, end: end?.at, reason: end?.reason, ticks: end?.ticks };
}

function bashSpan(entries) {
	const call = entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) =>
			(entry.message.content ?? []).filter((part) => part.type === "toolCall" && part.name === "bash"),
		)[0];

	const result = entries.find(
		(entry) =>
			entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId === call?.id,
	);

	return {
		args: call?.arguments,
		end: result ? Date.parse(result.timestamp) : undefined,
		output: result ? resultText(result.message).slice(0, 200) : undefined,
	};
}

function silentBashSpan(child) {
	const start = child.events.find((event) => event.event === "tool-start" && event.tool === "bash");
	const bash = bashSpan(child.entries);
	const reason = bash.end === undefined ? undefined : bash.output?.includes("check passed") ? "done" : "failed";

	return { start: start?.at, end: bash.end, reason, args: bash.args };
}

function processGone(pid) {
	try {
		const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();

		return stat === "" || stat.startsWith("Z");
	} catch (error) {
		if (error.status === 1) return true;

		throw error;
	}
}

function providerErrors(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant" && entry.message.errorMessage)
		.map((entry) => entry.message.errorMessage.slice(0, 300));
}

function startParent(ctx, baseEnv, files, prompt, teardown, idleAlert = String(LIMIT_SECONDS)) {
	const env = buildRootPiEnv(ctx.configDir, baseEnv, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_IDLE_ALERT: idleAlert,
		PI_SUBAGENT_CACHE_DIR: join(ctx.tmpRoot, "cache"),
	});

	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--exclude-tools",
		"edit,write",
		"--session-dir",
		files.sessionDir,
		prompt,
	];

	const run = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, { cwd: files.workDir, env });
	teardown.trackGroup(run.child.pid);

	return run;
}

function watchRunningCalls(files, agent, seen) {
	const child = childOf(files, agent);

	if (!child.file) return;
	const read = readChildStateSidecar(child.file);

	if (read.kind !== "ok") return;

	// WARNING: a parked spell is recorded by the child's own idle time (since) and its job's end, as the parent's runtime reads them.
	const runningJobs = (read.state.jobs ?? []).filter((job) => job.state === "running");

	if (read.state.state === "idle" && runningJobs.length > 0) seen.add("parked since=" + read.state.since);

	for (const job of read.state.jobs ?? []) {
		if (job.endedAt !== undefined) seen.add("job " + job.id + " " + job.state + " ended=" + job.endedAt);
	}

	for (const call of read.state.runningTools) {
		const top = call.parentId === undefined ? "top-level" : "nested";
		seen.add(call.name + " " + top + " declaredLimitMs=" + (call.declaredLimitMs ?? "none"));
	}
}

async function runHeld(ctx, baseEnv, teardown, spec) {
	const checks = createChecks(spec.name);
	const files = scenarioFiles(ctx, spec.name);
	const marker = token();
	const run = startParent(ctx, baseEnv, files, parentPrompt(marker, spec.agent, spec.child), teardown);
	const running = new Set();
	const deadline = run.startedAt + LIVE_PI_RUN_TIMEOUT_MS;

	while (!run.exit && Date.now() < deadline) {
		watchRunningCalls(files, spec.agent, running);
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await waitUntil(() => run.exit, run, POLL_MS);
	}

	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	const child = childOf(files, spec.agent);
	const parent = findTopSession(listJsonlFiles(files.sessionDir), marker, [child.file]);

	checks.check(
		"the parent exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.record("running calls seen in the child's state file", [...running]);
	spec.verify({ checks, parent, child, running: [...running] });

	return finish({ ctx, spec, checks, parent, child, files, extra: { exit, stderr: run.stderr.slice(-2000) } });
}

function verifyAlerted(spec, { checks, parent, child, running }) {
	const alerts = idleAlertsIn(parent.entries, [spec.reason ?? "idle"]);
	const span = spec.span(child, running);
	const first = alerts[0];
	const afterMs = first && span.start ? first.at - span.start : undefined;
	const steps = first ? assistantCallsAfter(parent.entries, first.index) : [];
	const reaction = reactionOf(steps);
	const stopped = reaction === "kill" || reaction === "interrupt";

	checks.check("the child's quiet call started", span.start !== undefined, JSON.stringify(span));

	if (spec.declared) proveDeclaredBash({ checks, child, running, stopped });
	else if (!spec.parked && !checkNoDeclaredLimit(checks, running)) return;

	checkAlertSteps(checks, alerts, span, { interventionAt: firstInterventionAt(steps) });
	checks.check(
		"the alert came after the limit and within " + ALERT_LATE_MS / 1000 + " s of it",
		afterMs !== undefined && afterMs >= LIMIT_MS - 2000 && afterMs <= LIMIT_MS + ALERT_LATE_MS,
		JSON.stringify({ afterMs }),
	);
	checks.check(
		"the alert names the quiet call and the child",
		first !== undefined && first.text.includes(spec.mentions) && first.text.includes(spec.child),
		"",
	);
	checks.record(
		"alert texts",
		alerts.map((alert) => alert.text),
	);
	checks.record(
		"alert details",
		alerts.map((alert) => alert.details),
	);
	checks.record("parent reaction", reaction);
	checks.record("parent steps after the alert", steps);
	checks.check(
		stopped
			? "the parent stopped the child itself (" + reaction + "); the runtime did not"
			: "the runtime did not stop the child: its quiet call ended on its own",
		stopped ? span.reason !== undefined : span.reason === "done",
		JSON.stringify(span),
	);

	if (spec.mustComplete) {
		const result = childResult(parent.entries);
		checks.check(
			stopped ? "the child's report arrived (parent stopped it)" : "the child completed normally",
			stopped ? result !== undefined : result?.details?.status === "completed",
			JSON.stringify({ status: result?.details?.status }),
		);
	}
}

function verifyQuiet(spec, { checks, parent, child, running }) {
	const alerts = idleAlertsIn(parent.entries, ["idle", "parked"]);
	const result = childResult(parent.entries);
	checks.check(
		"the parent got no idle or parked alert",
		alerts.length === 0,
		alerts.map((alert) => alert.text).join("\n---\n"),
	);
	checks.check(
		"the child completed normally",
		result?.details?.status === "completed",
		JSON.stringify({ status: result?.details?.status }),
	);
	spec.proveLong({ checks, child, running });
	checks.record("parent tools", toolCallNames(parent.entries));
}

function parkedSpan(running) {
	const since = running
		.filter((entry) => entry.startsWith("parked since="))
		.map((entry) => Number(entry.split("=")[1]));

	const jobs = running.filter((entry) => entry.startsWith("job "));
	const ended = jobs.map((entry) => Number(entry.split("=")[1]));
	const first = jobs[ended.indexOf(Math.min(...ended))];
	const state = first?.split(" ")[2];

	return {
		start: since.length > 0 ? Math.min(...since) : undefined,
		end: ended.length > 0 ? Math.min(...ended) : undefined,
		reason: state === undefined ? undefined : state === "exited" ? "done" : state,
	};
}

function proveParkedLong(minMs) {
	return ({ checks, running }) => {
		const span = parkedSpan(running);
		checks.check(
			"the child stayed parked on its job for at least " + minMs / 1000 + " s",
			span.start !== undefined && span.end !== undefined && span.end - span.start >= minMs,
			JSON.stringify({ ...span, parkedMs: span.end - span.start }),
		);
	};
}

function rootPrompt(marker) {
	return [
		"Run token " + marker + ".",
		parkedBody("Set timeout to " + JOB_TIMEOUT_SECONDS + " seconds."),
		"When you have the job's output, finish with one line: RESULT: <its output>.",
	].join("\n");
}

const PARKED_COMMAND = "sleep " + PARKED_SLEEP_SECONDS + "; echo deploy done";

// WARNING: only a successful start of the intended job counts: a status call, another command or a failed start parks nothing.
function jobStartIn(entries) {
	const calls = entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) =>
			(entry.message.content ?? [])
				.filter(
					(part) =>
						part.type === "toolCall" &&
						part.name === "exec_command" &&
						part.arguments?.action === "start" &&
						String(part.arguments.command).includes("sleep " + PARKED_SLEEP_SECONDS),
				)
				.map((part) => ({ id: part.id, at: Date.parse(entry.timestamp), timeout: part.arguments.timeout })),
		);

	for (const call of calls) {
		const result = entries.find(
			(entry) =>
				entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId === call.id,
		);

		const details = result?.message.details;

		if (result && result.message.isError !== true && details?.action === "start" && details.id !== undefined)
			return { at: call.at, id: String(details.id), timeout: call.timeout };
	}

	return undefined;
}

// WARNING: the root parks when the turn that started the job ends: the last assistant message before the job's exit message.
function parkedRootSpan(entries, job) {
	const exitIndex = entries.findIndex(
		(entry) =>
			entry.type === "custom_message" && entry.customType === "background_command_exit" && entry.details?.id === job.id,
	);

	const exit = exitIndex === -1 ? undefined : entries[exitIndex];

	const turnEnd = entries
		.slice(0, exitIndex === -1 ? entries.length : exitIndex)
		.findLast((entry) => entry.type === "message" && entry.message?.role === "assistant");

	const toolCallsWhileParked = entries
		.slice(entries.indexOf(turnEnd) + 1, exitIndex === -1 ? entries.length : exitIndex)
		.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult").length;

	return {
		parkedMs: exit && turnEnd ? Date.parse(exit.timestamp) - Date.parse(turnEnd.timestamp) : undefined,
		toolCallsWhileParked,
		state: exit?.details?.state,
		exitCode: exit?.details?.exitCode,
	};
}

// WARNING: the root's own exec_command job parks its print run in the durable turn; only the own-job alert or the job's end wakes it.
async function runRoot(ctx, baseEnv, teardown, spec) {
	const checks = createChecks(spec.name);
	const files = scenarioFiles(ctx, spec.name);
	const marker = token();

	const prompt = spec.repeat
		? [
				"Run token " + marker + ".",
				"Run two sequential background jobs. For each, use exec_command start with title " +
					JSON.stringify(PARKED_JOB_TITLE) +
					" and command " +
					JSON.stringify(PARKED_COMMAND) +
					" without timeout. End your turn immediately after each start. On any idle alert just reply WAITING, no tools. Only after the first exit message start the second job. After the second exit reply DONE. Do not poll.",
			].join("\n")
		: rootPrompt(marker);

	const run = startParent(ctx, baseEnv, files, prompt, teardown, spec.idleAlert);
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	const root = findTopSession(listJsonlFiles(files.sessionDir), marker, []);
	const alerts = idleAlertsIn(root.entries, ["own-jobs"]);
	const job = jobStartIn(root.entries);

	if (!spec.repeat)
		checks.check(
			"the root set a three-hour job timeout",
			job?.timeout === JOB_TIMEOUT_SECONDS,
			JSON.stringify(job ?? null),
		);
	const startedAt = job?.at;
	const afterMs = alerts[0] && startedAt ? alerts[0].at - startedAt : undefined;
	const errors = providerErrors(root.entries);

	checks.check(
		"the root exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check(
		"the root started its job: a successful exec_command start of " + JSON.stringify(PARKED_COMMAND),
		job !== undefined,
		JSON.stringify(job ?? null),
	);
	checks.check("no provider errors", errors.length === 0, JSON.stringify(errors));
	checks.record(
		"own-job alert texts",
		alerts.map((alert) => alert.text),
	);
	checks.record(
		"root steps after the first alert",
		alerts[0] ? assistantCallsAfter(root.entries, alerts[0].index) : [],
	);

	if (spec.idleAlert === "off") {
		const span = job ? parkedRootSpan(root.entries, job) : undefined;
		checks.check(
			"the root stayed parked beyond the limit, without a call, until its job ended normally",
			span !== undefined &&
				span.parkedMs !== undefined &&
				span.parkedMs >= LIMIT_MS + 10_000 &&
				span.toolCallsWhileParked === 0 &&
				span.state === "exited" &&
				span.exitCode === 0,
			JSON.stringify(span ?? null),
		);
		checks.check("the root got no own-job alert", alerts.length === 0, "");
	} else if (spec.repeat) {
		const firstExit = root.entries.findIndex(
			(entry) => entry.customType === "background_command_exit" && entry.details?.id === job?.id,
		);

		const second = firstExit < 0 ? undefined : jobStartIn(root.entries.slice(firstExit + 1));
		checks.check(
			"two distinct sequential jobs each got a first-step alert in one task",
			alerts.every((alert, index) => alert.details.alert === index + 1) &&
				job &&
				second &&
				second.id !== job.id &&
				[job, second].every((started) => {
					const alert = alerts.find((candidate) => candidate.details.jobIds.includes(started.id));

					if (!alert) return false;

					const elapsed = alert.at - started.at;

					return (
						(started === job ? alert.index < firstExit : alert.index > firstExit) &&
						alert.details.silenceMs >= LIMIT_MS &&
						alert.details.silenceMs < LIMIT_MS * 3 &&
						(alert.details.alert >= 3 || alert.details.nextThresholdMs === LIMIT_MS * 3) &&
						elapsed >= LIMIT_MS - 2000 &&
						elapsed <= LIMIT_MS + ALERT_LATE_MS
					);
				}),
			JSON.stringify({ job, second, alerts: alerts.map((alert) => alert.details) }),
		);
	} else {
		checks.check(
			"one own-job alert, after the limit and within " + ALERT_LATE_MS / 1000 + " s of it",
			alerts.length === 1 && afterMs !== undefined && afterMs >= LIMIT_MS - 2000 && afterMs <= LIMIT_MS + ALERT_LATE_MS,
			JSON.stringify({ alerts: alerts.length, afterMs }),
		);
		checks.check("the alert names the job", alerts[0]?.text.includes(PARKED_JOB_TITLE) === true, "");
	}

	return finish({
		ctx,
		spec,
		checks,
		parent: root,
		child: { file: undefined, pids: [], entries: [], events: [] },
		files,
		extra: { exit, stderr: run.stderr.slice(-2000) },
	});
}

function proveCheckRanLong(minMs) {
	return ({ checks, child }) => {
		const span = checkSpan(child.events);
		checks.check(
			"run_check stayed busy for at least " + minMs / 1000 + " s and ended on its own",
			span.reason === "done" && span.end - span.start >= minMs,
			JSON.stringify({ ...span, ranMs: span.end - span.start }),
		);
	};
}

function proveDeclaredBash({ checks, child, running, stopped }) {
	const toolStart = child.events.find((event) => event.event === "tool-start" && event.tool === "bash");
	const bash = bashSpan(child.entries);
	const ranMs = bash.end && toolStart ? bash.end - toolStart.at : undefined;
	checks.check(
		"the child ran bash with a declared timeout above the limit",
		Number(bash.args?.timeout) > LIMIT_SECONDS,
		JSON.stringify(bash.args ?? null),
	);

	if (!stopped)
		checks.check(
			"the bash call stayed silent longer than the limit",
			ranMs !== undefined && ranMs > LIMIT_MS + 10_000,
			JSON.stringify({ ranMs, output: bash.output }),
		);
	checks.check(
		"the child's state file recorded the declared limit",
		running.includes("bash top-level declaredLimitMs=" + DECLARED_TIMEOUT_SECONDS * 1000),
		JSON.stringify(running),
	);
}

function printSessions(parent, child) {
	console.log("  parent session " + parent.file);

	for (const line of timeline(parent.entries)) console.log("    " + line);
	console.log("  child session " + child.file + " (pid " + child.pids.join(", ") + ")");

	for (const line of timeline(child.entries)) console.log("    " + line);
}

function finish({ ctx, spec, checks, parent, child, files, extra }) {
	const usage = { parent: sessionUsage(parent.entries), child: sessionUsage(child.entries) };
	const errors = { parent: providerErrors(parent.entries), child: providerErrors(child.entries) };
	checks.record("usage", usage);

	if (errors.parent.length + errors.child.length > 0) checks.record("provider errors", errors);
	printSessions(parent, child);
	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		scenario: spec.name,
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((entry) => entry.name),
		usage,
	};

	const evidence = saveEvidence(
		"idle-alert-" + spec.name,
		{ ...row, ...extra, checks: checks.results },
		{ parent: parent.file, child: child.file },
		files.markers,
	);

	console.log(
		"  " + row.outcome.toUpperCase() + " idle-alert-" + spec.name + (evidence ? "; evidence " + evidence : ""),
	);

	return row;
}

function contentText(content) {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
}

function coreActions(sent, settings) {
	return {
		sendMessage: (message, options) => {
			sent.push({
				customType: message.customType,
				details: message.details,
				text: contentText(message.content),
				options,
				at: Date.now(),
			});
		},
		sendUserMessage: () => {},
		appendEntry: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		getActiveTools: () => [...COORDINATION],
		getAllTools: () => [],
		getSettings: () => settings.getSettings(),
		setActiveTools: () => {},
		refreshTools: () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
	};
}

const IDLE_CONTEXT = {
	getModel: () => undefined,
	getScopedModels: () => [],
	isIdle: () => true,
	isProjectTrusted: () => true,
	getSignal: () => undefined,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: () => {},
	getSystemPrompt: () => "base prompt",
};

function useInProcessParentEnv(ctx, files) {
	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_IDLE_ALERT: String(LIMIT_SECONDS),
		PI_SUBAGENT_PI_COMMAND: process.env.PI_E2E_PI_BIN ?? "pi",
		PI_SUBAGENT_CACHE_DIR: join(ctx.tmpRoot, "cache"),
	});

	for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
	Object.assign(process.env, env);
}

// WARNING: an idle interactive parent is the real parent runtime in this process (scripts/AGENTS.md): a pi -p parent never idles while children run.
async function runIdleParent(ctx, _baseEnv, _teardown, spec) {
	const checks = createChecks(spec.name);
	const files = scenarioFiles(ctx, spec.name);
	useInProcessParentEnv(ctx, files);
	const loaded = await discoverAndLoadExtensions([extensionSource], files.workDir, ctx.configDir);

	if (loaded.errors.length > 0)
		throw new Error("pi-subagents failed to load in-process: " + JSON.stringify(loaded.errors));
	const sessionManager = SessionManager.create(files.workDir, files.sessionDir);
	const modelRegistry = new ModelRegistry(await createIsolatedModelRuntime());
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, files.workDir, sessionManager, modelRegistry);
	const sent = [];
	const errors = [];
	runner.bindCore(coreActions(sent, SettingsManager.inMemory()), IDLE_CONTEXT);
	runner.setUIContext({ ...runner.createContext().ui, theme: rendererTheme(), notify: () => {} }, "tui");
	runner.onError((error) => errors.push(error.event + ": " + error.error));
	await runner.emit({ type: "session_start", reason: "startup" });
	const tool = runner.getToolDefinition("subagent");

	const launched = await tool.execute(
		"call-1",
		{
			agent: spec.agent,
			name: spec.child,
			title: "Project check run",
			task: "Run the project check and report its result in one line.",
		},
		undefined,
		undefined,
		runner.createToolContext("call-1", undefined),
	);

	checks.record("launch result", resultText(launched).slice(0, 300));
	const started = await waitUntil(() => checkSpan(childOf(files, spec.agent).events).start, undefined, START_LIMIT_MS);
	checks.check("the child's run_check started", started !== undefined, "");

	const exits = { childGoneAt: undefined };
	const resultOf = () => sent.find((message) => message.customType === "subagent_result");
	const running = new Set();

	if (started) {
		await waitUntil(
			() => {
				watchRunningCalls(files, spec.agent, running);
				const pid = childOf(files, spec.agent).pids[0];
				exits.childGoneAt ??= pid !== undefined && processGone(pid) ? Date.now() : undefined;

				return resultOf() ?? (exits.childGoneAt && Date.now() - exits.childGoneAt > RESULT_GRACE_MS ? true : undefined);
			},
			undefined,
			(PLANS[spec.agent].seconds + 120) * 1000,
		);
	}

	exits.resultBeforeShutdownAt = resultOf()?.at;
	await runner.emit({ type: "session_shutdown", reason: "quit" });
	const reported = resultOf();
	exits.resultOptions = reported?.options;
	const child = childOf(files, spec.agent);
	const span = checkSpan(child.events);

	const alerts = sent.filter(
		(message) => message.customType === "subagent_attention" && message.details?.reason === "idle",
	);

	const first = alerts[0];
	const afterMs = first && span.start ? first.at - span.start : undefined;

	if (checkNoDeclaredLimit(checks, [...running])) {
		// WARNING: this harness runs no turn for a wake, so a follow-up waits for the parent's shutdown (see below); only its count and earliest time are checked.
		checkAlertSteps(checks, alerts, span, { interventionAt: undefined, followUpDeadlines: false });
		checks.check(
			"the alert woke the idle parent (sent with triggerTurn: true)",
			first?.options?.triggerTurn === true,
			JSON.stringify(first?.options ?? null),
		);
		checks.check(
			"the alert came after the limit and within " + ALERT_LATE_MS / 1000 + " s of it",
			afterMs !== undefined && afterMs >= LIMIT_MS - 2000 && afterMs <= LIMIT_MS + ALERT_LATE_MS,
			JSON.stringify({ afterMs }),
		);
		checks.check(
			"the alert offers the interrupt (the parent has subagent_message)",
			first?.text.includes('kind: "interrupt"') === true,
			"",
		);
	}

	checks.record("alert text", first?.text ?? null);
	checks.check(
		"the runtime did not stop the child: run_check ended on its own",
		span.reason === "done",
		JSON.stringify(span),
	);
	// WARNING: this harness runs no turn for a wake, so Pi's wake guard (steer-survives-escape.ts) holds the next steer until shutdown.
	checks.check(
		"the child completed normally (its result reached the parent by the parent's shutdown)",
		reported?.details?.status === "completed",
		JSON.stringify({ status: reported?.details?.status }),
	);
	checks.check("the parent runtime raised no extension error", errors.length === 0, errors.join("; "));
	checks.record("child result details", reported?.details ?? null);
	checks.record("child process gone and result delivered (before the parent's shutdown)", exits);
	checks.record(
		"child lifecycle",
		child.events.filter((event) => ["check-end", "agent_settled", "shutdown"].includes(event.event)),
	);
	checks.record(
		"messages to the parent",
		sent.map((message) => ({ customType: message.customType, options: message.options, at: message.at })),
	);

	return finish({
		ctx,
		spec,
		checks,
		parent: { file: sessionManager.getSessionFile(), entries: [] },
		child,
		files,
		extra: { sent },
	});
}

const SCENARIOS = {
	stall: {
		agent: "ia-stall-runner",
		child: "stall-runner",
		run: runHeld,
		span: (child) => checkSpan(child.events),
		mentions: "run_check",
		verify(context) {
			verifyAlerted(this, context);
		},
	},
	"idle-parent": { agent: "ia-idle-runner", child: "idle-runner", run: runIdleParent },
	ticker: {
		agent: "ia-tick-runner",
		child: "tick-runner",
		run: runHeld,
		proveLong: proveCheckRanLong(170_000),
		verify(context) {
			verifyQuiet(this, context);
		},
	},
	"quiet-finish": {
		agent: "ia-quiet-runner",
		child: "quiet-runner",
		run: runHeld,
		span: (child) => checkSpan(child.events),
		mentions: "run_check",
		mustComplete: true,
		verify(context) {
			verifyAlerted(this, context);
		},
	},
	declared: {
		agent: "ia-timeout-runner",
		child: "timeout-runner",
		run: runHeld,
		declared: true,
		span: silentBashSpan,
		mentions: "sleep " + DECLARED_SLEEP_SECONDS,
		mustComplete: true,
		verify(context) {
			verifyAlerted(this, context);
		},
	},
	"silent-bash": {
		agent: "ia-bash-runner",
		child: "bash-runner",
		run: runHeld,
		span: silentBashSpan,
		mentions: "sleep " + SILENT_SLEEP_SECONDS,
		mustComplete: true,
		verify(context) {
			verifyAlerted(this, context);
		},
	},
	parked: {
		agent: "ia-parked-runner",
		child: "parked-runner",
		run: runHeld,
		parked: true,
		reason: "parked",
		span: (_child, running) => parkedSpan(running),
		mentions: PARKED_JOB_TITLE,
		mustComplete: true,
		verify(context) {
			verifyAlerted(this, context);
		},
	},
	"parked-off": {
		agent: "ia-parked-off-runner",
		child: "parked-off-runner",
		run: runHeld,
		proveLong: proveParkedLong(LIMIT_MS + 30_000),
		verify(context) {
			verifyQuiet(this, context);
		},
	},
	"root-parked": { run: runRoot },
	"root-repeat": { run: runRoot, repeat: true },
	"root-parked-off": { run: runRoot, idleAlert: "off" },
	off: {
		agent: "ia-off-runner",
		child: "off-runner",
		run: runHeld,
		proveLong: proveCheckRanLong(LIMIT_MS + 30_000),
		verify(context) {
			verifyQuiet(this, context);
		},
	},
};

const names = process.argv.slice(2);

// WARNING: the in-process parent reads process.argv when it loads: scenario names read as an initial prompt and force synchronous launches.
process.argv = process.argv.slice(0, 2);

const known = Object.keys(SCENARIOS);

for (const name of names) {
	if (!known.includes(name))
		throw new Error("Unknown scenario " + JSON.stringify(name) + "; choose from " + known.join(", ") + ".");
}

dropInheritedIdentity(process.env);

const baseEnv = { ...process.env };

const ctx = setup("idle-alert");

const teardown = createRootTeardown({ tmpRoot: ctx.tmpRoot, configDir: ctx.configDir, removeRoot: ctx.cleanup });
let rows = [];

try {
	prepareRoot(ctx);
	console.log("model " + ctx.model + "; idle alert limit " + LIMIT_SECONDS + " s");

	// WARNING: scenarios run at once to keep the wall time near the longest one; each has its own parent process, and at most one runs in this process.
	rows = await Promise.all(
		(names.length > 0 ? names : known).map((name) =>
			SCENARIOS[name].run(ctx, baseEnv, teardown, { name, ...SCENARIOS[name] }).catch((error) => ({
				scenario: name,
				model: ctx.model,
				outcome: "fail",
				failed: ["threw: " + error.message],
			})),
		),
	);
} finally {
	const failures = await teardown.run();

	for (const failure of failures) console.error("teardown: " + failure);
}

console.log("\nscenario | outcome | parent cost | child cost | failed");

for (const row of rows) {
	console.log(
		[
			row.scenario,
			row.outcome,
			row.usage?.parent.cost ?? "-",
			row.usage?.child.cost ?? "-",
			row.failed.join("; "),
		].join(" | "),
	);
}

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
