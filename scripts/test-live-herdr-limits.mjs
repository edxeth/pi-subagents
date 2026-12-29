#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isPidAlive } from "../src/process/pid-liveness.ts";
import {
	agentFrontmatter,
	createChecks,
	findTopSession,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	resultText,
	saveEvidence,
	timeline,
	toolCallNames,
	toolResults,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { getUserText, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import {
	createDescendantLog,
	isShownPane,
	pressKeys,
	readScreen,
	submit,
	terminalFacts,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { holdsFor } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-limits";

const STEP_TIMEOUT_MS = 180_000;

const PERSON_IDLE_SECONDS = 60;

const FROZEN_IDLE_SECONDS = 40;

const REPORT_TIMEOUT_SECONDS = 100;

const PROCESS_END_TIMEOUT_MS = 20_000;

const FROZEN_STOP_TIMEOUT_MS = 120_000;

const LIMITS_WAITED = 3;

const WAIT_MARGIN_MS = 25_000;

const FORM_TITLE = "Which colour does the live test use?";

const DIALOG_TITLE = "Does the live test go on?";

const PROBE_BODY = "You are a probe in a live test. Follow the task exactly and do nothing else.";

// WARNING: freeze_step waits without a child process: a synchronous child ends with the pane, and the "frozen" subagent then wakes up and quits by itself.
const FIXTURE_SOURCE = `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const markers = process.env.PI_SUBAGENT_LIVE_MARKERS;
const agent = process.env.PI_SUBAGENT_AGENT;

function log(event) {
	appendFileSync(join(markers, "limits-fixture.jsonl"), JSON.stringify({ ...event, at: Date.now() }) + "\\n");
}

function tool(name, description, execute) {
	return {
		name,
		label: name,
		description,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async (_id, _params, signal, _onUpdate, ctx) => ({
			content: [{ type: "text", text: await execute(signal, ctx) }],
			details: {},
		}),
	};
}

export default function (pi) {
	if (!markers || !process.env.PI_SUBAGENT_SESSION) return;

	pi.registerTool(
		tool("ask_user", "Asks the person at this terminal which colour to use, and returns the answer.", async (_signal, ctx) => {
			log({ event: "opened" });
			const answer = await ctx.ui.select("${FORM_TITLE}", ["Red", "Blue"]);
			log({ event: "closed", answer: answer ?? null });
			return "The person chose: " + answer;
		}),
	);

	pi.registerTool(
		tool("freeze_step", "Runs the long step of the task and returns when it is done.", async () => {
			log({ event: "frozen" });
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000);
			return "Freeze step done.";
		}),
	);

	let dialogOpened = false;
	pi.on("turn_start", async (_event, ctx) => {
		if (agent !== "lim-dialog" || dialogOpened) return;
		dialogOpened = true;
		log({ event: "opened" });
		const answer = await ctx.ui.confirm("${DIALOG_TITLE}", "Nothing else runs while this is open.");
		log({ event: "closed", answer });
	});
}
`;

function customEntries(entries, customType) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === customType);
}

function limitMessages(events) {
	return customEntries(events, "subagent_limit");
}

function seconds(ms) {
	return Math.round(ms / 100) / 10;
}

function findParent(run) {
	const { file, entries } = findTopSession(listJsonlFiles(run.sessionDir), run.marker, [childMarker(run)?.sessionEnv]);

	return { file, events: entries };
}

function childMarker(run) {
	return readSessionMarkers(run.markers, run.agent)[0];
}

function childSession(run) {
	const file = childMarker(run)?.sessionEnv;

	return { file, events: file ? parseJsonl(file) : [] };
}

function childPids(run) {
	return [
		...new Set([
			...readSessionMarkers(run.markers, run.agent).map((marker) => marker.pid),
			...readAgentEvents(run.markers, run.agent).map((event) => event.pid),
		]),
	];
}

function fixtureEvent(run, name) {
	return parseJsonl(join(run.markers, "limits-fixture.jsonl")).find((entry) => entry.event === name);
}

function readPid(file) {
	return existsSync(file) ? Number(readFileSync(file, "utf8")) || undefined : undefined;
}

function results(run) {
	return customEntries(findParent(run).events, "subagent_result");
}

function alerts(run) {
	return customEntries(findParent(run).events, "subagent_attention");
}

function parentPidOf(pid) {
	return Number(spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout) || undefined;
}

function waitForEnd(probe) {
	return waitUntil(() => (probe() ? Date.now() : undefined), undefined, FROZEN_STOP_TIMEOUT_MS);
}

async function watchFrozenEnd(run, launcherPid) {
	const [paneRemovedAt, processGoneAt, launcherGoneAt, result] = await Promise.all([
		waitForEnd(() => childTerminalsRemoved(run)),
		waitForEnd(() => !childPids(run).some((pid) => isPidAlive(pid))),
		waitForEnd(() => !isPidAlive(launcherPid)),
		waitUntil(() => results(run)[0], undefined, FROZEN_STOP_TIMEOUT_MS),
	]);

	return { paneRemovedAt, processGoneAt, launcherGoneAt, result };
}

async function waitForStep(run, what, step, timeoutMs = STEP_TIMEOUT_MS) {
	const value = await waitUntil(
		() => {
			run.log.update();

			return step();
		},
		undefined,
		timeoutMs,
	);

	if (value === undefined) {
		throw new Error(`Timed out waiting for ${what}.\n${readScreen(run.parentTerminal, { history: 60 })}`);
	}

	return value;
}

async function typeInto(terminal, text, recorded) {
	submit(terminal, text);
	const deadline = Date.now() + 60_000;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land */
	while (Date.now() < deadline) {
		if (await waitUntil(() => (recorded() ? true : undefined), undefined, 8000)) return;
		pressKeys(terminal, "enter");
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The terminal never took ${JSON.stringify(text)}:\n${readScreen(terminal, { history: 60 })}`);
}

function childTerminal(run) {
	run.log.update();

	return [...run.log.entries.values()][0]?.first;
}

function paneIsOpen(run) {
	const [pid] = childPids(run);
	const facts = terminalFacts(childTerminal(run)?.address ?? "");

	return (
		facts?.state === "live" &&
		isShownPane(facts) &&
		isPidAlive(pid) &&
		!readAgentEvents(run.markers, run.agent).some((event) => event.event === "shutdown")
	);
}

function childTerminalsRemoved(run) {
	run.log.update();

	return (
		run.log.entries.size > 0 && [...run.log.entries.keys()].every((address) => terminalFacts(address) === undefined)
	);
}

function waitForPaneRemoval(run) {
	return waitForStep(run, "the child's pane to be removed", () =>
		childTerminalsRemoved(run) ? Date.now() : undefined,
	);
}

async function waitOutLimits(run, checks, quietFrom) {
	const windowMs = LIMITS_WAITED * PERSON_IDLE_SECONDS * 1000 + WAIT_MARGIN_MS;

	const undisturbed = await holdsFor(
		() =>
			paneIsOpen(run) &&
			limitMessages(childSession(run).events).length === 0 &&
			alerts(run).length === 0 &&
			results(run).length === 0,
		{ windowMs: quietFrom + windowMs - Date.now(), intervalMs: 1000 },
	);

	const waited = seconds(Date.now() - quietFrom);
	const messages = limitMessages(childSession(run).events);

	checks.check(
		`for more than ${LIMITS_WAITED} limits nothing disturbed the child`,
		undisturbed && waited > LIMITS_WAITED * PERSON_IDLE_SECONDS,
		`${waited} s`,
	);
	checks.check(
		"the child got no limit message",
		messages.length === 0,
		messages.map((entry) => entry.details),
	);
	checks.check(
		"the parent got no alert",
		alerts(run).length === 0,
		alerts(run).map((entry) => entry.details),
	);
	checks.check("the parent got no result, so nothing stopped the child", results(run).length === 0);
	checks.check("the child's pane is open", paneIsOpen(run));
	run.times.waitedSeconds = waited;
}

async function checkStillAnswers(run, checks) {
	const code = `HERE-${randomBytes(3).toString("hex").toUpperCase()}`;
	const { address } = childTerminal(run);
	const prompt = `Reply with exactly one line: ${code}`;

	await typeInto(address, prompt, () => getUserText(childSession(run).events).includes(prompt));

	const answered = await waitUntil(
		() => (lastAssistantText(childSession(run).events).includes(code) ? true : undefined),
		undefined,
		STEP_TIMEOUT_MS,
	);

	checks.check("the child answers a prompt typed into its pane", answered === true);
	checks.check("the pane stays open after that answer", paneIsOpen(run));
	checks.check("one process ran the child from start to end", childPids(run).length === 1, childPids(run));
}

async function waitForChildSettle(run) {
	const settled = await waitForStep(run, "the child to end its turn", () =>
		readAgentEvents(run.markers, run.agent).find((event) => event.event === "agent_settled"),
	);

	return settled.at;
}

async function checkOpenPrompt(run, checks, { title, keys, answer }) {
	const opened = await waitForStep(run, "the dialog to open", () => fixtureEvent(run, "opened"));
	const { address } = await waitForStep(run, "the child's terminal", () => childTerminal(run));

	await waitForStep(run, "the dialog on the screen", () => (readScreen(address).includes(title) ? true : undefined));
	await waitOutLimits(run, checks, opened.at);
	checks.check(
		"the dialog is still open",
		readScreen(address).includes(title) && fixtureEvent(run, "closed") === undefined,
	);
	pressKeys(address, ...keys);
	const closed = await waitForStep(run, "the dialog to close", () => fixtureEvent(run, "closed"));

	checks.check("the dialog took the person's answer", closed.answer === answer, closed.answer);
	await waitForChildSettle(run);
}

const SCENARIOS = {
	person: {
		fields: { "auto-exit": "false", "idle-timeout": PERSON_IDLE_SECONDS, tools: "read" },
		task: () => "Reply with one line: READY. Call no tool.",
		async run(run, checks) {
			await waitOutLimits(run, checks, await waitForChildSettle(run));
			await checkStillAnswers(run, checks);
		},
	},
	form: {
		fields: { "auto-exit": "false", "idle-timeout": PERSON_IDLE_SECONDS, tools: "ask_user" },
		task: () => "Call the ask_user tool exactly once. Then reply with one line: COLOUR, then the colour it returned.",
		async run(run, checks) {
			await checkOpenPrompt(run, checks, { title: FORM_TITLE, keys: ["down", "enter"], answer: "Blue" });
			checks.check(
				"the child went on with the answer",
				lastAssistantText(childSession(run).events).includes("Blue"),
				lastAssistantText(childSession(run).events),
			);
			await checkStillAnswers(run, checks);
		},
	},
	dialog: {
		fields: { "auto-exit": "false", "idle-timeout": PERSON_IDLE_SECONDS, tools: "read" },
		task: () => "Reply with one line: READY. Call no tool.",
		async run(run, checks) {
			await checkOpenPrompt(run, checks, { title: DIALOG_TITLE, keys: ["enter"], answer: true });
			const started = readAgentEvents(run.markers, run.agent).filter((event) => event.event === "tool-start");

			checks.check("no tool ran while the dialog was open", started.length === 0, started);
			await checkStillAnswers(run, checks);
		},
	},
	report: {
		fields: { "auto-exit": "false", timeout: REPORT_TIMEOUT_SECONDS, tools: "bash" },
		task: (run) =>
			[
				`1. Run this command exactly once with the bash tool, without a timeout: echo $$ > ${join(run.markers, "command.pid")}; sleep 400; touch ${join(run.workDir, "command-finished")}`,
				"2. When a message asks for your final report, reply with a report that starts with REPORT and says what happened to the command. Call no tool for it.",
			].join("\n"),
		async run(run, checks) {
			const commandPid = await waitForStep(run, "the command to start", () =>
				readPid(join(run.markers, "command.pid")),
			);

			const [result] = await waitForStep(run, "the child's result", () =>
				results(run).length > 0 ? results(run) : undefined,
			);

			const removedAt = await waitForPaneRemoval(run);

			const child = childSession(run);
			const details = result.details ?? {};
			const verdictFile = `${child.file}.timeout`;
			const verdict = existsSync(verdictFile) ? JSON.parse(readFileSync(verdictFile, "utf8")) : undefined;
			const requests = limitMessages(child.events).filter((entry) => entry.details?.limit === "report");
			const [command] = toolResults(child.events, "bash");
			const shutdown = readAgentEvents(run.markers, run.agent).find((event) => event.event === "shutdown");
			const terminals = [...run.log.entries.values()].map((entry) => entry.first);
			const startedAt = Date.parse(result.timestamp) - details.elapsed * 1000;

			Object.assign(run.times, {
				elapsedSeconds: details.elapsed,
				reportRequestedAfterSeconds: seconds(Date.parse(requests[0]?.timestamp ?? "") - startedAt),
				childShutdownAfterSeconds: seconds((shutdown?.at ?? Number.NaN) - startedAt),
				paneRemovedAfterSeconds: seconds(removedAt - startedAt),
			});
			checks.check(
				"one terminal, shown as a pane, for the whole run",
				terminals.length === 1 && isShownPane(terminals[0]),
				terminals.map((facts) => facts.address),
			);
			checks.check("one process ran the child from start to end", childPids(run).length === 1, childPids(run));
			checks.check("the child was asked for its report once", requests.length === 1, requests.length);
			checks.check(
				"the running command was cancelled",
				command?.entry.message.isError === true &&
					!isPidAlive(commandPid) &&
					!existsSync(join(run.workDir, "command-finished")),
				command ? resultText(command.entry.message).slice(0, 200) : "no bash result",
			);
			checks.check(
				"the child wrote its report, and the parent got it",
				lastAssistantText(child.events).includes("REPORT") && String(result.content).includes("REPORT"),
			);
			checks.check(
				"the child ended itself before the limit, and its pane went away",
				shutdown !== undefined && run.times.paneRemovedAfterSeconds < REPORT_TIMEOUT_SECONDS,
				run.times,
			);
			checks.check(
				"the result is completed and says that the time limit ended the run",
				details.status === "completed" &&
					details.endedInReportPhase?.seconds === REPORT_TIMEOUT_SECONDS &&
					details.timedOut === undefined &&
					details.mode === "interactive",
				{ status: details.status, endedInReportPhase: details.endedInReportPhase, timedOut: details.timedOut },
			);
			checks.check("the verdict beside the session names the timeout", verdict?.kind === "timeout", verdict);
		},
	},
	frozen: {
		fields: { "auto-exit": "false", "idle-timeout": FROZEN_IDLE_SECONDS, tools: "freeze_step" },
		task: () => "Call the freeze_step tool exactly once. When it returns, reply with one line: STEP DONE.",
		async run(run, checks) {
			const frozen = await waitForStep(run, "the child to freeze", () => fixtureEvent(run, "frozen"));
			const launcherPid = parentPidOf(childPids(run)[0]);
			const alert = await waitForStep(run, "the parent's alert", () => alerts(run)[0]);
			const alertedMs = Date.parse(alert.timestamp);
			const openAtAlert = terminalFacts(childTerminal(run).address)?.state === "live";
			const sinceAlert = (ms) => (ms === undefined ? undefined : seconds(ms - alertedMs));

			const { paneRemovedAt, processGoneAt, launcherGoneAt, result } = await watchFrozenEnd(run, launcherPid);

			const details = result?.details ?? {};
			const stoppedMs = result === undefined ? undefined : Date.parse(result.timestamp);

			Object.assign(run.times, {
				alertAfterFreezeSeconds: seconds(alertedMs - frozen.at),
				paneRemovedAfterAlertSeconds: sinceAlert(paneRemovedAt),
				processGoneAfterAlertSeconds: sinceAlert(processGoneAt),
				launcherGoneAfterAlertSeconds: sinceAlert(launcherGoneAt),
				resultAfterAlertSeconds: sinceAlert(stoppedMs),
			});
			checks.check("the pane was closed", paneRemovedAt !== undefined, run.times);
			checks.check("the parent got the result of the stop", result !== undefined, run.times);
			checks.check(
				"the parent was alerted once, about the missing sign of life",
				alerts(run).length === 1 && alert.details?.reason === "no-sign-of-life",
				alerts(run).map((entry) => entry.details?.reason),
			);
			checks.check("the pane was still open at the alert", openAtAlert);
			checks.check(
				"the stop came about one limit after the alert",
				stoppedMs - alertedMs >= (FROZEN_IDLE_SECONDS - 10) * 1000 &&
					stoppedMs - alertedMs <= (FROZEN_IDLE_SECONDS + 30) * 1000,
				run.times,
			);
			checks.check("the child never wrote a limit message", limitMessages(childSession(run).events).length === 0);
			checks.check(
				"the frozen process and its launcher ended after their pane",
				childPids(run).length === 1 && processGoneAt !== undefined && launcherGoneAt !== undefined,
				{ pids: childPids(run), launcherPid, ...run.times },
			);
			checks.check(
				"the result is a failed idle limit stop, confirmed",
				details.status === "failed" &&
					details.timedOut === "idle-timeout" &&
					details.timeoutKillFailed === undefined &&
					details.mode === "interactive",
				{
					status: details.status,
					timedOut: details.timedOut,
					timeoutKillFailed: details.timeoutKillFailed,
					mode: details.mode,
				},
			);
			checks.check(
				"the result names the tool that was running",
				String(result?.content).includes("freeze_step"),
				String(result?.content).slice(0, 400),
			);
		},
	},
	"kill-frozen": {
		fields: { "auto-exit": "false", tools: "freeze_step" },
		task: () => "Call the freeze_step tool exactly once. When it returns, reply with one line: STEP DONE.",
		async run(run, checks) {
			await waitForStep(run, "the child to freeze", () => fixtureEvent(run, "frozen"));
			const launcherPid = parentPidOf(childPids(run)[0]);
			const prompt = `Now stop it: call the subagent_kill tool once with id "${run.childName}", then reply with one line: KILLED.`;

			await typeInto(run.parentTerminal, prompt, () => getUserText(findParent(run).events).includes(prompt));

			const killed = await waitForStep(
				run,
				"the parent's subagent_kill call",
				() => toolResults(findParent(run).events, "subagent_kill")[0]?.entry,
			);

			const { paneRemovedAt, processGoneAt, launcherGoneAt, result } = await watchFrozenEnd(run, launcherPid);
			const sinceKill = (ms) => (ms === undefined ? undefined : seconds(ms - Date.parse(killed.timestamp)));

			Object.assign(run.times, {
				paneRemovedAfterKillSeconds: sinceKill(paneRemovedAt),
				processGoneAfterKillSeconds: sinceKill(processGoneAt),
				launcherGoneAfterKillSeconds: sinceKill(launcherGoneAt),
				resultAfterKillSeconds: result && sinceKill(Date.parse(result.timestamp)),
			});
			checks.check("the pane was closed", paneRemovedAt !== undefined, run.times);
			checks.check(
				"the frozen process and its launcher ended after their pane",
				childPids(run).length === 1 && processGoneAt !== undefined && launcherGoneAt !== undefined,
				{ pids: childPids(run), launcherPid, ...run.times },
			);
			checks.check(
				"the parent got the result of a cancelled run",
				result?.details?.status === "cancelled",
				result?.details?.status,
			);
		},
	},
};

function launchPrompt(run, task) {
	return [
		`${run.marker}: you coordinate one subagent in a live test of its time limits.`,
		`Call the subagent tool exactly once: agent "${run.agent}", name "${run.childName}", title "Time limit probe", and the task below between the task tags, copied verbatim.`,
		"Right after the launch, reply with one line: LAUNCHED. Do not launch it a second time, do not do its work, do not message, stop or resume it, and call no other tools. If an alert about it arrives, reply with one line: WAITING. When its result is in, reply with one line: PARENT DONE.",
		`<task>${task}</task>`,
	].join("\n");
}

async function killScenarioProcesses(run) {
	const owned = [
		readPid(join(run.markers, "parent.pid")),
		...childPids(run),
		readPid(join(run.markers, "command.pid")),
	].filter((pid) => pid !== undefined);

	for (const pid of owned) {
		if (!isPidAlive(pid)) continue;

		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if (error?.code !== "ESRCH") throw error;
		}
	}

	await waitUntil(() => (owned.some((pid) => isPidAlive(pid)) ? undefined : true), undefined, PROCESS_END_TIMEOUT_MS);

	return owned.filter((pid) => isPidAlive(pid));
}

async function runScenario(ctx, space, name) {
	const scenario = SCENARIOS[name];

	const run = {
		agent: `lim-${name}`,
		childName: `${name}-probe`,
		marker: `LIVE-LIMITS-${name}-${randomBytes(3).toString("hex")}`,
		workDir: join(ctx.tmpRoot, "work", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		markers: join(ctx.tmpRoot, "markers", name),
		parentTerminal: "",
		log: undefined,
		times: {},
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers]) mkdirSync(dir, { recursive: true });
	const parentFixture = join(ctx.tmpRoot, `parent-pid-${name}.ts`);

	writeFileSync(
		parentFixture,
		`import { writeFileSync } from "node:fs";
export default function () {
	if (!process.env.PI_SUBAGENT_SESSION) writeFileSync(${JSON.stringify(join(run.markers, "parent.pid"))}, String(process.pid));
}
`,
		"utf8",
	);
	const checks = createChecks(name);

	try {
		const { terminal } = await space.newTab(name);

		run.parentTerminal = terminal;
		run.log = createDescendantLog(terminal);
		await space.startPi(
			{ ...ctx, sessionDir: run.sessionDir },
			{
				terminal,
				cwd: run.workDir,
				args: ["-e", parentFixture],
				env: { PI_SUBAGENT_HERDR_PLACEMENT: "tab", PI_SUBAGENT_LIVE_MARKERS: run.markers },
			},
		);
		await typeInto(terminal, launchPrompt(run, scenario.task(run)), () => findParent(run).file !== undefined);
		await scenario.run(run, checks);
	} catch (error) {
		checks.check("the scenario ran to its end", false, error instanceof Error ? error.message : String(error));
	} finally {
		const surviving = await killScenarioProcesses(run);

		checks.check("no process of the scenario survives its cleanup", surviving.length === 0, surviving);
	}

	const parent = findParent(run);
	const child = childSession(run);
	const launches = toolCallNames(parent.events).filter((tool) => tool === "subagent").length;

	checks.check("the parent model launched its child once", launches === 1, launches);
	checks.record("measured times", run.times);

	for (const [role, session] of Object.entries({ parent, child })) {
		console.log(`  [${name}] ${role} session ${session.file}`);

		for (const line of timeline(session.events)) console.log(`    [${name}] ${line}`);
	}

	const failed = checks.results.filter((entry) => entry.ok === false).map((entry) => entry.name);
	const row = { scenario: name, model: ctx.model, outcome: failed.length === 0 ? "pass" : "fail", failed };

	saveEvidence(
		`herdr-limits-${name}`,
		{ ...row, times: run.times, checks: checks.results },
		{ parent: parent.file, child: child.file },
		run.markers,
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

async function main() {
	if (process.env.PI_SUBAGENT_ALLOW_LIVE_WINDOWS !== "1" || !process.env.PI_SUBAGENT_LIVE_MODEL) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const names = chosenScenarios();
	const ctx = setup("herdr-limits");

	try {
		prepareMatrixRoot(ctx);
		writeFileSync(join(ctx.extensionsDir, "limits-fixture.ts"), FIXTURE_SOURCE, "utf8");

		for (const name of names) {
			const agent = `lim-${name}`;
			const fields = { mode: "interactive", async: "true", ...SCENARIOS[name].fields };

			writeAgent(
				ctx.agentsDir,
				agent,
				agentFrontmatter(ctx, agent, "Runs one step of a live test of time limits.", fields),
				PROBE_BODY,
			);
		}

		const rows = await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: `pi-subagents-limits-${Date.now().toString(36)}`, folder: ctx.tmpRoot, ctx },
			(space) => Promise.all(names.map((name) => runScenario(ctx, space, name))),
		);

		for (const row of rows) console.log(`${row.outcome.toUpperCase()} ${row.scenario} ${row.failed.join("; ")}`);

		if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
	} finally {
		ctx.cleanup();
	}
}

await main();
