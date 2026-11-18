#!/usr/bin/env node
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

const LIST_LINES = 100;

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

const { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } = await import(pathToFileURL(common).href);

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
		symlinkSync(repo, join(ctx.extensionsDir, "pi-subagents"), "dir");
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
