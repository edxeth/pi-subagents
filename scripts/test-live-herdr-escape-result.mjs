#!/usr/bin/env node
/**
 * Live TUI scenario: Escape keeps a child's final result.
 *
 * A TUI parent launches a background child that reports at once, then parks in
 * a fixture tool (`hold_turn`) until it is aborted, so the child's result
 * reaches the parent as a queued steer. When the child's report is queued, the
 * harness presses Escape in the parent's pane. The parent's session must then
 * hold exactly one `subagent_result` entry for the child, after the stopped
 * run, and no new run may start; a follow-up prompt checks that the model reads
 * the recorded result.
 *
 * Needs Herdr and a model: PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1
 * PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking]. PI_SUBAGENT_LIVE_EVIDENCE_DIR,
 * when set, receives the parent and child session JSONL and a summary.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isJsonObject } from "../src/session/session-json.ts";
import {
	getAssistantTexts,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	rootIsolationBlankAssignments,
	rootIsolationUnsetFlags,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-escape-result";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const POLL_MS = 500;

const RUN_TIMEOUT_MS = 180_000;

/** Time for the parent's watcher to see the child exit and queue its report after the child's last message. */
const RESULT_QUEUE_GRACE_MS = 5000;

/** How long the parent must stay quiet after the stopped run settles: a run the report started would show by then. */
const NO_NEW_RUN_WINDOW_MS = 15_000;

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runHerdr(args) {
	return execFileSync("herdr", args, { cwd: repoRoot, encoding: "utf8", timeout: 10_000 });
}

function herdrResult(operation, args) {
	const envelope = JSON.parse(runHerdr(args));

	if (envelope?.error) throw new Error(`herdr ${operation} failed: ${JSON.stringify(envelope.error)}`);

	if (!isJsonObject(envelope?.result)) throw new Error(`herdr ${operation} returned no result`);

	return envelope.result;
}

function closeQuiet(kind, id) {
	if (!id) return;

	try {
		execFileSync("herdr", [kind, "close", id], { stdio: "ignore", timeout: 10_000 });
	} catch {}
}

function requireHerdr() {
	const status = JSON.parse(runHerdr(["status", "server", "--json"]));

	if (status.running !== true || status.compatible !== true) {
		throw new Error(`Herdr server is not ready: ${JSON.stringify(status)}`);
	}
}

function getScreen(paneId) {
	try {
		return runHerdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** The parent's fixture: a tool that holds the turn until Escape aborts it, and a log of run events. */
function writeParentFixture(ctx) {
	const path = join(ctx.tmpRoot, "hold-turn-fixture.ts");
	const log = join(ctx.snapshotsDir, "parent-events.jsonl");

	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
import { Type } from "typebox";
const log = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: Date.now(), ...entry }) + "\\n");
export default function (pi) {
  pi.on("agent_start", () => log({ event: "agent_start" }));
  pi.on("agent_settled", (event) => log({ event: "agent_settled", aborted: event.aborted }));
  pi.registerTool({
    name: "hold_turn",
    label: "Hold turn",
    description: "Keep working until the user interrupts you.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      log({ event: "hold_started" });
      await new Promise((done) => {
        if (signal?.aborted) done();
        signal?.addEventListener("abort", done, { once: true });
      });
      log({ event: "hold_aborted" });
      return { content: [{ type: "text", text: "interrupted" }], details: {} };
    },
  });
}
`,
		"utf8",
	);

	return { path, log };
}

function readEvents(log) {
	return existsSync(log) ? parseJsonl(log) : [];
}

function buildParentCommand(ctx, fixturePath) {
	const env = [
		rootIsolationBlankAssignments(),
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		// The parent must keep running after its async launch, so the report arrives mid-run.
		"PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1",
		"PI_SUBAGENT_MUX=herdr",
		"PI_SUBAGENT_HERDR_PLACEMENT=tab",
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(join(ctx.tmpRoot, "artifacts"))}`,
	].join(" ");

	const args = [
		"pi",
		"--model",
		shellQuote(ctx.model),
		"--no-approve",
		"--no-extensions",
		"-e",
		shellQuote(extensionSource),
		"-e",
		shellQuote(fixturePath),
		"--session-dir",
		shellQuote(ctx.sessionDir),
		"--no-context-files",
	].join(" ");

	return `cd ${shellQuote(ctx.workDir)} && env ${rootIsolationUnsetFlags()} ${env} ${args}`;
}

function findSession(sessionDir, predicate) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (predicate(events)) return { file, events };
	}

	return undefined;
}

function findParent(ctx, marker) {
	return findSession(ctx.sessionDir, (events) => getUserText(events).includes(marker));
}

function findChild(ctx, childName) {
	return findSession(ctx.sessionDir, (events) =>
		events.some(
			(event) =>
				event.type === "custom" &&
				event.customType === "pi-subagents_launch_metadata" &&
				event.data?.name === childName,
		),
	);
}

/** The parent's transcript entries that carry the child's report. */
function reportEntries(events, childMarker) {
	return events.filter(
		(event) =>
			event.type === "custom_message" &&
			event.customType === "subagent_result" &&
			JSON.stringify(event.content).includes(childMarker),
	);
}

async function submit(parentPane, isSubmitted) {
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		runHerdr(["pane", "send-keys", parentPane, "Enter"]);
		const settle = Date.now() + 8000;

		while (Date.now() < settle) {
			await sleep(POLL_MS);

			if (isSubmitted()) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${getScreen(parentPane)}`);
}

async function waitForStartup(parentPane) {
	const started = await pollUntil(
		() => (/escape interrupt|ctrl\+o|Model scope:/.test(getScreen(parentPane)) ? true : undefined),
		{ timeoutMs: 30_000, intervalMs: POLL_MS },
	);

	if (!started) throw new Error(`Parent Pi did not start:\n${getScreen(parentPane)}`);
}

/** Wait until the child's report must be queued: the parent holds its turn and the child has finished. */
async function waitForQueuedReport(ctx, fixture, childName, childMarker) {
	const ready = await pollUntil(
		() => {
			const held = readEvents(fixture.log).some((event) => event.event === "hold_started");
			const child = findChild(ctx, childName);

			return held && child && getAssistantTexts(child.events).some((text) => text.includes(childMarker))
				? child
				: undefined;
		},
		{ timeoutMs: RUN_TIMEOUT_MS, intervalMs: POLL_MS },
	);

	if (!ready) throw new Error("The parent never held its turn while the child finished.");

	await sleep(RESULT_QUEUE_GRACE_MS);

	return ready;
}

function assertOneReportAfterStoppedRun(parent, childMarker, fixture) {
	const reports = reportEntries(parent.events, childMarker);

	if (reports.length !== 1) throw new Error(`Expected one report entry after Escape, found ${reports.length}.`);

	const reportIndex = parent.events.indexOf(reports[0]);
	const later = parent.events.slice(reportIndex + 1).filter((event) => event.type === "message");

	if (later.length > 0) throw new Error(`The report was followed by new messages: ${JSON.stringify(later)}`);

	const settles = readEvents(fixture.log).filter((event) => event.event === "agent_settled");
	const starts = readEvents(fixture.log).filter((event) => event.event === "agent_start");
	const lastSettle = settles.at(-1);

	if (!lastSettle?.aborted) throw new Error(`The run did not end aborted: ${JSON.stringify(settles)}`);

	if (starts.some((event) => event.at > lastSettle.at)) throw new Error("A run started after the Escape.");
}

function saveEvidence(ctx, parent, child, summary) {
	const dir = process.env.PI_SUBAGENT_LIVE_EVIDENCE_DIR;

	if (!dir) return;
	mkdirSync(dir, { recursive: true });
	copyFileSync(parent.file, join(dir, "parent-session.jsonl"));

	if (child) copyFileSync(child.file, join(dir, "child-session.jsonl"));
	copyFileSync(join(ctx.snapshotsDir, "parent-events.jsonl"), join(dir, "parent-events.jsonl"));
	writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}

async function runLive(ctx) {
	const token = `${Date.now()}-${process.pid}`;
	const marker = `LIVE_ESCAPE_RESULT_${token}`;
	const childMarker = `CHILD_REPORT_${token}`;
	const followMarker = `FOLLOW_UP_${token}`;
	const agentName = `live-escape-result-${process.pid}`;
	const childName = `escape-child-${process.pid}`;
	const fixture = writeParentFixture(ctx);
	let parentPane = "";
	let parentTab = "";

	writeAgent(
		ctx.agentsDir,
		agentName,
		{
			name: agentName,
			description: "Live Escape result probe: replies at once.",
			mode: "background",
			async: "true",
			spawning: "false",
			tools: "read",
			"no-context-files": "true",
		},
		"Reply with the exact text your task asks for and stop. Do not call tools.",
	);

	try {
		const created = herdrResult("tab create", ["tab", "create", "--cwd", ctx.workDir, "--label", marker, "--no-focus"]);
		parentPane = created.root_pane?.pane_id ?? created.pane?.pane_id ?? "";
		parentTab = created.tab?.tab_id ?? "";

		if (!parentPane || !parentTab) throw new Error(`Herdr did not create the parent tab: ${JSON.stringify(created)}`);
		runHerdr(["pane", "run", parentPane, buildParentCommand(ctx, fixture.path)]);
		await waitForStartup(parentPane);

		const prompt =
			`${marker}: call subagent with name "${childName}", agent "${agentName}", title "Escape result probe", ` +
			`task "Reply exactly ${childMarker}". Then call hold_turn and keep working in it. Do nothing else.`;

		runHerdr(["pane", "send-text", parentPane, prompt]);
		await sleep(500);
		await submit(parentPane, () => Boolean(findParent(ctx, marker)));

		const child = await waitForQueuedReport(ctx, fixture, childName, childMarker);
		const before = findParent(ctx, marker);

		if (!before || reportEntries(before.events, childMarker).length !== 0) {
			throw new Error("Precondition failed: the report reached the transcript before Escape, so it was not queued.");
		}

		runHerdr(["pane", "send-keys", parentPane, "esc"]);

		const settled = await pollUntil(
			() =>
				readEvents(fixture.log).some((event) => event.event === "agent_settled" && event.aborted) ? true : undefined,
			{ timeoutMs: 30_000, intervalMs: POLL_MS },
		);

		if (!settled) throw new Error(`The parent did not stop after Escape:\n${getScreen(parentPane)}`);
		await sleep(NO_NEW_RUN_WINDOW_MS);

		const afterEscape = findParent(ctx, marker);
		assertOneReportAfterStoppedRun(afterEscape, childMarker, fixture);

		runHerdr(["pane", "send-text", parentPane, `Quote the child's report exactly, then write ${followMarker}.`]);
		await sleep(500);
		await submit(parentPane, () =>
			getAssistantTexts(findParent(ctx, marker)?.events ?? []).some((text) => text.includes(followMarker)),
		);

		const final = findParent(ctx, marker);
		const answer = getAssistantTexts(final.events).find((text) => text.includes(followMarker)) ?? "";
		const reportIndex = final.events.indexOf(reportEntries(final.events, childMarker)[0]);

		const parentWroteMarkerFirst = getAssistantTexts(final.events.slice(0, reportIndex)).some((text) =>
			text.includes(childMarker),
		);

		const summary = {
			model: ctx.model,
			// scripts/AGENTS.md: duplicate (parent did the child's work), clean_yield (child did it and the parent surfaced it).
			outcome: parentWroteMarkerFirst ? "duplicate" : answer.includes(childMarker) ? "clean_yield" : "auxiliary",
			reportEntriesAfterEscape: reportEntries(afterEscape.events, childMarker).length,
			reportEntriesAfterFollowUp: reportEntries(final.events, childMarker).length,
			modelQuotedReport: answer.includes(childMarker),
			parentEvents: readEvents(fixture.log),
		};

		saveEvidence(ctx, final, child, summary);

		if (summary.reportEntriesAfterFollowUp !== 1) {
			throw new Error(`The follow-up run repeated the report: ${summary.reportEntriesAfterFollowUp} entries.`);
		}

		if (!summary.modelQuotedReport) throw new Error(`The model did not read the recorded report: ${answer}`);
		console.log(
			`live Herdr Escape result ok: one report after the stopped run, no new run, read on the next prompt (${ctx.model})`,
		);
	} finally {
		closeQuiet("tab", parentTab);
		closeQuiet("pane", parentPane);
	}
}

async function main() {
	if (process.env[OPT_IN_ENV] !== "1" || !process.env[LIVE_MODEL_ENV]) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV}=provider/model[:thinking]. No Herdr surfaces were created.`,
		);

		return;
	}

	requireHerdr();
	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = setup("herdr-escape-result");
	ctx.workDir = join(ctx.tmpRoot, "work");
	mkdirSync(ctx.workDir, { recursive: true });

	try {
		await runLive(ctx);
	} finally {
		releaseLock();
		ctx.cleanup();
	}
}

await main();
