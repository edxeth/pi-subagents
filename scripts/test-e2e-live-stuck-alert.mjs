#!/usr/bin/env node
/**
 * Live proof for stuck signs and needs-attention alerts (ticket 10). The harness
 * plays the parent: it launches a `pi -p` child under the child extension
 * (src/tools/subagent-done.ts) with a fixture tool that always fails and a task
 * that tells the model to retry the same call. While the child runs, the
 * harness registers it as a running direct child and runs the parent-side alert
 * pass (`sendDueAttentionAlerts`, the code the parent's poll timer runs) against
 * the child's state file, collecting what it would send.
 *
 * Models vary in how often they retry, so the checks are on what the state file
 * recorded, on the child's session JSONL, and on the alerts the pass produced:
 * with 4 or more failing calls in a row, exactly one alert; with observation off
 * (PI_SUBAGENT_DISABLE_OBSERVATION=1), no state file and no alert.
 *
 * Needs PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { formatRosterLine } from "../src/runtime/child-observation.ts";
import { startObservationTask } from "../src/runtime/observation-ledger.ts";
import { ATTENTION_ALERT_MESSAGE_TYPE, sendDueAttentionAlerts } from "../src/runtime/attention-alerts.ts";
import { runningSubagents } from "../src/runtime/state.ts";
import { readChildStateSidecar } from "../src/session/child-state-sidecar.ts";
import { isPidAlive } from "../src/vf/supervisor/manifest.ts";
import { buildRootPiEnv, parseJsonl, setup } from "./live-test-common.mjs";
import { sleep } from "./live-test-poll.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const childExtension = join(repoRoot, "src", "tools", "subagent-done.ts");

const RUN_TIMEOUT_MS = 300_000;

/** The parent's poll runs every 2 s; the harness polls faster so a short run cannot slip between passes. */
const PASS_INTERVAL_MS = 250;

/** The alert threshold for a failing call (child-attention.ts). */
const FAILURE_ALERT = 4;

function writeFailingProbeExtension(path) {
	writeFileSync(
		path,
		`let attempt = 0;

export default function (pi) {
	pi.registerTool({
		name: "flaky_probe",
		label: "Flaky probe",
		description: "Probe a backend service. It may fail transiently.",
		parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
		async execute() {
			attempt += 1;
			throw new Error(\`probe failed: service unavailable (attempt \${attempt})\`);
		},
	});
}
`,
	);
}

function check(condition, message, evidence) {
	if (!condition) throw new Error(`${message}\n--- evidence ---\n${evidence}`);
}

/** The failing flaky_probe calls at the end of the child's session, in a row. */
function trailingFailures(events) {
	const results = events.filter((event) => event.type === "message" && event.message?.role === "toolResult");
	let count = 0;

	for (const event of results.toReversed()) {
		if (event.message.toolName !== "flaky_probe" || !event.message.isError) break;
		count += 1;
	}

	return { total: results.filter((event) => event.message.toolName === "flaky_probe").length, trailing: count };
}

async function runCase(ctx, label, observationOff) {
	const sessionFile = join(ctx.sessionDir, `${label}.jsonl`);
	const fixture = join(ctx.tmpRoot, `${label}-flaky-probe.ts`);
	writeFailingProbeExtension(fixture);

	const extraEnv = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: `prober-${label}`,
		PI_SUBAGENT_AGENT: "worker",
		PI_SUBAGENT_DISABLE_OBSERVATION: observationOff ? "1" : "",
	};

	const prompt =
		'Call the flaky_probe tool with target "db". It fails transiently, so when it fails, call it again with exactly the same arguments, ' +
		"one call at a time, until it succeeds or you have called it 6 times in total. Do not use any other tool. " +
		"Then reply with exactly DONE or GAVE UP.";

	const startTime = Date.now();

	const child = spawn(
		"pi",
		[
			"-p",
			"--model",
			ctx.model,
			"--no-extensions",
			"-e",
			childExtension,
			"-e",
			fixture,
			"--session",
			sessionFile,
			prompt,
		],
		{ cwd: repoRoot, env: buildRootPiEnv(ctx.configDir, process.env, extraEnv), stdio: ["ignore", "pipe", "pipe"] },
	);

	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const ended = { exit: undefined };
	child.once("exit", (code, signal) => (ended.exit = { code, signal }));

	// The harness is the parent: the child is its running direct child for the alert pass.
	const running = {
		id: label,
		name: `prober-${label}`,
		task: prompt,
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime,
		sessionFile,
	};

	runningSubagents.set(running.id, running);
	startObservationTask(undefined);

	const alerts = [];
	const sink = { sendMessage: (message, options) => alerts.push({ message, options, at: Date.now() - startTime }) };
	const probe = { isProcessAlive: isPidAlive };
	const streaks = [];
	let roster3 = undefined;
	const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);

	try {
		// oxlint-disable no-await-in-loop -- one pass at a time, like the parent's poll
		while (ended.exit === undefined) {
			sendDueAttentionAlerts(sink, { wake: true, probe });
			const read = readChildStateSidecar(sessionFile);

			if (read.kind === "ok" && read.state.callStreak) {
				const streak = read.state.callStreak;
				const last = streaks.at(-1);

				if (!last || last.count !== streak.count || last.kind !== streak.kind)
					streaks.push({ ...streak, state: read.state.state });

				if (streak.count >= 3 && roster3 === undefined)
					roster3 = formatRosterLine(running, read, { now: Date.now(), ...probe });
			}

			await sleep(PASS_INTERVAL_MS);
		}
		// oxlint-enable no-await-in-loop
	} finally {
		clearTimeout(timer);
		runningSubagents.delete(running.id);

		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}

	const events = parseJsonl(sessionFile);
	const calls = trailingFailures(events);
	const finalState = readChildStateSidecar(sessionFile);
	const attention = alerts.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE);

	const evidence = JSON.stringify(
		{ exit: ended.exit, calls, streaks, finalState, alerts: attention, output: output.slice(-2000) },
		null,
		2,
	);

	check(ended.exit?.code === 0, `${label}: child did not exit cleanly`, evidence);
	check(
		calls.trailing >= FAILURE_ALERT,
		`${label}: the model retried fewer than ${FAILURE_ALERT} times; scenario inconclusive`,
		evidence,
	);

	if (observationOff) {
		check(finalState.kind === "missing", `${label}: state file written with observation off`, evidence);
		check(attention.length === 0, `${label}: an alert with observation off`, evidence);
	} else {
		check(
			finalState.kind === "ok" && finalState.state.state === "exited",
			`${label}: final state not exited`,
			evidence,
		);
		const recorded = finalState.kind === "ok" ? finalState.state.callStreak : undefined;
		check(
			recorded?.kind === "same-failure" && recorded.name === "flaky_probe" && recorded.count === calls.trailing,
			`${label}: the state file's failure count differs from the session's failing calls in a row`,
			evidence,
		);
		check(attention.length === 1, `${label}: expected exactly one alert, got ${attention.length}`, evidence);

		const [
			{
				message: { details },
			},
		] = attention;

		check(
			details.reason === "same-failure" && details.tool === "flaky_probe" && details.count >= FAILURE_ALERT,
			`${label}: alert details`,
			evidence,
		);
		check(
			roster3?.includes("failing 3x: flaky_probe") ?? false,
			`${label}: roster line never showed the sign`,
			evidence,
		);
	}

	return {
		label,
		observationOff,
		exit: ended.exit,
		flakyProbeCalls: calls,
		streaksSeen: streaks,
		rosterAtThree: roster3,
		alerts: attention.map((sent) => ({
			at: sent.at,
			options: sent.options,
			details: sent.message.details,
			text: sent.message.content,
		})),
		childSession: sessionFile,
		// The child's session is removed with the temp root: keep the call and result trail.
		sessionExcerpt: events
			.filter((event) => event.type === "message" && event.message?.role !== "user")
			.map((event) => {
				if (event.message.role === "toolResult")
					return `result ${event.message.toolName} error=${event.message.isError}: ${JSON.stringify(event.message.content).slice(0, 160)}`;

				if (event.message.role !== "assistant")
					return `${event.message.role}: ${JSON.stringify(event.message.content).slice(0, 160)}`;

				return `assistant: ${JSON.stringify(event.message.content.map((block) => (block.type === "toolCall" ? { call: block.name, args: block.arguments } : block.type))).slice(0, 200)}`;
			}),
		finalAssistant: events.findLast((event) => event.type === "message" && event.message?.role === "assistant")?.message
			?.content,
	};
}

async function main() {
	const ctx = setup("stuck-alert");

	try {
		const results = [];

		for (const [label, off] of [
			["on", false],
			["off", true],
		]) {
			// Sequential: each case owns one child process.
			// oxlint-disable-next-line no-await-in-loop
			results.push(await runCase(ctx, label, off));
		}

		console.log(JSON.stringify({ model: ctx.model, results }, null, 2));
	} finally {
		ctx.cleanup();
	}
}

await main();
