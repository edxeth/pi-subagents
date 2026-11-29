#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
	classifyPair,
	createChecks,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	saveEvidence,
	timeline,
	toolCallNames,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { sessionUsage } from "./live-interrupt-checks.mjs";
import {
	announce,
	errorLineOf,
	fileToolCalls,
	JOBS_AGENT,
	JOBS_CHILD,
	jobsChildTask,
	jobsParentPrompt,
	jobsReady,
	rawHeaderShown,
	reportField,
	reportLine,
	runFacts,
	statusCalls,
	statusSummary,
	token,
	writeJobFixtures,
	writeStatusAgents,
} from "./live-status-checks.mjs";
import { getUserText, listJsonlFiles, parseJsonl, setup } from "./live-test-common.mjs";
import { pressKeys, readScreen, submit, terminalStatus, withHerdrAppSpace } from "./live-test-herdr-app.mjs";
import { createRootTeardown } from "./live-test-teardown.mjs";
import { setTimeout as delay } from "node:timers/promises";

const SCRIPT_NAME = "test-live-herdr-status";

const STEP_TIMEOUT_MS = 6 * 60_000;

const POLL_MS = 500;

const SCREEN_READ_TRIES = 3;

const VIEWPORT_TOP_LINES = 20;

const MAX_PAGES = 30;

const SETTLE_LIMIT_MS = 5000;

const JOB_A_SECONDS = Number(process.env.PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS ?? "90");

function findParent(run) {
	for (const file of listJsonlFiles(run.sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(run.marker)) return { file, events };
	}

	return { file: undefined, events: [] };
}

function childSession(run) {
	const markers = readSessionMarkers(run.markers, JOBS_AGENT);
	const file = markers[0]?.sessionEnv;

	return { file, pids: markers.map((marker) => marker.pid), events: file ? parseJsonl(file) : [] };
}

function screenOf(terminal) {
	const failures = [];

	for (let attempt = 1; attempt <= SCREEN_READ_TRIES; attempt++) {
		const startedAt = Date.now();

		try {
			return readScreen(terminal);
		} catch (error) {
			failures.push("screen read " + attempt + " failed after " + (Date.now() - startedAt) + " ms: " + String(error));
			console.log("  screen " + failures.at(-1));
		}
	}

	return failures.join("\n");
}

async function waitFor(what, step, run) {
	const value = await waitUntil(step, undefined, STEP_TIMEOUT_MS);

	if (value === undefined)
		throw new Error("Timed out waiting for " + what + ".\n" + screenOf(run.terminal).slice(-3000));

	return value;
}

function parentIdle(run) {
	return ["idle", "done"].includes(terminalStatus(run.terminal) ?? "");
}

async function prompt(run, text) {
	submit(run.terminal, text);
	const deadline = Date.now() + 60_000;

	/* oxlint-disable no-await-in-loop -- Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land */
	while (Date.now() < deadline) {
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await delay(POLL_MS);

			if (findParent(run).file) return;
		}

		pressKeys(run.terminal, "enter");
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error("The terminal never took the prompt:\n" + screenOf(run.terminal).slice(-3000));
}

function saveCapture(run, name, text) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) {
		console.log("  capture " + name + ":\n" + text);

		return undefined;
	}

	const target = join(dir, "herdr-status-jobs", "captures");
	mkdirSync(target, { recursive: true });
	const path = join(target, name + ".txt");
	writeFileSync(path, text, "utf8");
	run.captures[name] = path;

	return path;
}

function viewportTop(screen) {
	return screen.split("\n").slice(0, VIEWPORT_TOP_LINES).join("\n");
}

async function settledScreen(run, before) {
	let last;

	const settled = await waitUntil(
		() => {
			const now = screenOf(run.terminal);
			const stable = viewportTop(now) !== viewportTop(before) && viewportTop(now) === viewportTop(last ?? "");
			last = now;

			return stable ? now : undefined;
		},
		undefined,
		SETTLE_LIMIT_MS,
	);

	return settled ?? last;
}

async function capturePages(run) {
	const first = screenOf(run.terminal);
	pressKeys(run.terminal, "ctrl+end");
	let page = await settledScreen(run, "");

	const pages = [page];

	for (let index = 0; index < MAX_PAGES && !page.includes(run.marker); index++) {
		pressKeys(run.terminal, "pgup");
		// oxlint-disable-next-line no-await-in-loop -- each page is read after the previous key took effect
		const next = await settledScreen(run, page);

		if (viewportTop(next) === viewportTop(page)) break;
		page = next;
		pages.unshift(page);
	}

	pressKeys(run.terminal, "ctrl+end");

	return {
		first,
		text: pages.map((text, index) => "=== page " + (index + 1) + "/" + pages.length + " ===\n" + text).join("\n"),
	};
}

function statusBlockFacts(screen) {
	return {
		statusHeads: (screen.match(/▸ Status/g) ?? []).length,
		jobRows: [...new Set(screen.match(/job j-[0-9a-f]+/g) ?? [])],
		running: screen.includes("⏵"),
		failed: screen.includes("✗"),
		rawHeader: rawHeaderShown(screen),
	};
}

async function scenario(run, checks) {
	await prompt(run, jobsParentPrompt(run.marker, jobsChildTask(run.fixtures)).replaceAll("\n", " "));
	const ready = await waitFor("the child's jobs and hold_step", () => jobsReady(run.markers, run.fixtures), run);
	checks.record("jobs", { a: ready.jobA.id, b: ready.jobB.id, bExit: ready.jobB.exitCode });
	await waitFor("the parent to be idle after the launch", () => (parentIdle(run) ? true : undefined), run);

	const note = announce(
		findParent(run).file,
		run.markers,
		JOBS_AGENT,
		JOBS_CHILD + ": both of my background jobs are started; I am waiting in hold_step.",
		run.workDir,
	);

	checks.record("note to the parent", note ?? null);

	const report = await waitFor(
		"the parent's STATUS REPORT",
		() => reportLine(findParent(run).events, "STATUS REPORT"),
		run,
	);

	await waitFor("the parent to be idle after its report", () => (parentIdle(run) ? true : undefined), run);

	const shutPages = await capturePages(run);
	const collapsed = shutPages.text;
	saveCapture(run, "collapsed", collapsed);
	saveCapture(run, "collapsed-viewport", shutPages.first);
	const beforeExpand = screenOf(run.terminal);
	pressKeys(run.terminal, "ctrl+o");
	await settledScreen(run, beforeExpand);
	const expanded = (await capturePages(run)).text;
	saveCapture(run, "expanded", expanded);
	pressKeys(run.terminal, "ctrl+o");

	const shut = statusBlockFacts(collapsed);
	const open = statusBlockFacts(expanded);
	checks.record("collapsed screen", shut);
	checks.record("expanded screen", open);
	checks.check("the collapsed screen shows Status blocks", shut.statusHeads > 0, String(shut.statusHeads));
	checks.check(
		"the collapsed screen shows both job rows",
		[ready.jobA.id, ready.jobB.id].every((id) => shut.jobRows.includes("job " + id)),
		JSON.stringify(shut.jobRows),
	);
	checks.check("the collapsed screen shows the running and the failed icon", shut.running && shut.failed, "");
	checks.check("the collapsed screen shows no raw data header", !shut.rawHeader, "");
	checks.check(
		"the expanded screen shows Status blocks and job rows",
		open.statusHeads > 0 && open.jobRows.length > 0,
		"",
	);
	checks.check("the expanded screen shows no raw data header", !open.rawHeader, "");
	checks.check("Ctrl+O changed the screen", expanded !== collapsed, "");

	releaseAgent(run.markers, JOBS_AGENT);
	await waitFor(
		"the child's report and PARENT DONE",
		() => (reportLine(findParent(run).events, "PARENT DONE") ? true : undefined),
		run,
	);

	return { report };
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

	const ctx = setup("herdr-status");
	const teardown = createRootTeardown({ tmpRoot: ctx.tmpRoot, configDir: ctx.configDir, removeRoot: ctx.cleanup });
	const facts = runFacts();

	const run = {
		marker: token("ST"),
		workDir: join(ctx.tmpRoot, "work"),
		sessionDir: join(ctx.tmpRoot, "sessions", "jobs"),
		markers: join(ctx.tmpRoot, "markers"),
		fixtures: writeJobFixtures(join(ctx.tmpRoot, "fixtures"), facts, JOB_A_SECONDS),
		terminal: "",
		captures: {},
	};

	for (const dir of [run.workDir, run.sessionDir, run.markers]) mkdirSync(dir, { recursive: true });
	const checks = createChecks("jobs-tui");
	const startedAt = Date.now();
	let report;

	console.log("\n== jobs-tui (" + ctx.model + ") ==");

	try {
		prepareMatrixRoot(ctx);
		writeStatusAgents(ctx);
		await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: "pi-subagents-status-" + Date.now().toString(36), folder: ctx.tmpRoot, ctx },
			async (space) => {
				const { terminal } = await space.newTab("status");
				run.terminal = terminal;
				await space.startPi(
					{ ...ctx, sessionDir: run.sessionDir },
					{
						terminal,
						cwd: run.workDir,
						args: ["--exclude-tools", "edit,write"],
						env: { PI_SUBAGENT_LIVE_MARKERS: run.markers },
					},
				);

				try {
					({ report } = await scenario(run, checks));
				} catch (error) {
					checks.check("scenario ran to the end", false, error instanceof Error ? error.message : String(error));
				}
			},
		);
	} finally {
		releaseAgent(run.markers, JOBS_AGENT);
		const parent = findParent(run);
		const child = childSession(run);
		const calls = statusCalls(parent.events);
		report ??= reportLine(parent.events, "STATUS REPORT");
		checks.check("the report names exit code 3", /^3\b/.test(reportField(report, "exit") ?? ""), report ?? "");
		checks.check(
			"the report has job B's error line",
			(reportField(report, "error") ?? "").includes(facts.table),
			JSON.stringify({ expected: errorLineOf(facts), got: reportField(report, "error") }),
		);
		checks.check(
			"the report has job A's code word",
			(reportField(report, "code") ?? "").includes(facts.codeWord),
			JSON.stringify({ expected: facts.codeWord, got: reportField(report, "code") }),
		);
		checks.check(
			"the parent opened a job",
			calls.some((call) => call.opensJob),
			JSON.stringify(calls.map((call) => call.args)),
		);
		const fileCalls = fileToolCalls(parent.events);
		checks.check("the parent used no file tool", fileCalls.length === 0, JSON.stringify(fileCalls));
		checks.record("status calls and bytes", statusSummary(calls));
		const holdEnds = readAgentEvents(run.markers, JOBS_AGENT).filter((event) => event.event === "hold-end");
		checks.check(
			"the child's hold_step ended by the release",
			holdEnds[0]?.reason === "released",
			JSON.stringify(holdEnds),
		);

		// WARNING: a background_command start runs as the session's bash call, so tool events show bash; classify the model's calls.
		const pair = classifyPair(parent.events, toolCallNames(child.events), [
			"background_command",
			"hold_step",
			"subagent_done",
		]);

		checks.record("classification", pair);
		const usage = { parent: sessionUsage(parent.events), child: sessionUsage(child.events) };
		checks.record("usage", usage);
		console.log("  parent session " + parent.file);

		for (const line of timeline(parent.events)) console.log("    " + line);
		console.log("  child session " + child.file + " (pid " + child.pids.join(", ") + ")");

		for (const line of timeline(child.events)) console.log("    " + line);
		const failed = checks.results.filter((entry) => entry.ok === false);
		const outcome = failed.length === 0 ? "pass" : "fail";

		const evidence = saveEvidence(
			"herdr-status-jobs",
			{
				scenario: "jobs-tui",
				model: ctx.model,
				outcome,
				seconds: Math.round((Date.now() - startedAt) / 1000),
				usage,
				facts,
				captures: run.captures,
				checks: checks.results,
			},
			{ parent: parent.file, child: child.file },
			run.markers,
		);

		console.log("  " + outcome.toUpperCase() + " jobs-tui" + (evidence ? "; evidence " + evidence : ""));

		if (outcome !== "pass") process.exitCode = 1;

		for (const failure of await teardown.run()) console.error("teardown: " + failure);
	}
}

await main();
