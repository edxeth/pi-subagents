#!/usr/bin/env node
/**
 * Herdr TUI scenario for ticket 11 (transcript export), for the orchestrator to
 * run after the merge: an interactive parent Pi in a Herdr pane launches an
 * async interactive child. The child calls a fixture tool that fails with a long
 * error, then a long fixture command that waits for the harness. While it waits,
 * the harness submits a second prompt: the parent model calls
 * `subagent_status({ who, detail: "transcript" })`, reads the guide and the
 * export it names, and names the failing tool. The harness then releases the
 * command. Checked from both session JSONL files: the transcript result names
 * an export file and the guide, the parent read the export, its answer names
 * `inventory_lookup`, and the child has both tool results.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { rootIsolationUnsetFlags } from "./live-test-common.mjs";
import { copyLiveConfig, liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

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

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

function shellQuote(value) {
	return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function herdr(args) {
	return execFileSync("herdr", args, { cwd: repoRoot, encoding: "utf8", timeout: 10_000 });
}

function herdrQuiet(args) {
	try {
		execFileSync("herdr", args, { cwd: repoRoot, stdio: "ignore", timeout: 10_000 });
	} catch {}
}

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

function createContext(liveModel) {
	const tmpRoot = mkdtempSync(join(tmpdir(), "pi-herdr-transcript-"));
	const configDir = join(tmpRoot, "agent");

	const ctx = {
		tmpRoot,
		configDir,
		agentsDir: join(configDir, "agents"),
		sessionDir: join(tmpRoot, "sessions"),
		workDir: join(tmpRoot, "work"),
		startedFile: join(tmpRoot, "long-command.started"),
		releaseFile: join(tmpRoot, "long-command.release"),
		fixture: join(tmpRoot, "long-command.ts"),
		historyDir: join(tmpRoot, "history"),
		marker: `pi-subagents-herdr-transcript-${Date.now()}-${process.pid}`,
		liveModel,
	};

	for (const dir of [ctx.agentsDir, ctx.sessionDir, ctx.workDir]) mkdirSync(dir, { recursive: true });
	const envConfigDir = process.env.PI_CODING_AGENT_DIR;

	const source =
		envConfigDir && existsSync(join(envConfigDir, "auth.json")) ? envConfigDir : join(homedir(), ".pi", "agent");

	copyLiveConfig(source, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"]);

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
	const { model } = splitLiveTestModel(ctx.liveModel);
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
${liveThinkingLine(ctx.liveModel)}trust-project: true
---

Call the ${FAILING_TOOL} tool exactly once with sku "SKU-4471". It fails; do not retry it. Then call the long_command tool exactly once with command "${COMMAND}". When it returns, reply with exactly CHILD-DONE.
`,
	);
}

function parentCommand(ctx) {
	const unset = [
		rootIsolationUnsetFlags(),
		"-u PI_SUBAGENT_AGENT -u PI_SUBAGENT_NAME -u PI_SUBAGENT_AUTO_EXIT -u PI_DENY_TOOLS -u PI_SUBAGENT_SURFACE -u PI_SUBAGENT_DISABLE_OBSERVATION",
	].join(" ");

	const assignments = [
		"PI_PACKAGE_DIR=",
		"PI_SUBAGENT_EXTENSIONS=",
		"PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS=1",
		"PI_SUBAGENT_MUX=herdr",
		`PI_SUBAGENT_PI_COMMAND=${shellQuote(piBin)}`,
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
		`PI_ARTIFACT_PROJECT_ROOT=${shellQuote(ctx.historyDir)}`,
	].join(" ");

	const args = [
		shellQuote(piBin),
		"--model",
		shellQuote(ctx.liveModel),
		"--no-approve",
		"--no-extensions",
		"-e",
		shellQuote(extensionSource),
		"--session-dir",
		shellQuote(ctx.sessionDir),
		"--no-context-files",
	].join(" ");

	return `cd ${shellQuote(ctx.workDir)} && env ${unset} ${assignments} ${args}`;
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

async function runScenario(ctx) {
	const created = JSON.parse(
		herdr(["tab", "create", "--cwd", ctx.workDir, "--label", `${ctx.marker} parent`, "--no-focus"]),
	).result;

	const paneId = (created.root_pane ?? created.pane).pane_id;
	herdr(["pane", "run", paneId, parentCommand(ctx)]);
	await waitFor("parent startup", () =>
		herdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]).includes(
			"escape interrupt",
		)
			? true
			: undefined,
	);
	herdr(["pane", "send-text", paneId, LAUNCH_PROMPT]);
	await sleep(1000);
	herdr(["pane", "send-keys", paneId, "Enter"]);

	// The child has failed in a tool and now waits in the long command; the parent's launch turn has ended.
	await waitFor("the child's long command", () => (existsSync(ctx.startedFile) ? true : undefined));
	await waitFor("the parent's launch reply", () =>
		parentSession(ctx)?.events.some((e) => assistantText(e).includes(LAUNCHED_TEXT)) ? true : undefined,
	);
	herdr(["pane", "send-text", paneId, DIAGNOSE_PROMPT]);
	await sleep(1000);
	herdr(["pane", "send-keys", paneId, "Enter"]);

	const observed = await waitFor("the parent's diagnosis", () => {
		const parent = parentSession(ctx);
		const status = parent && toolResults(parent.events, "subagent_status").at(-1);
		const answer = parent?.events.map(assistantText).find((text) => text.includes(DONE_TEXT));

		return status && answer ? { parent, status, answer } : undefined;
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
		tabId: created.tab.tab_id,
	};
}

async function main() {
	const liveModel = process.env[LIVE_MODEL_ENV];

	if (process.env[OPT_IN_ENV] !== "1" || !liveModel) {
		console.log(
			`SKIP ${SCRIPT_NAME}: set ${OPT_IN_ENV}=1 and ${LIVE_MODEL_ENV} to run it. No Herdr panes were created.`,
		);

		return;
	}

	const releaseLock = acquireLiveWindowLock(SCRIPT_NAME);
	const ctx = createContext(liveModel);

	try {
		writeFixtures(ctx);
		const result = await runScenario(ctx);
		herdrQuiet(["tab", "close", result.tabId]);
		console.log(JSON.stringify({ status: "passed", script: SCRIPT_NAME, liveModel, ...result }, null, 2));
	} finally {
		writeFileSync(ctx.releaseFile, "go");

		for (const tab of JSON.parse(herdr(["tab", "list"])).result?.tabs ?? []) {
			if (String(tab.label ?? "").includes(ctx.marker)) herdrQuiet(["tab", "close", tab.tab_id]);
		}

		try {
			execFileSync("pkill", ["-f", ctx.tmpRoot], { stdio: "ignore" });
		} catch {}

		releaseLock();

		if (process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1") console.error(`kept temp dir: ${ctx.tmpRoot}`);
		else rmSync(ctx.tmpRoot, { recursive: true, force: true });
	}
}

await main();
