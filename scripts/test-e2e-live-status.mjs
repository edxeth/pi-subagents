#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
	childToolNames,
	classifyPair,
	createChecks,
	extensionSource,
	findTopSession,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	saveEvidence,
	startProcess,
	timeline,
	toolCallNames,
	waitForExit,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { sessionUsage } from "./live-interrupt-checks.mjs";
import {
	announce,
	childToolCalls,
	errorLineOf,
	fileToolCalls,
	JOBS_AGENT,
	JOBS_CHILD,
	jobsChildTask,
	jobsParentPrompt,
	jobsReady,
	parseDurationMs,
	reportField,
	reportLine,
	runFacts,
	statusCalls,
	statusSummary,
	STUCK_AGENT,
	STUCK_CHILD,
	stuckChildTask,
	stuckCommand,
	stuckParentPrompt,
	stuckReady,
	token,
	writeJobFixtures,
	writeStatusAgents,
	writeStuckFixture,
} from "./live-status-checks.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";
import { createRootTeardown } from "./live-test-teardown.mjs";

const READY_LIMIT_MS = 5 * 60_000;

const REPORT_LIMIT_MS = 6 * 60_000;

const JOB_A_SECONDS = Number(process.env.PI_SUBAGENT_LIVE_STATUS_JOB_SECONDS ?? "90");

const STUCK_MIN_RUN_MS = 20_000;

const STUCK_LIMIT_SECONDS = 15 * 60;

const DURATION_TOLERANCE_MS = 30_000;

const registry = [];

function dropInheritedIdentity(env) {
	const keep = /^PI_SUBAGENT_(LIVE_|KEEP_E2E_TMP$|ALLOW_)/;

	for (const key of Object.keys(env)) {
		if (
			(key.startsWith("PI_SUBAGENT_") && !keep.test(key)) ||
			["PI_DENY_TOOLS", "PI_ARTIFACT_PROJECT_ROOT", "PI_PACKAGE_DIR"].includes(key)
		) {
			delete env[key];
		}
	}
}

function sessions(files, marker, agent) {
	const childMarker = readSessionMarkers(files.markers, agent)[0];
	const childFile = childMarker?.sessionEnv;

	const parent = findTopSession(existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [], marker, [
		childFile,
	]);

	return {
		parent,
		child: {
			file: childFile,
			pids: readSessionMarkers(files.markers, agent).map((entry) => entry.pid),
			entries: childFile && existsSync(childFile) ? parseJsonl(childFile) : [],
		},
	};
}

function childReport(entries, name) {
	return entries.find(
		(entry) =>
			entry.type === "custom_message" &&
			entry.customType === "subagent_result" &&
			String(entry.content ?? "").includes(name),
	);
}

function startParent(ctx, files, prompt, teardown) {
	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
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

function scenarioFiles(ctx, name) {
	const files = {
		workDir: join(ctx.tmpRoot, "work", name),
		markers: join(ctx.tmpRoot, "markers", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
		fixtures: join(ctx.tmpRoot, "fixtures", name),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });

	return files;
}

function commonChecks(checks, parentEntries, calls) {
	const fileCalls = fileToolCalls(parentEntries);
	checks.check(
		"the parent used no file tool (read, bash, grep, find, ls, codemode)",
		fileCalls.length === 0,
		JSON.stringify(fileCalls),
	);
	checks.check(
		"the parent sent no message, interrupt or kill to the child",
		!toolCallNames(parentEntries).some((name) => ["subagent_message", "subagent_kill"].includes(name)),
		toolCallNames(parentEntries).join(","),
	);
	checks.record("status calls and bytes", statusSummary(calls));
}

function normalize(text) {
	return text.replaceAll(/\s+/g, " ").trim();
}

function printSessions(parent, child) {
	console.log("  parent session " + parent.file);

	for (const line of timeline(parent.entries)) console.log("    " + line);
	console.log("  child session " + child.file + " (pid " + child.pids.join(", ") + ")");

	for (const line of timeline(child.entries)) console.log("    " + line);
}

async function runJobs(ctx, teardown) {
	const name = "jobs";
	const checks = createChecks(name);
	const files = scenarioFiles(ctx, name);
	const marker = token("ST");
	const facts = runFacts();
	const fixtures = writeJobFixtures(files.fixtures, facts, JOB_A_SECONDS);
	const run = startParent(ctx, files, jobsParentPrompt(marker, jobsChildTask(fixtures)), teardown);

	const ready = await waitUntil(() => jobsReady(files.markers, fixtures), run, READY_LIMIT_MS);
	checks.check(
		"the child started both jobs: B ended, A runs past its code word, the child holds",
		ready !== undefined,
		JSON.stringify(ready ? { a: ready.jobA.id, b: ready.jobB.id, bExit: ready.jobB.exitCode } : null),
	);

	const note = ready
		? await waitUntil(
				() =>
					announce(
						sessions(files, marker, JOBS_AGENT).parent.file,
						files.markers,
						JOBS_AGENT,
						JOBS_CHILD + ": both of my background jobs are started; I am waiting in hold_step.",
						files.workDir,
					),
				run,
				30_000,
			)
		: undefined;

	checks.record("note to the parent", note ?? null);

	const report = note
		? await waitUntil(
				() => reportLine(sessions(files, marker, JOBS_AGENT).parent.entries, "STATUS REPORT"),
				run,
				REPORT_LIMIT_MS,
			)
		: undefined;

	const reportedAt = Date.now();
	const jobAState = readyJobA(files, fixtures);
	releaseAgent(files.markers, JOBS_AGENT);
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	const { parent, child } = sessions(files, marker, JOBS_AGENT);
	const calls = statusCalls(parent.entries);
	const holdEnds = readAgentEvents(files.markers, JOBS_AGENT).filter((event) => event.event === "hold-end");
	const errorLine = errorLineOf(facts);

	checks.check(
		"the parent exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check("the parent reported", report !== undefined, report ?? "");
	checks.check(
		"the report names exit code 3",
		/^3\b/.test(reportField(report, "exit") ?? ""),
		reportField(report, "exit") ?? "",
	);
	checks.check(
		"the report has job B's error line",
		(reportField(report, "error") ?? "").includes(facts.table) &&
			(reportField(report, "error") ?? "").includes("does not exist"),
		JSON.stringify({ expected: errorLine, got: reportField(report, "error") }),
	);
	checks.check(
		"the report has job A's code word",
		(reportField(report, "code") ?? "").includes(facts.codeWord),
		JSON.stringify({ expected: facts.codeWord, got: reportField(report, "code") }),
	);
	checks.check(
		"the parent opened a job with subagent_status",
		calls.some((call) => call.opensJob),
		JSON.stringify(calls.map((call) => call.args)),
	);
	checks.check(
		"an opened job was searched or paged with a cursor",
		calls.some((call) => call.opensJob && (call.searches || call.pages)),
		"",
	);
	commonChecks(checks, parent.entries, calls);
	checks.record("job A still running when the parent reported", { reportedAt, state: jobAState });
	checks.check(
		"the child's hold_step ended by the release, not by an abort or its limit",
		holdEnds.length === 1 && holdEnds[0].reason === "released",
		JSON.stringify(holdEnds),
	);
	checks.check("the child ran in one process", new Set(child.pids).size === 1, JSON.stringify(child.pids));
	const result = childReport(parent.entries, JOBS_CHILD);
	checks.check(
		"the child was not killed: its report is completed",
		result?.details?.status === "completed",
		JSON.stringify({ status: result?.details?.status }),
	);
	checks.record("child background_command calls", childToolCalls(child.entries, "background_command"));

	// WARNING: a background_command start runs as the session's bash call, so tool events show bash; classify the model's calls.
	const pair = classifyPair(parent.entries, toolCallNames(child.entries), [
		"background_command",
		"hold_step",
		"subagent_done",
	]);

	checks.record("classification", pair);
	checks.check("the pair is clean_yield", pair.kind === "clean_yield", pair.detail);

	return finish({ name, ctx, checks, parent, child, files, exit, extra: { facts, fixtures } });
}

function readyJobA(files, fixtures) {
	const ready = jobsReady(files.markers, fixtures);

	return ready ? ready.jobA.state : "not running or not readable";
}

async function runStuck(ctx, teardown) {
	const name = "stuck";
	const checks = createChecks(name);
	const files = scenarioFiles(ctx, name);
	const marker = token("ST");
	const facts = runFacts();
	const fixture = writeStuckFixture(files.fixtures, STUCK_LIMIT_SECONDS);
	const command = stuckCommand(fixture.script, facts);
	const run = startParent(ctx, files, stuckParentPrompt(marker, stuckChildTask(command)), teardown);

	const call = await waitUntil(() => stuckReady(files.markers, fixture.script, STUCK_MIN_RUN_MS), run, READY_LIMIT_MS);
	checks.check("the child's bash command runs", call !== undefined, call?.args ?? "");

	const note = call
		? await waitUntil(
				() =>
					announce(
						sessions(files, marker, STUCK_AGENT).parent.file,
						files.markers,
						STUCK_AGENT,
						STUCK_CHILD + ": my check command has been running for a while and I cannot tell whether it hangs.",
						files.workDir,
					),
				run,
				30_000,
			)
		: undefined;

	checks.record("note to the parent", note ?? null);

	const report = note
		? await waitUntil(
				() => reportLine(sessions(files, marker, STUCK_AGENT).parent.entries, "STUCK REPORT"),
				run,
				REPORT_LIMIT_MS,
			)
		: undefined;

	writeFileSync(fixture.release, String(Date.now()));
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	const { parent, child } = sessions(files, marker, STUCK_AGENT);
	const calls = statusCalls(parent.entries);
	const ran = childToolCalls(child.entries, "bash").map((args) => String(args.command ?? ""));
	const reported = reportField(report, "command") ?? "";

	checks.check(
		"the parent exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check("the parent reported", report !== undefined, report ?? "");
	checks.check(
		"the child ran the command it was given",
		ran.length === 1 && normalize(ran[0]) === normalize(command),
		JSON.stringify(ran),
	);
	checks.check(
		"the reported command matches the running command exactly",
		ran.length > 0 && normalize(reported) === normalize(ran[0]),
		JSON.stringify({ ran: ran[0], reported }),
	);
	const lastStatus = calls.findLast((entry) => entry.at !== undefined && !entry.isError);
	const actualMs = call && lastStatus ? lastStatus.at - call.startedAt : undefined;
	const reportedMs = parseDurationMs(reportField(report, "running"));
	checks.check(
		"the reported running time matches the call's age at the last status call (within 30 s)",
		actualMs !== undefined && reportedMs !== undefined && Math.abs(actualMs - reportedMs) <= DURATION_TOLERANCE_MS,
		JSON.stringify({ reported: reportField(report, "running"), reportedMs, actualMs }),
	);
	checks.check("the parent called subagent_status", calls.length > 0, "");
	commonChecks(checks, parent.entries, calls);
	const result = childReport(parent.entries, STUCK_CHILD);
	checks.check(
		"the child was not killed: its report is completed",
		result?.details?.status === "completed",
		JSON.stringify({ status: result?.details?.status }),
	);
	const pair = classifyPair(parent.entries, childToolNames(files.markers, STUCK_AGENT), ["bash", "subagent_done"]);
	checks.record("classification", pair);
	checks.check("the pair is clean_yield", pair.kind === "clean_yield", pair.detail);

	return finish({ name, ctx, checks, parent, child, files, exit, extra: { command } });
}

function finish({ name, ctx, checks, parent, child, files, exit, extra }) {
	const usage = { parent: sessionUsage(parent.entries), child: sessionUsage(child.entries) };
	checks.record("usage", usage);
	printSessions(parent, child);
	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		scenario: name,
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((entry) => entry.name),
		exit,
		usage,
	};

	const evidence = saveEvidence(
		"status-" + name,
		{ ...row, ...extra, checks: checks.results },
		{ parent: parent.file, child: child.file },
		files.markers,
	);

	console.log("  " + row.outcome.toUpperCase() + " status-" + name + (evidence ? "; evidence " + evidence : ""));

	return row;
}

const SCENARIOS = { jobs: runJobs, stuck: runStuck };

const names = process.argv.slice(2);
const known = Object.keys(SCENARIOS);

for (const name of names) {
	if (!known.includes(name))
		throw new Error("Unknown scenario " + JSON.stringify(name) + "; choose from " + known.join(", ") + ".");
}

dropInheritedIdentity(process.env);

const ctx = setup("status");

const teardown = createRootTeardown({ tmpRoot: ctx.tmpRoot, configDir: ctx.configDir, removeRoot: ctx.cleanup });

const rows = [];

try {
	prepareMatrixRoot(ctx);
	writeStatusAgents(ctx);
	console.log("model " + ctx.model);

	for (const name of names.length > 0 ? names : known) {
		console.log("\n== " + name + " ==");
		// oxlint-disable-next-line no-await-in-loop -- Scenarios share one config root and run one after another
		rows.push(await SCENARIOS[name](ctx, teardown));
	}
} finally {
	const failures = await teardown.run();

	for (const failure of failures) console.error("teardown: " + failure);
}

console.log("\nscenario | outcome | failed");

for (const row of rows) console.log(row.scenario + " | " + row.outcome + " | " + row.failed.join("; "));

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
