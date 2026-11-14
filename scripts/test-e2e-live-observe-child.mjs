#!/usr/bin/env node
/**
 * Live proof for observing a direct child (ticket 09), split as the brief requires:
 * the harness itself plays the parent. It launches a `pi -p` child under the child
 * extension (src/tools/subagent-done.ts) with a fixture tool that runs a "long
 * command" until the harness releases it, reads the child's state file while the
 * call runs, computes the roster line, the status digest and the steps view
 * through the same modules `subagent_status` uses, releases the call, and checks
 * that the child exits.
 *
 * Runs twice: observation on, then off (PI_SUBAGENT_DISABLE_OBSERVATION=1).
 * Needs PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { formatRosterLine, formatStatusDigest, formatStepsView } from "../src/runtime/child-observation.ts";
import { readChildStateSidecar } from "../src/session/child-state-sidecar.ts";
import { isPidAlive } from "../src/vf/supervisor/manifest.ts";
import { buildRootPiEnv, parseJsonl, setup } from "./live-test-common.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const childExtension = join(repoRoot, "src", "tools", "subagent-done.ts");

const COMMAND = "npm test -- --grep observation";

const STEP_TIMEOUT_MS = 180_000;

function writeLongCommandExtension(path, startedFile, releaseFile) {
	writeFileSync(
		path,
		`import { existsSync, writeFileSync } from "node:fs";

export default function (pi) {
	pi.registerTool({
		name: "long_command",
		label: "Long command",
		description: "Run a long shell command and wait until it finishes.",
		parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		async execute(_id, _params, signal) {
			writeFileSync(${JSON.stringify(startedFile)}, "started");
			while (!existsSync(${JSON.stringify(releaseFile)}) && !signal?.aborted) {
				await new Promise((done) => setTimeout(done, 200));
			}
			return { content: [{ type: "text", text: "command finished: 0 failures" }], details: {} };
		},
	});
}
`,
	);
}

function check(condition, message, evidence) {
	if (!condition) throw new Error(`${message}\n--- evidence ---\n${evidence}`);
}

async function runCase(ctx, label, observationOff) {
	const sessionFile = join(ctx.sessionDir, `${label}.jsonl`);
	const startedFile = join(ctx.tmpRoot, `${label}.started`);
	const releaseFile = join(ctx.tmpRoot, `${label}.release`);
	const fixture = join(ctx.tmpRoot, `${label}-long-command.ts`);
	writeLongCommandExtension(fixture, startedFile, releaseFile);

	const extraEnv = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: `observed-${label}`,
		PI_SUBAGENT_AGENT: "worker",
		PI_SUBAGENT_DISABLE_OBSERVATION: observationOff ? "1" : "",
	};

	const prompt = `Call the long_command tool exactly once with command "${COMMAND}". When it returns, reply with exactly DONE.`;
	const startTime = Date.now();

	const child = spawn(
		process.env.PI_E2E_PI_BIN ?? "pi",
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
	const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));

	try {
		const started = await pollUntil(() => (existsSync(startedFile) ? true : undefined), {
			timeoutMs: STEP_TIMEOUT_MS,
			intervalMs: 250,
		});

		check(started, `${label}: the child never started long_command`, output);
		// One write interval, so the throttled state of the started call has landed.
		await sleep(1200);

		const observed = {
			id: label,
			name: `observed-${label}`,
			agent: "worker",
			mode: "background",
			startTime,
			sessionFile,
		};

		const clock = { now: Date.now(), isProcessAlive: isPidAlive };
		const read = readChildStateSidecar(sessionFile);
		const roster = formatRosterLine(observed, read, clock);
		const status = formatStatusDigest(observed, read, clock);
		const steps = formatStepsView(observed, read, 20, clock);
		const view = `roster: ${roster}\n\nstatus:\n${status}\n\nsteps:\n${steps}`;

		if (observationOff) {
			check(read.kind === "missing", `${label}: a state file exists with observation off`, view);
			check(roster.includes("state unknown"), `${label}: roster does not say unknown`, view);
		} else {
			check(read.kind === "ok" && read.state.pid === child.pid, `${label}: state file missing or not this child`, view);
			check(/· running tools \d/.test(roster) && roster.includes("· long_command "), `${label}: roster line`, view);
			check(status.includes(`running: long_command {"command":"${COMMAND}"}`), `${label}: status running tool`, view);
			check(/→ running$/m.test(steps) && steps.includes("tool long_command"), `${label}: steps running call`, view);
			check(Buffer.byteLength(status) <= 1024, `${label}: status over 1 KB`, view);
		}

		writeFileSync(releaseFile, "go");
		const timer = setTimeout(() => child.kill("SIGKILL"), STEP_TIMEOUT_MS);
		const exit = await exited;
		clearTimeout(timer);
		check(exit.code === 0, `${label}: child did not exit cleanly: ${JSON.stringify(exit)}`, output);
		const events = parseJsonl(sessionFile);

		const toolResult = events.find(
			(e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "long_command",
		);

		check(toolResult !== undefined, `${label}: no long_command result in the child session`, output);
		const finalState = readChildStateSidecar(sessionFile);

		if (!observationOff)
			check(
				finalState.kind === "ok" && finalState.state.state === "exited",
				`${label}: final state not exited`,
				JSON.stringify(finalState),
			);
		else
			check(
				finalState.kind === "missing",
				`${label}: state file written with observation off`,
				JSON.stringify(finalState),
			);

		return { label, observationOff, exit, roster, status, steps, childSession: sessionFile, entries: events.length };
	} finally {
		writeFileSync(releaseFile, "go");

		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
}

async function main() {
	const ctx = setup("observe-child");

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
