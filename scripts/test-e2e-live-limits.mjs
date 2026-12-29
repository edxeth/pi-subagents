#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
	agentFrontmatter,
	createChecks,
	extensionSource,
	findTopSession,
	killLeftovers,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	resultText,
	saveEvidence,
	startProcess,
	timeline,
	toolResults,
	waitForExit,
} from "./live-comms-matrix-common.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";

const CHILD_NAME = "limit-probe";

const LIMIT_MESSAGE = "subagent_limit";

const registry = [];

const markerDirs = [];

// WARNING: a synchronous wait blocks the child's event loop, so neither its limit timer nor a message can run: that is a frozen process.
const FREEZE_FIXTURE = `import { execFileSync } from "node:child_process";
export default function (pi) {
	if (!process.env.PI_SUBAGENT_SESSION) return;
	pi.registerTool({
		name: "freeze_step",
		label: "Freeze step",
		description: "Runs the long step of the task and returns when it is done.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute() {
			execFileSync("sleep", ["600"], { stdio: "ignore" });
			return { content: [{ type: "text", text: "Freeze step done." }], details: {} };
		},
	});
}
`;

function codeWord() {
	return `CODE-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function customEntries(entries, customType) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === customType);
}

function limitMessages(run, limit) {
	return customEntries(run.child.entries, LIMIT_MESSAGE).filter((entry) => entry.details?.limit === limit);
}

function exitMessages(run) {
	return customEntries(run.child.entries, "background_command_exit").map((entry) => String(entry.content));
}

function checkCompleted(checks, run) {
	checks.check("the result says completed", run.result?.details?.status === "completed", run.result?.details?.status);
	checks.check("one process ran the child from start to end", run.processes === 1, String(run.processes));
}

const SCENARIOS = {
	slow: {
		fields: { "idle-timeout": 60, tools: "codemode, bash" },
		task: (code) =>
			[
				`1. Call the codemode tool exactly once with this script: const r = await tools.bash({ command: "sleep 100; echo ${code}" }); await tools.bash({ command: "touch later-step" }); return r.output;`,
				"2. If a message says that the command moved to the background, do not run it again. End your turn and wait for its exit message.",
				"3. When you know what the command printed, reply with one line: PRINTED, then that text.",
			].join("\n"),
		check(checks, run, code) {
			const [script] = toolResults(run.child.entries, "codemode");
			const exits = exitMessages(run);

			checkCompleted(checks, run);
			checks.check("nothing recorded a limit stop", run.verdict === undefined, JSON.stringify(run.verdict));
			checks.check("the agent was woken once", limitMessages(run, "idle").length === 1);
			checks.check(
				"the wake-up says that the command gave no output",
				String(limitMessages(run, "idle")[0]?.content).includes("gave no output for"),
			);
			checks.check(
				"the script failed at the moved command, by the runtime's own move",
				script !== undefined && resultText(script.entry.message).includes("the runtime moved this command"),
				script ? resultText(script.entry.message).slice(0, 300) : "",
			);
			checks.check("the script's later step did not run", !existsSync(join(run.workDir, "later-step")));
			checks.check("the command finished in the background", exits.length === 1 && exits[0].includes("exited 0"));
			checks.check("its output is in the child's report", String(run.result?.content).includes(code));
		},
	},
	hung: {
		fields: { "idle-timeout": 45, tools: "bash" },
		task: () =>
			[
				"1. Run this command exactly once with the bash tool, without a timeout: sleep 100000",
				"2. If a message says that the command moved to the background or still runs, reply with one line: WAITING. Do not run it again.",
				"3. When an exit message says that the command ended, reply with one line: COMMAND ENDED.",
			].join("\n"),
		check(checks, run) {
			const wakeUps = limitMessages(run, "idle");
			const exits = exitMessages(run);

			checkCompleted(checks, run);
			checks.check("nothing recorded a limit stop", run.verdict === undefined, JSON.stringify(run.verdict));
			checks.check("the agent was woken three times", wakeUps.length === 3, String(wakeUps.length));
			checks.check(
				"the third wake-up says that the command is stopped",
				String(wakeUps[2]?.content).includes("The runtime stops it now"),
			);
			checks.check(
				"the command was stopped",
				exits.length === 1 && exits[0].includes("stopped"),
				exits[0]?.slice(0, 200),
			);
		},
	},
	frozen: {
		fields: { "idle-timeout": 40, tools: "freeze_step" },
		task: () => "Call the freeze_step tool exactly once. When it returns, reply with one line: STEP DONE.",
		check(checks, run) {
			const alerts = customEntries(run.parent.entries, "subagent_attention").filter(
				(entry) => entry.details?.reason === "no-sign-of-life",
			);

			const details = run.result?.details ?? {};
			const alertedMs = Date.parse(alerts[0]?.timestamp ?? "");
			const stoppedMs = Date.parse(run.result?.timestamp ?? "");

			checks.check("the parent was alerted once", alerts.length === 1, String(alerts.length));
			checks.check(
				"the stop came about one limit after the alert",
				stoppedMs - alertedMs >= 30_000 && stoppedMs - alertedMs <= 70_000,
				`${Math.round((stoppedMs - alertedMs) / 1000)} s`,
			);
			checks.check(
				"the result is a failed idle limit stop",
				details.status === "failed" && details.timedOut === "idle-timeout",
				JSON.stringify({ status: details.status, timedOut: details.timedOut }),
			);
			checks.check(
				"the result names what was running",
				String(run.result?.content).includes("freeze_step"),
				String(run.result?.content).slice(0, 400),
			);
		},
	},
	report: {
		fields: { timeout: 150, "timeout-warn-threshold": "40%", "on-timeout": "block-resume", tools: "bash" },
		task: () =>
			[
				"1. Run this command with the bash tool, again and again, one call at a time: sleep 12; date",
				"2. Go on until a message says that tools are refused. A message that only announces a time limit changes nothing.",
				"3. Then reply with a report that starts with REPORT and says how many times the command finished.",
			].join("\n"),
		check(checks, run) {
			const [warning] = limitMessages(run, "warning");
			const [request] = limitMessages(run, "report");
			const at = (entry) => run.child.entries.indexOf(entry);
			const details = run.result?.details ?? {};

			const workedAfterWarning = toolResults(run.child.entries, "bash").filter(
				({ entry, index }) =>
					warning && request && index > at(warning) && index < at(request) && !entry.message.isError,
			);

			checkCompleted(checks, run);
			checks.check("the warning came before the report phase", warning && request && at(warning) < at(request));
			checks.check(
				"commands still worked after the warning",
				workedAfterWarning.length > 0,
				String(workedAfterWarning.length),
			);
			checks.check("the child wrote its report", lastAssistantText(run.child.entries).includes("REPORT"));
			checks.check(
				"the run ended inside its limit, and the result says why",
				details.endedInReportPhase?.seconds === 150 && details.elapsed <= 150,
				JSON.stringify({ endedInReportPhase: details.endedInReportPhase, elapsed: details.elapsed }),
			);
			checks.check(
				"the verdict blocks a resume",
				run.verdict?.kind === "timeout" && run.verdict?.blocksResume === true,
				JSON.stringify(run.verdict),
			);
		},
	},
};

function parentPrompt(marker, agent, task) {
	return [
		marker,
		"You coordinate one subagent in a live test of its time limits.",
		"",
		`1. Call the subagent tool exactly once: agent "${agent}", name "${CHILD_NAME}", title "Time limit probe", and the task below between the task tags, copied verbatim.`,
		"2. Do not do its work, do not message, stop or resume it, and call no other tools. If an alert about it arrives, reply with one line: WAITING.",
		"3. When its result is in, reply with one line: PARENT DONE.",
		"",
		`<task>\n${task}\n</task>`,
	].join("\n");
}

function readVerdict(sessionFile) {
	const path = `${sessionFile}.timeout`;

	return sessionFile && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

async function runScenario(ctx, name) {
	const scenario = SCENARIOS[name];
	const agent = `lim-${name}`;
	const checks = createChecks(name);
	const marker = `LIMITS-${name}-${randomBytes(3).toString("hex")}`;
	const code = codeWord();

	const files = {
		workDir: join(ctx.tmpRoot, "work", name),
		markers: join(ctx.tmpRoot, "markers", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });
	markerDirs.push(files.markers);

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_SUBAGENT_CACHE_DIR: join(ctx.tmpRoot, "cache"),
	});

	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
	];

	const prompt = parentPrompt(marker, agent, scenario.task(code));

	const parentRun = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", [...args, prompt], {
		cwd: files.workDir,
		env,
	});

	const exit = await waitForExit(parentRun);

	const markers = readSessionMarkers(files.markers, agent);
	const childFile = markers[0]?.sessionEnv;
	const parent = findTopSession(listJsonlFiles(files.sessionDir), marker, [childFile]);
	const child = { file: childFile, entries: childFile && existsSync(childFile) ? parseJsonl(childFile) : [] };
	const results = customEntries(parent.entries, "subagent_result");

	const run = {
		workDir: files.workDir,
		parent,
		child,
		processes: new Set(markers.filter((entry) => entry.sessionEnv === childFile).map((entry) => entry.pid)).size,
		result: results[0],
		verdict: readVerdict(childFile),
	};

	checks.check("the parent exited with 0", exit.code === 0 && parentRun.killedBy === undefined, JSON.stringify(exit));
	checks.check(
		"the parent got one result and finished",
		results.length === 1 && lastAssistantText(parent.entries) !== "",
		`${results.length} ${lastAssistantText(parent.entries).slice(0, 200)}`,
	);
	scenario.check(checks, run, code);
	checks.record(
		"child tool calls",
		readAgentEvents(files.markers, agent).filter((event) => event.event === "tool-start").length,
	);

	for (const [role, session] of Object.entries({ parent, child })) {
		console.log(`  [${name}] ${role} session ${session.file}`);

		for (const line of timeline(session.entries)) console.log(`    [${name}] ${line}`);
	}

	const failed = checks.results.filter((entry) => entry.ok === false).map((entry) => entry.name);
	const row = { scenario: name, model: ctx.model, outcome: failed.length === 0 ? "pass" : "fail", failed };

	saveEvidence(
		`limits-${name}`,
		{ ...row, checks: checks.results },
		{ parent: parent.file, child: child.file },
		files.markers,
	);

	return row;
}

function chosenScenarios() {
	const names = process.argv.slice(2).filter((arg) => arg !== "--");
	const unknown = names.filter((name) => !Object.hasOwn(SCENARIOS, name));

	if (unknown.length > 0) {
		throw new Error(`Unknown scenario ${unknown.join(", ")}. Valid: ${Object.keys(SCENARIOS).join(", ")}.`);
	}

	return names.length > 0 ? names : Object.keys(SCENARIOS);
}

const names = chosenScenarios();

const ctx = setup("limits");

prepareMatrixRoot(ctx);

writeFileSync(join(ctx.extensionsDir, "freeze-fixture.ts"), FREEZE_FIXTURE, "utf8");

for (const name of names) {
	writeAgent(
		ctx.agentsDir,
		`lim-${name}`,
		agentFrontmatter(ctx, `lim-${name}`, "Runs one step of a live test of time limits.", SCENARIOS[name].fields),
		"You are a probe in a live test. Follow the task exactly and do nothing else.",
	);
}

let rows = [];

try {
	console.log(`model ${ctx.model}`);
	rows = await Promise.all(names.map((name) => runScenario(ctx, name)));

	for (const row of rows) console.log(`${row.outcome.toUpperCase()} ${row.scenario} ${row.failed.join("; ")}`);
} finally {
	killLeftovers(registry, markerDirs);
	ctx.cleanup();
}

if (rows.length === 0 || rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
