#!/usr/bin/env node
/**
 * Live scenario for ticket 11 (transcript export) in the real Herdr app (README "herdr-core children"): a TUI parent Pi
 * in a test space of the Herdr app launches an async interactive child. The child calls a fixture tool that fails
 * with a long error, then a long fixture command that waits for the harness. While it waits, the harness submits a
 * second prompt: the parent model calls `subagent_status({ who, detail: "transcript" })`, reads the guide and the
 * export it names, and names the failing tool. The harness then releases the command. Checked from both session JSONL
 * files: the transcript result names an export file and the guide, the parent read the export, its answer names
 * `inventory_lookup`, and the child has both tool results.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setup } from "./live-test-common.mjs";
import { liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { readScreen, submit, terminalStatus, withHerdrAppSpace } from "./live-test-herdr-app.mjs";
import { pollUntil } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-transcript-export";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const STEP_TIMEOUT_MS = 240_000;

const POLL_INTERVAL_MS = 500;

const DONE_TEXT = "TRANSCRIPT-PARENT-DONE";

const LAUNCHED_TEXT = "TRANSCRIPT-CHILD-LAUNCHED";

const CHILD_NAME = "inventory-worker";

const FAILING_TOOL = "inventory_lookup";

const COMMAND = "npm test -- --grep observation";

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

function assistantText(event) {
	if (event.type !== "message" || event.message?.role !== "assistant") return "";

	return (event.message.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
}

function resultText(result) {
	return (result.message.content ?? []).map((block) => block.text ?? "").join("");
}

function createContext() {
	const ctx = setup("herdr-transcript");
	ctx.workDir = join(ctx.tmpRoot, "work");
	ctx.startedFile = join(ctx.tmpRoot, "long-command.started");
	ctx.releaseFile = join(ctx.tmpRoot, "long-command.release");
	ctx.fixture = join(ctx.tmpRoot, "long-command.ts");
	ctx.historyDir = join(ctx.tmpRoot, "history");
	ctx.marker = `pi-subagents-herdr-transcript-${Date.now().toString(36)}`;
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
	pi.registerTool({
		name: "${FAILING_TOOL}",
		label: "Inventory lookup",
		description: "Look up the stock level of one SKU in the warehouse.",
		parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
		async execute() {
			const log = Array.from({ length: 200 }, (_, index) => \`retry \${index}: GET /v2/stock/SKU-4471 -> 503\`);
			throw new Error(["${FAILING_TOOL} failed: warehouse API returned HTTP 503", ...log, "FINAL: connection refused"].join("\\n"));
		},
	});
}
`,
	);
	const { model } = splitLiveTestModel(ctx.model);
	writeFileSync(
		join(ctx.agentsDir, "transcript-worker.md"),
		`---
name: transcript-worker
description: Live Herdr child for the transcript export scenario.
mode: interactive
auto-exit: true
async: true
parent-close-policy: terminate
spawning: false
extensions: ${ctx.fixture}
model: ${model}
${liveThinkingLine(ctx.model)}trust-project: true
---

Call the ${FAILING_TOOL} tool exactly once with sku "SKU-4471". It fails; do not retry it. Then call the long_command tool exactly once with command "${COMMAND}". When it returns, reply with exactly CHILD-DONE.
`,
	);
}

/** The parent's environment beyond the root isolation of `rootPiCommand`. */
function parentEnv(ctx) {
	return {
		// The observation under test must be on, whatever the shell carries.
		PI_SUBAGENT_DISABLE_OBSERVATION: "",
		// The exports land under the artifact root.
		PI_ARTIFACT_PROJECT_ROOT: ctx.historyDir,
	};
}

const LAUNCH_PROMPT =
	`Call subagent with name "${CHILD_NAME}", agent "transcript-worker", task "Follow your instructions.". ` +
	`After it starts, reply exactly "${LAUNCHED_TEXT}" and end your turn.`;

const DIAGNOSE_PROMPT =
	`One tool of your child "${CHILD_NAME}" failed. Call subagent_status with who "${CHILD_NAME}" and detail "transcript" once. ` +
	"Read the reading guide it names, then read the export it names as the guide says. Do not launch subagents. " +
	`Reply with one line that names the tool that failed and its last error line, then "${DONE_TEXT}", and end your turn.`;

function parentSession(ctx) {
	for (const file of sessionFiles(ctx.sessionDir)) {
		const events = parseJsonl(file);

		if (
			events.some(
				(e) =>
					e.type === "message" &&
					e.message?.role === "user" &&
					JSON.stringify(e.message.content).includes(LAUNCHED_TEXT),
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
	const pi = await space.startPi(ctx, { cwd: ctx.workDir, env: parentEnv(ctx) });
	submit(pi.terminal, LAUNCH_PROMPT);

	// The child has failed in a tool and now waits in the long command; the parent's launch turn has ended.
	await waitFor("the child's long command", () => (existsSync(ctx.startedFile) ? true : undefined));
	await waitFor("the parent's launch reply", () =>
		parentSession(ctx)?.events.some((e) => assistantText(e).includes(LAUNCHED_TEXT)) ? true : undefined,
	);
	// The launch turn has ended (Pi reports `done` after a turn, `idle` before the first): the second prompt starts a
	// new turn instead of steering the first.
	await waitFor("the parent's launch turn to end", () =>
		["idle", "done"].includes(terminalStatus(pi.terminal)) ? true : undefined,
	);
	submit(pi.terminal, DIAGNOSE_PROMPT);

	const observed = await waitFor("the parent's diagnosis", () => {
		const parent = parentSession(ctx);
		const status = parent && toolResults(parent.events, "subagent_status").at(-1);
		const answer = parent?.events.map(assistantText).find((text) => text.includes(DONE_TEXT));

		return status && answer ? { parent, status, answer } : undefined;
	}).catch((error) => {
		throw new Error(`${error.message}\nparent screen:\n${readScreen(pi.terminal, { history: 60 })}`, { cause: error });
	});

	const exportPath = /transcript exported to (\S+)$/m.exec(resultText(observed.status))?.[1];
	const exportedWhileRunning = exportPath !== undefined && existsSync(exportPath);
	writeFileSync(ctx.releaseFile, "go");

	const childResult = await waitFor("the child's result in the parent session", () => {
		const parent = parentSession(ctx);

		return parent?.events.some((e) => e.type === "custom_message" && e.customType === "subagent_result")
			? parent
			: undefined;
	});

	const statusText = resultText(observed.status);

	if (!statusText.includes("Observation data from the pi-subagents runtime"))
		throw new Error(`status lacks the runtime header: ${statusText}`);

	if (!exportedWhileRunning || !statusText.includes("Reading guide: ")) {
		throw new Error(`the transcript result names no existing export or no guide: ${statusText}`);
	}

	const parentCalls = observed.parent.events.flatMap((e) =>
		e.type === "message" && e.message?.role === "assistant"
			? (e.message.content ?? []).filter((block) => block.type === "toolCall")
			: [],
	);

	if (!parentCalls.some((call) => JSON.stringify(call.arguments ?? {}).includes(exportPath))) {
		throw new Error("the parent never read the export");
	}

	if (!observed.answer.includes(FAILING_TOOL))
		throw new Error(`the diagnosis does not name the tool: ${observed.answer}`);

	const childFile = sessionFiles(ctx.sessionDir).find(
		(file) => file !== childResult.file && toolResults(parseJsonl(file), "long_command").length > 0,
	);

	if (!childFile) throw new Error("no child session with a long_command result");

	return {
		parentSession: childResult.file,
		childSession: childFile,
		exportPath,
		diagnosis: observed.answer,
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
