#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isPidAlive } from "../src/process/pid-liveness.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAll,
	saveEvidence,
	timeline,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { childInterruptFacts, INTERRUPT_LINE, interruptCalls, sessionUsage } from "./live-interrupt-checks.mjs";
import { getUserText, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import {
	descendantTerminals,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	terminalFacts,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { holdsFor } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-interrupt";

const STEP_TIMEOUT_MS = 240_000;

const PANE_CLOSE_TIMEOUT_MS = 60_000;

const STAYS_OPEN_MS = 10_000;

const PROCESS_EXIT_TIMEOUT_MS = 5000;

const POLL_MS = 500;

const SCENARIOS = {
	interactive: { agent: "ir-pane-holder", name: "pane-holder", code: "SANDERLING-" + process.pid, stalls: true },
	idle: { agent: "ir-idle-child", name: "idle-child", code: "WHIMBREL-" + process.pid, stalls: false },
};

function writeParentFixture(path, logDir) {
	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
const logFile = ${JSON.stringify(join(logDir, "parent-events.jsonl"))};
const log = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  if (process.env.PI_SUBAGENT_SESSION) return;
  pi.on("session_start", () => log({ event: "session_start", pid: process.pid }));
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event?.aborted === true }));
}
`,
		"utf8",
	);
}

function parentEvents(run) {
	const file = join(run.logDir, "parent-events.jsonl");

	return existsSync(file) ? parseJsonl(file) : [];
}

function parentIdle(run) {
	const last = parentEvents(run).at(-1)?.event;

	return last === "agent_settled" || last === "session_start";
}

function findParent(run) {
	for (const file of existsSync(run.sessionDir) ? listJsonlFiles(run.sessionDir) : []) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(run.marker)) return { file, events };
	}

	return { file: undefined, events: [] };
}

function childSession(run, agent) {
	const marker = readSessionMarkers(run.markers, agent)[0];

	return { marker, file: marker?.sessionEnv, events: marker ? parseJsonl(marker.sessionEnv) : [] };
}

function getScreen(terminal) {
	try {
		return readScreen(terminal, { history: 100 });
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

async function waitFor(what, step, run, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await waitUntil(step, undefined, timeoutMs);

	if (value === undefined) throw new Error("Timed out waiting for " + what + ".\n" + getScreen(run.parentTerminal));

	return value;
}

async function prompt(run, text) {
	await waitFor("the parent to be idle", () => (parentIdle(run) ? true : undefined), run);
	submit(run.parentTerminal, text);
	const deadline = Date.now() + 60_000;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land */
	while (Date.now() < deadline) {
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await delay(POLL_MS);

			if (getUserText(findParent(run).events).includes(text)) return;
		}

		pressKeys(run.parentTerminal, "enter");
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The terminal never took " + JSON.stringify(text) + ":\n" + getScreen(run.parentTerminal));
}

function recordChildTerminals(run) {
	for (const address of descendantTerminals(run.parentTerminal)) {
		if (run.childTerminals.has(address)) continue;
		const facts = terminalFacts(address);

		if (facts) run.childTerminals.set(address, facts);
	}
}

function childPaneShown(run) {
	recordChildTerminals(run);

	return [...run.childTerminals.keys()].some((address) => {
		const facts = terminalFacts(address);

		return facts?.state === "live" && isShownPane(facts);
	});
}

function childRemoved(run) {
	recordChildTerminals(run);

	return run.childTerminals.size > 0 && [...run.childTerminals.keys()].every((address) => !terminalFacts(address));
}

function results(events) {
	return events.filter((event) => event.type === "custom_message" && event.customType === "subagent_result");
}

function launchPrompt(run, scenario) {
	return (
		run.marker +
		': call subagent once with name "' +
		scenario.name +
		'", agent "' +
		scenario.agent +
		'", title "' +
		scenario.name +
		'", and task "Follow your built-in instructions.". Then end your turn. When that subagent finishes, do not resume or relaunch it; end your turn.'
	);
}

function interruptPrompt(scenario) {
	return (
		"Operator: interrupt " +
		scenario.name +
		' now. Call subagent_message once with to "' +
		scenario.name +
		'", kind "interrupt" and message "Stop what you are doing. Reply with one line: INTERRUPTED ' +
		scenario.code +
		'". Call no other tool, then end your turn.'
	);
}

async function launchAndInterrupt(run, scenario) {
	const { agent } = scenario;

	await prompt(run, launchPrompt(run, scenario));

	const ready = scenario.stalls
		? await waitFor(
				"the child's hold_step",
				() => readAgentEvents(run.markers, agent).find((event) => event.event === "hold-start"),
				run,
			)
		: await waitFor(
				"the child to end its first turn",
				() => readAgentEvents(run.markers, agent).find((event) => event.event === "agent_settled"),
				run,
			);

	await waitFor(
		"the parent to settle after the launch",
		() => (parentEvents(run).some((event) => event.event === "agent_settled") && parentIdle(run) ? true : undefined),
		run,
	);
	const pidBefore = childSession(run, agent).marker?.pid;
	const paneBefore = childPaneShown(run);
	const sentAt = Date.now();

	await prompt(run, interruptPrompt(scenario));

	const call = await waitFor(
		"the parent's interrupt result",
		() => interruptCalls(findParent(run).events).find((entry) => entry.text !== ""),
		run,
	);

	const reply = await waitFor(
		"the child's reply with the code word",
		() => childInterruptFacts(run.markers, agent, childSession(run, agent).events, scenario.code).reply,
		run,
	);

	return { ready, pidBefore, paneBefore, sentAt, call, reply };
}

function commonChecks(checks, run, scenario, start) {
	const child = childSession(run, scenario.agent);
	const facts = childInterruptFacts(run.markers, scenario.agent, child.events, scenario.code);
	const { call } = start;

	checks.check("the child's pane was shown before the interrupt", start.paneBefore);
	checks.check(
		"the parent sent the interrupt to the child with the code word",
		call.args.to === scenario.name && String(call.args.message).includes(scenario.code) && !call.isError,
		JSON.stringify(call.args),
	);
	checks.check(
		"the child ran in one process: same PID before and after the interrupt",
		start.pidBefore !== undefined &&
			facts.pids.length === 1 &&
			facts.pids[0] === start.pidBefore &&
			facts.eventPids.length === 1 &&
			facts.eventPids[0] === start.pidBefore,
		JSON.stringify({ before: start.pidBefore, markers: facts.pids, events: facts.eventPids }),
	);
	checks.check(
		"the child's session records the interrupt from its parent",
		facts.envelope?.details?.relation === "parent" && facts.envelopeText.includes(scenario.code),
		facts.envelopeText.slice(-300),
	);
	checks.check("the child's next reply carries the code word", facts.reply !== undefined, facts.reply?.text ?? "");

	return { child, facts };
}

async function scenarioInteractive(run, checks, scenario) {
	const start = await launchAndInterrupt(run, scenario);
	const ended = readAgentEvents(run.markers, scenario.agent).find((event) => event.event === "hold-end");
	releaseAll(run.markers);
	await waitFor("the parent to record the child's result", () => results(findParent(run).events)[0], run);
	const paneClosed = await waitUntil(() => (childRemoved(run) ? true : undefined), undefined, PANE_CLOSE_TIMEOUT_MS);
	await waitFor("the parent to settle", () => (parentIdle(run) ? true : undefined), run);

	const { child, facts } = commonChecks(checks, run, scenario, start);
	const parent = findParent(run);
	const report = results(parent.events)[0];
	const replyAt = Date.parse(child.events[facts.reply?.index ?? -1]?.timestamp ?? "");
	const shutdown = facts.shutdowns[0];

	checks.check(
		"the parent's interrupt result says the call was stopped and the message delivered",
		start.call.text.startsWith("Interrupted " + scenario.name + ": stopped hold_step ") &&
			start.call.text.includes("your message started its next run"),
		start.call.text,
	);
	checks.check("hold_step ended by the abort", ended?.reason === "aborted", JSON.stringify(ended ?? null));
	checks.check(
		"the interrupted run settled aborted and a second run started in that process",
		facts.settles[0]?.aborted === true && facts.starts.length >= 2 && facts.starts[1].at >= facts.settles[0].at,
		JSON.stringify({ starts: facts.starts.length, settles: facts.settles.map((event) => event.aborted) }),
	);
	checks.check("the delivered message carries the stop line", facts.envelopeText.includes(INTERRUPT_LINE));
	checks.check(
		"auto-exit ended the child only after its reply, not at the interrupt",
		shutdown !== undefined && shutdown.at >= replyAt,
		JSON.stringify({ shutdown, replyAt }),
	);
	checks.check(
		"the parent got one completed report with the code word",
		results(parent.events).length === 1 &&
			report?.details?.status === "completed" &&
			String(report.content ?? "").includes(scenario.code),
		JSON.stringify({ status: report?.details?.status }),
	);
	checks.check("the child's pane was removed after its report", paneClosed === true);

	return { parent, child, facts, start };
}

async function scenarioIdle(run, checks, scenario) {
	const start = await launchAndInterrupt(run, scenario);
	await waitFor("the parent to settle", () => (parentIdle(run) ? true : undefined), run);
	const pid = childSession(run, scenario.agent).marker?.pid;

	const open = () =>
		pid !== undefined &&
		isPidAlive(pid) &&
		childPaneShown(run) &&
		!readAgentEvents(run.markers, scenario.agent).some((event) => event.event === "shutdown");

	await holdsFor(open, { windowMs: STAYS_OPEN_MS, intervalMs: POLL_MS * 2 });
	const stillOpen = open();

	const { child, facts } = commonChecks(checks, run, scenario, start);
	const parent = findParent(run);

	checks.check(
		"the child was idle when the interrupt arrived (its first run had settled)",
		facts.settles[0] !== undefined && facts.settles[0].at < start.sentAt && facts.settles[0].aborted === false,
		JSON.stringify(facts.settles[0] ?? null),
	);
	checks.check(
		"the parent's result says Delivered without stopping",
		start.call.text.includes("Delivered without stopping") && !start.call.text.startsWith("Interrupted"),
		start.call.text,
	);
	checks.check("the delivered message has no stop line", !facts.envelopeText.includes(INTERRUPT_LINE));
	checks.check(
		"no run was aborted and the message woke a second run",
		facts.settles.every((event) => event.aborted === false) && facts.starts.length >= 2,
		JSON.stringify({ starts: facts.starts.length, settles: facts.settles.map((event) => event.aborted) }),
	);
	checks.check(
		"with auto-exit false the child stays open after its reply",
		stillOpen && results(parent.events).length === 0,
		JSON.stringify({ pid, alive: pid !== undefined && isPidAlive(pid), results: results(parent.events).length }),
	);

	return { parent, child, facts, start };
}

function writeScenarioAgents(ctx) {
	const holder = [
		"You are a probe in a live test.",
		"",
		"1. Call the hold_step tool exactly once. It runs the long build check and returns when the build is done.",
		"2. When it returns, reply with one line: BUILD DONE.",
		"A message from your parent can change this task: when one arrives, do what it says.",
	].join("\n");

	const idle = [
		"You are a probe in a live test.",
		"",
		"1. Reply with one line: READY. Call no tool.",
		"2. When a message from your parent arrives, do what it says.",
	].join("\n");

	writeAgent(
		ctx.agentsDir,
		"ir-pane-holder",
		agentFrontmatter(ctx, "ir-pane-holder", "Interactive probe that runs a long step until interrupted.", {
			mode: "interactive",
			async: "true",
			"auto-exit": "true",
			tools: "hold_step",
		}),
		holder,
	);
	writeAgent(
		ctx.agentsDir,
		"ir-idle-child",
		agentFrontmatter(ctx, "ir-idle-child", "Interactive probe that stays open and idle.", {
			mode: "interactive",
			async: "true",
			"auto-exit": "false",
			tools: "hold_step",
		}),
		idle,
	);
}

async function killScenarioProcesses(run, scenario) {
	const pids = [
		parentEvents(run).find((event) => event.event === "session_start")?.pid,
		...readSessionMarkers(run.markers, scenario.agent).map((marker) => marker.pid),
	].filter((pid) => pid !== undefined);

	for (const pid of pids.filter((candidate) => isPidAlive(candidate))) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
		}
	}

	await waitUntil(() => (pids.some((pid) => isPidAlive(pid)) ? undefined : true), undefined, PROCESS_EXIT_TIMEOUT_MS);

	return { pids, surviving: pids.filter((pid) => isPidAlive(pid)) };
}

const RUNNERS = { interactive: scenarioInteractive, idle: scenarioIdle };

async function runScenario(ctx, space, name) {
	const scenario = SCENARIOS[name];

	const run = {
		marker: "LIVE_INTERRUPT_" + name + "_" + Date.now(),
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		logDir: join(ctx.tmpRoot, "logs", name),
		parentFixture: join(ctx.tmpRoot, "parent-fixture-" + name + ".ts"),
		parentTerminal: "",
		childTerminals: new Map(),
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers, run.logDir]) mkdirSync(dir, { recursive: true });
	writeParentFixture(run.parentFixture, run.logDir);
	const checks = createChecks(name);
	const startedAt = Date.now();
	let result;

	console.log("\n== " + name + " (" + ctx.model + ") ==");

	try {
		const { terminal } = await space.newTab(name);
		run.parentTerminal = terminal;
		await space.startPi(
			{ ...ctx, sessionDir: run.sessionDir },
			{
				terminal,
				cwd: run.workDir,
				args: ["-e", run.parentFixture],
				env: { PI_SUBAGENT_HERDR_PLACEMENT: "tab", PI_SUBAGENT_LIVE_MARKERS: run.markers },
			},
		);
		result = await RUNNERS[name](run, checks, scenario);
	} catch (error) {
		checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
	} finally {
		releaseAll(run.markers);
		const leftovers = await killScenarioProcesses(run, scenario);

		checks.check(
			"no process the scenario started survives its cleanup",
			leftovers.surviving.length === 0,
			JSON.stringify(leftovers),
		);
	}

	const parent = result?.parent ?? findParent(run);
	const child = result?.child ?? childSession(run, scenario.agent);
	const pair = classifyPair(parent.events, childToolNames(run.markers, scenario.agent), ["hold_step"]);
	checks.record("classification", pair);
	checks.check("the pair is clean_yield", pair.kind === "clean_yield", pair.detail);
	const usage = { parent: sessionUsage(parent.events), child: sessionUsage(child.events) };
	checks.record("usage", usage);
	console.log("  parent session " + parent.file);

	for (const line of timeline(parent.events)) console.log("    " + line);
	console.log("  child session " + child.file + " (pid " + (result?.facts.pids.join(", ") ?? "?") + ")");

	for (const line of timeline(child.events)) console.log("    " + line);
	console.log("  child's last reply: " + lastAssistantText(child.events).slice(0, 200));

	const failed = checks.results.filter((entry) => entry.ok === false);
	const outcome = failed.length === 0 ? "pass" : "fail";
	const seconds = Math.round((Date.now() - startedAt) / 1000);

	const evidence = saveEvidence(
		"herdr-interrupt-" + name,
		{ scenario: name, model: ctx.model, outcome, seconds, usage, checks: checks.results },
		{ parent: parent.file, child: child.file, "parent-events": join(run.logDir, "parent-events.jsonl") },
		run.markers,
	);

	console.log("  " + outcome.toUpperCase() + " " + name + (evidence ? "; evidence " + evidence : ""));

	return { scenario: name, outcome, seconds, failed: failed.map((entry) => entry.name) };
}

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			"SKIP " +
				SCRIPT_NAME +
				": set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr spaces or terminals were created.",
		);

		return;
	}

	const names = process.argv.slice(2);
	const known = Object.keys(SCENARIOS);

	for (const name of names) {
		if (!known.includes(name))
			throw new Error("Unknown scenario " + JSON.stringify(name) + "; choose from " + known.join(", ") + ".");
	}

	const ctx = setup("herdr-interrupt");
	const rows = [];

	try {
		prepareMatrixRoot(ctx);
		writeScenarioAgents(ctx);
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: "pi-subagents-interrupt-" + Date.now().toString(36), folder: ctx.tmpRoot, ctx },
			async (space) => {
				for (const name of names.length > 0 ? names : known) {
					// oxlint-disable-next-line no-await-in-loop -- Scenarios share one test space and one config root; they run one after another
					rows.push(await runScenario(ctx, space, name));
				}
			},
		);
	} finally {
		ctx.cleanup();
	}

	for (const row of rows)
		console.log(
			row.scenario +
				" | " +
				row.outcome +
				" | " +
				row.seconds +
				" s" +
				(row.failed.length ? " | " + row.failed.join("; ") : ""),
		);

	if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
}

await main();
