#!/usr/bin/env node
/**
 * Live check of issue 17: a background parent's child reports while the parent streams the text that ends its turn.
 *
 * A real `pi -p` root launches `rm-coordinator`, a background auto-exit agent with `spawning: rm-kid`. The
 * coordinator launches `rm-kid` and then writes a long numbered list with no tool call, which ends its turn. The kid
 * answers at once, so its report reaches the coordinator while the list streams: Pi queues the report and starts
 * another turn with it inside the same run. The coordinator must answer the report with a `GOT RESULT` line, and the
 * root must get that answer as the coordinator's result. Before the fix, the root's watcher took the list for the
 * coordinator's final answer and stopped it (SIGTERM) while it answered, so the root got the list.
 *
 * Variants (`VARIANT`, default both):
 * - `mixed-batch`: the coordinator's launch shares its batch with a `read` call, so no coordinator-only stop ends its
 *   turn (the default environment);
 * - `opt-out`: the launch alone, with `PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1`.
 *
 * The verdict (`live-report-race-judge.mjs`) reads the root's and the coordinator's session JSONL and a race log: a
 * logging-only extension in the run's config extensions folder records each process's assistant replies, report
 * starts and `agent_end`s. The race happened when Pi took a report of the kid in right after a reply with no tool call
 * and no `agent_end` came between (the list, or any other such reply); a report delivered during the durable turn's
 * hold comes after an `agent_end` and does not count. A run is `answered` when an answer with GOT RESULT and KID-DONE
 * follows that report and the root's result for the coordinator holds the answer; `lost` when no answer follows it;
 * `not-exercised` when the race did not happen; `unreadable` when a session or the log is missing.
 *
 * Environment:
 * - PI_SUBAGENT_LIVE_MODEL (required): provider/model[:thinking], for the root, the coordinator and the kid.
 * - PI_SUBAGENT_LIVE_REPO: the checkout whose src/index.ts the root loads and whose pi-subagents the children get
 *   (default: this checkout); a checkout of the baseline commit shows the loss. Its scripts/live-test-common.mjs builds
 *   the run.
 * - RUNS: runs per variant, one after another (default 1).
 * - OUT: a JSONL file that gets one line per run, with the run's session files copied to `<OUT>.sessions/<variant>-<n>/`.
 *
 * The exit status is 1 when a run lost the report, had a reply other than the answer, or could not be read. A run that
 * did not enter the race neither passes nor fails; run it again.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] [PI_SUBAGENT_LIVE_REPO=<checkout>] [VARIANT=<variant>]
 *   [RUNS=n] [OUT=<file>] node scripts/test-e2e-live-report-mid-stream.mjs
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	COORDINATOR,
	entryText,
	judgeRaceRun,
	KID,
	KID_REPLY,
	RACE_LOG_ENV,
	RACE_OBSERVER_SOURCE,
} from "./live-report-race-judge.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";

const ownRepo = resolve(import.meta.dirname, "..");

const VARIANTS = ["mixed-batch", "opt-out"];

/** Long enough that the kid's report comes in while the list streams. */
const LIST_LINES = 100;

/** The answer to the report takes several seconds to write: longer than the watcher's 1 s grace and its poll. */
const ANSWER_FACTS = 15;

const model = requireLiveTestModel();

const repo = resolve(process.env.PI_SUBAGENT_LIVE_REPO || ownRepo);

const common = join(repo, "scripts", "live-test-common.mjs");

if (!existsSync(join(repo, "src", "index.ts")) || !existsSync(common)) {
	throw new Error(
		`PI_SUBAGENT_LIVE_REPO=${repo} is not a pi-subagents checkout (src/index.ts, scripts/live-test-common.mjs).`,
	);
}

const variants = process.env.VARIANT ? [process.env.VARIANT] : VARIANTS;

for (const variant of variants) {
	if (!VARIANTS.includes(variant)) {
		throw new Error(`Unknown VARIANT ${JSON.stringify(variant)}; choose from ${VARIANTS.join(", ")}.`);
	}
}

const runs = Number(process.env.RUNS ?? "1");

if (!Number.isInteger(runs) || runs < 1)
	throw new Error(`RUNS must be a whole number of at least 1: ${process.env.RUNS}`);

const out = process.env.OUT ? resolve(process.env.OUT) : undefined;

// That checkout's setup and root environment build the run, as the busy-parent benchmark does.
const { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } = await import(pathToFileURL(common).href);

/** A token, so the root's session is found by text without matching another run's. */
function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function coordinatorBody(variant, notesFile) {
	const launch =
		variant === "mixed-batch"
			? `1. In ONE assistant message, make two tool calls together: the subagent tool with agent "${KID}", name "${KID}", title "Probe kid", task "go"; and the read tool with path "${notesFile}".`
			: `1. Call the subagent tool once: agent "${KID}", name "${KID}", title "Probe kid", task "go".`;

	return [
		"You are a probe in a live test. Follow these steps exactly.",
		"",
		launch,
		`2. After the tool results return, call no tool. Reply with a numbered list of ${LIST_LINES} different one-line facts about the ocean, numbered 1 to ${LIST_LINES}. This ends your turn.`,
		`3. When the result of ${KID} arrives, reply with a first line GOT RESULT: followed by the text of that result, then a numbered list of ${ANSWER_FACTS} different one-line facts about rivers. Call no tool.`,
	].join("\n");
}

function rootPrompt(marker) {
	return [
		marker,
		`Call the subagent tool exactly once with agent "${COORDINATOR}", name "${COORDINATOR}", title "Report race probe", task "Run your steps." Do not call any other tool.`,
		"When its result arrives, reply with its line that starts with GOT RESULT, or with NO RESULT when it has none, and stop.",
	].join("\n");
}

function writeAgents(ctx, variant, notesFile) {
	const { model: modelId, thinking } = splitLiveTestModel(model);
	const shared = { model: modelId, thinking, mode: "background", "auto-exit": "true" };

	writeAgent(
		ctx.agentsDir,
		COORDINATOR,
		{ name: COORDINATOR, description: "Launches a kid, then streams a long list.", ...shared, spawning: KID },
		coordinatorBody(variant, notesFile),
	);
	writeAgent(
		ctx.agentsDir,
		KID,
		{ name: KID, description: "Answers at once.", ...shared, spawning: "false" },
		`Reply with exactly one line: ${KID_REPLY}. Call no tool.`,
	);
}

/** The sessions of a run: each child's by the agent of its launch metadata, the root's by the run's marker. */
function readSessions(tmpRoot, marker) {
	const sessions = {};

	for (const file of listJsonlFiles(tmpRoot)) {
		const entries = parseJsonl(file);
		const metadata = entries.find((entry) => entry.customType === "pi-subagents_launch_metadata")?.data;

		if (metadata?.agent) sessions[metadata.agent] = { file, entries };
		else if (entries.some((entry) => entry.message?.role === "user" && entryText(entry).includes(marker))) {
			sessions.root = { file, entries };
		}
	}

	return sessions;
}

/** Copy the run's sessions and race log beside OUT. */
function saveEvidence(files, label) {
	if (!out) return undefined;
	const dir = `${out}.sessions/${label}`;
	mkdirSync(dir, { recursive: true });

	for (const [name, file] of Object.entries(files)) {
		if (file && existsSync(file)) copyFileSync(file, join(dir, `${name}-${basename(file)}`));
	}

	return dir;
}

function runOnce(variant, index) {
	const ctx = setup(`report-mid-stream-${variant}`, { modelOverride: model });
	const marker = token("RACE");
	const startedAt = Date.now();

	try {
		// A child gets the spawning tools from the config root's extensions folder (scripts/AGENTS.md).
		symlinkSync(repo, join(ctx.extensionsDir, "pi-subagents"), "dir");
		// The coordinator and the kid load the race observer from there too; the root runs with --no-extensions.
		writeFileSync(join(ctx.extensionsDir, "report-race-observer.ts"), RACE_OBSERVER_SOURCE);
		const raceLog = join(ctx.tmpRoot, "race-log.jsonl");
		const notesFile = join(ctx.tmpRoot, "ocean-notes.txt");
		writeFileSync(notesFile, "Notes for the probe.\n");
		writeAgents(ctx, variant, notesFile);
		const baseEnv = { ...process.env };
		delete baseEnv.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;

		const extraEnv = { [RACE_LOG_ENV]: raceLog };

		if (variant === "opt-out") extraEnv.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN = "1";

		const env = buildRootPiEnv(ctx.configDir, baseEnv, extraEnv);

		let failure;

		try {
			execFileSync(
				process.env.PI_E2E_PI_BIN ?? "pi",
				[
					"-p",
					"--model",
					model,
					"--no-extensions",
					"-e",
					join(repo, "src", "index.ts"),
					"--session-dir",
					ctx.sessionDir,
					rootPrompt(marker),
				],
				{
					cwd: ctx.tmpRoot,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					env,
					timeout: LIVE_PI_RUN_TIMEOUT_MS,
					killSignal: "SIGKILL",
				},
			);
		} catch (error) {
			failure = error instanceof Error ? error.message.slice(0, 300) : String(error);
		}

		const sessions = readSessions(ctx.tmpRoot, marker);
		const events = existsSync(raceLog) ? parseJsonl(raceLog) : [];
		const verdict = judgeRaceRun({ coordinator: sessions[COORDINATOR], root: sessions.root, events });

		const files = {
			root: sessions.root?.file,
			coordinator: sessions[COORDINATOR]?.file,
			kid: sessions[KID]?.file,
			"race-log": raceLog,
		};

		const row = {
			variant,
			run: index,
			model,
			repo,
			wallMs: Date.now() - startedAt,
			failure,
			...verdict,
			files,
			saved: saveEvidence(files, `${variant}-${index}`),
		};

		if (out) appendFileSync(out, `${JSON.stringify(row)}\n`);
		console.log(JSON.stringify(row));

		return row;
	} finally {
		ctx.cleanup();
	}
}

const rows = [];

for (const variant of variants) {
	for (let index = 1; index <= runs; index++) rows.push(runOnce(variant, index));
}

console.log("\nvariant | run | outcome");

for (const row of rows) console.log(`${row.variant} | ${row.run} | ${row.outcome}`);

if (rows.some((row) => !["answered", "not-exercised"].includes(row.outcome))) process.exitCode = 1;
