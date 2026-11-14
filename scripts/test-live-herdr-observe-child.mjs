#!/usr/bin/env node
/**
 * Live scenario for ticket 09 (observing direct children) in the real Herdr app (README "herdr-core children"): a TUI
 * parent Pi in a test space of the Herdr app launches an async interactive child that runs a long fixture command,
 * waits with its bash tool until that command has started, calls `subagent_status` on the child while the command
 * runs, and the harness then releases the command. The outcome is checked from both session JSONL files: the parent
 * has a `subagent_status` result, produced after the command started, that names the running call with its age, and
 * the child has the call's result. The child must have run in a child terminal of the parent's that the app showed
 * as a pane, and that terminal must be gone afterwards.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import {
	createDescendantLog,
	isShownPane,
	readScreen,
	shellQuote,
	submit,
	waitForTerminalEnd,
	withHerdrAppSpace,
} from "./live-test-herdr-app.mjs";
import { pollUntil } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-observe-child";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const STEP_TIMEOUT_MS = 240_000;

const POLL_INTERVAL_MS = 500;

/** How long the child's terminal gets to be removed after its result reached the parent. */
const CHILD_CLEANUP_TIMEOUT_MS = 30_000;

const DONE_TEXT = "OBSERVE-PARENT-DONE";

const CHILD_NAME = "observed-worker";

const COMMAND = "npm test -- --grep observation";

/** The running fixture call with its age, as the status digest or a roster line shows it. */
const RUNNING_CALL_WITH_AGE = /(^running: long_command .* · |· long_command )(\d+m )?\d+s\b/m;

/** Longest time the parent's bash loop waits for the child's command to start, in seconds. */
const START_WAIT_SECONDS = 180;

/** Pause after the start, so the child's throttled state file (at most two writes a second) records the call. */
const SETTLE_SECONDS = 2;

function parseJsonl(file) {
	const events = [];

	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;

		try {
			events.push(JSON.parse(line));
		} catch {}
	}

	return events;
}

function sessionFiles(dir) {
	if (!existsSync(dir)) return [];

	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(dir, name));
}

function toolResults(events, toolName) {
	return events.filter(
		(e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === toolName,
	);
}

function resultText(result) {
	return (result.message.content ?? []).map((block) => block.text ?? "").join("");
}

/** When a session entry was written, in epoch milliseconds. */
function entryTime(entry) {
	const at = Date.parse(entry.timestamp ?? "");

	return Number.isNaN(at) ? (entry.message?.timestamp ?? Number.NaN) : at;
}

function createContext() {
	const ctx = setup("herdr-observe");
	ctx.workDir = join(ctx.tmpRoot, "work");
	ctx.startedFile = join(ctx.tmpRoot, "long-command.started");
	ctx.releaseFile = join(ctx.tmpRoot, "long-command.release");
	ctx.fixture = join(ctx.tmpRoot, "long-command.ts");
	ctx.marker = `pi-subagents-herdr-observe-${Date.now().toString(36)}`;
	mkdirSync(ctx.workDir, { recursive: true });

	return ctx;
}

function writeFixtures(ctx) {
	writeFileSync(
		ctx.fixture,
		`import { existsSync, writeFileSync } from "node:fs";

export default function (pi) {
	pi.registerTool({
		name: "long_command",
		label: "Long command",
		description: "Run a long shell command and wait until it finishes.",
		parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		async execute(_id, _params, signal) {
			writeFileSync(${JSON.stringify(ctx.startedFile)}, "started");
			while (!existsSync(${JSON.stringify(ctx.releaseFile)}) && !signal?.aborted) {
				await new Promise((done) => setTimeout(done, 200));
			}
			return { content: [{ type: "text", text: "command finished: 0 failures" }], details: {} };
		},
	});
}
`,
	);
	const { model } = splitLiveTestModel(ctx.model);
	writeFileSync(
		join(ctx.agentsDir, "observe-worker.md"),
		`---
name: observe-worker
description: Live Herdr child for the observation scenario.
mode: interactive
auto-exit: true
async: true
parent-close-policy: terminate
spawning: false
extensions: ${ctx.fixture}
model: ${model}
${liveThinkingLine(ctx.model)}trust-project: true
---

Call the long_command tool exactly once with command "${COMMAND}". When it returns, reply with exactly CHILD-DONE.
`,
	);
}

/** The parent's environment beyond the root isolation of `rootPiCommand`. */
const PARENT_ENV = {
	// The observation under test must be on, whatever the shell carries.
	PI_SUBAGENT_DISABLE_OBSERVATION: "",
	// The parent's first batch may hold only the launch; the default
	// coordinator-only stop would then end its turn before it waits and observes.
	PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN: "1",
};

/**
 * The parent launches the child, waits with bash until the child's long command
 * has started (the fixture writes the started file when the call begins), and
 * only then observes, so the status can show the running call.
 */
function parentPrompt(ctx) {
	const waitCommand = `for i in $(seq 1 ${START_WAIT_SECONDS}); do [ -e ${shellQuote(ctx.startedFile)} ] && break; sleep 1; done; sleep ${SETTLE_SECONDS}`;

	return (
		"Do these steps in order, one tool call per step. " +
		`1. Call subagent with name "${CHILD_NAME}", agent "observe-worker", task "Follow your instructions.". ` +
		`2. After it returns, run this exact bash command and wait for it to finish: ${waitCommand} ` +
		`3. After the bash command finishes, call subagent_status with who "${CHILD_NAME}" once. ` +
		`4. Then reply exactly "${DONE_TEXT}" and end your turn.`
	);
}

function parentSession(ctx) {
	for (const file of sessionFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (
			events.some(
				(e) =>
					e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message.content).includes(DONE_TEXT),
			)
		) {
			return { file, events };
		}
	}

	return undefined;
}

async function waitFor(label, step) {
	const value = await pollUntil(step, { timeoutMs: STEP_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS });

	if (value === undefined) throw new Error(`Timed out waiting for ${label}`);

	return value;
}

async function runScenario(ctx, space) {
	const pi = await space.startPi(ctx, { cwd: ctx.workDir, env: PARENT_ENV });
	const log = createDescendantLog(pi.terminal);
	const prompt = parentPrompt(ctx);

	const fail = (reason, statusText) =>
		new Error(
			`${reason}\nparent prompt: ${prompt}\nstatus text: ${statusText}\nparent screen:\n${readScreen(pi.terminal, { history: 60 })}`,
		);

	submit(pi.terminal, prompt);

	// The parent observes while the child's long command is still running.
	await waitFor("the child's long command", () => {
		log.update();

		return existsSync(ctx.startedFile) ? true : undefined;
	});
	const startedAt = statSync(ctx.startedFile).mtimeMs;
	let latestStatus = "(none)";

	// Only a status produced after the command started can name it; an earlier one is not the observation under test.
	const observed = await pollUntil(
		() => {
			log.update();
			const parent = parentSession(ctx);
			const statuses = parent ? toolResults(parent.events, "subagent_status") : [];

			if (statuses.length > 0) latestStatus = resultText(statuses.at(-1));
			const status = statuses.findLast((entry) => entryTime(entry) >= startedAt);

			return status ? { parent, status } : undefined;
		},
		{ timeoutMs: STEP_TIMEOUT_MS, intervalMs: POLL_INTERVAL_MS },
	);

	if (observed === undefined) {
		throw fail(
			"Timed out waiting for a subagent_status result produced after the child's command started",
			latestStatus,
		);
	}

	writeFileSync(ctx.releaseFile, "go");

	const childResult = await waitFor("the child's result in the parent session", () => {
		const parent = parentSession(ctx);

		return parent?.events.some((e) => e.type === "custom_message" && e.customType === "subagent_result")
			? parent
			: undefined;
	});

	const statusText = resultText(observed.status);

	if (!statusText.includes("Observation data from the pi-subagents runtime")) {
		throw fail("status lacks the runtime header", statusText);
	}

	// The digest line "running: long_command {args} · 9s", or the roster's "· long_command 9s".
	if (!RUNNING_CALL_WITH_AGE.test(statusText)) {
		throw fail("status does not name the running long_command with its age", statusText);
	}

	const childFile = sessionFiles(ctx.sessionDir).find(
		(file) => file !== childResult.file && toolResults(parseJsonl(file), "long_command").length > 0,
	);

	if (!childFile) throw new Error("no child session with a long_command result");

	// The interactive child ran in one child terminal of the parent's, shown as a pane, which Pi removes once it ends.
	const childTerminals = [...log.entries.keys()];

	if (childTerminals.length !== 1 || !isShownPane(log.entries.get(childTerminals[0]).first)) {
		throw new Error(
			`expected one child terminal shown as a pane, saw ${JSON.stringify([...log.entries.values()].map((seen) => seen.first))}`,
		);
	}

	const ended = await waitForTerminalEnd(childTerminals[0], CHILD_CLEANUP_TIMEOUT_MS);

	if (ended !== "removed") throw new Error(`the child terminal ${childTerminals[0]} ended as ${ended}, not removed`);

	return {
		parentSession: childResult.file,
		childSession: childFile,
		childTerminal: childTerminals[0],
		statusText,
	};
}

async function main() {
	const liveModel = process.env[LIVE_MODEL_ENV];

	if (process.env[OPT_IN_ENV] !== "1" || !liveModel) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV} to run it. No Herdr spaces or terminals were created.`,
		);

		return;
	}

	const ctx = createContext();

	try {
		writeFixtures(ctx);

		const result = await withHerdrAppSpace(
			{ script: SCRIPT_NAME, name: ctx.marker, folder: ctx.workDir, ctx },
			(space) => runScenario(ctx, space),
		);

		console.log(JSON.stringify({ status: "passed", script: SCRIPT_NAME, liveModel, ...result }, null, 2));
	} finally {
		writeFileSync(ctx.releaseFile, "go");
		ctx.cleanup();
	}
}

await main();
