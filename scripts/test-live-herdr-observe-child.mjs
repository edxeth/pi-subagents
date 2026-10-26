#!/usr/bin/env node
/**
 * Herdr TUI scenario for ticket 09 (observing direct children), for the
 * orchestrator to run after the merge: an interactive parent Pi in a Herdr pane
 * launches an async interactive child that runs a long fixture command, waits
 * with its bash tool until that command has started, calls `subagent_status` on
 * the child while the command runs, and the harness then releases the command.
 * The outcome is checked from both session JSONL files: the parent has a
 * `subagent_status` result, produced after the command started, that names the
 * running call with its age, and the child has the call's result.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { rootIsolationUnsetFlags } from "./live-test-common.mjs";
import { copyLiveConfig, liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-observe-child";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const STEP_TIMEOUT_MS = 240_000;

const POLL_INTERVAL_MS = 500;

const DONE_TEXT = "OBSERVE-PARENT-DONE";

const CHILD_NAME = "observed-worker";

const COMMAND = "npm test -- --grep observation";

/** The running fixture call with its age, as the status digest or a roster line shows it. */
const RUNNING_CALL_WITH_AGE = /(^running: long_command .* · |· long_command )(\d+m )?\d+s\b/m;

/** Longest time the parent's bash loop waits for the child's command to start, in seconds. */
const START_WAIT_SECONDS = 180;

/** Pause after the start, so the child's throttled state file (at most two writes a second) records the call. */
const SETTLE_SECONDS = 2;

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

function resultText(result) {
	return (result.message.content ?? []).map((block) => block.text ?? "").join("");
}

/** When a session entry was written, in epoch milliseconds. */
function entryTime(entry) {
	const at = Date.parse(entry.timestamp ?? "");

	return Number.isNaN(at) ? (entry.message?.timestamp ?? Number.NaN) : at;
}

function createContext(liveModel) {
	const tmpRoot = mkdtempSync(join(tmpdir(), "pi-herdr-observe-"));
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
		marker: `pi-subagents-herdr-observe-${Date.now()}-${process.pid}`,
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
}
`,
	);
	const { model } = splitLiveTestModel(ctx.liveModel);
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
${liveThinkingLine(ctx.liveModel)}trust-project: true
---

Call the long_command tool exactly once with command "${COMMAND}". When it returns, reply with exactly CHILD-DONE.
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
		// The parent's first batch may hold only the launch; the default
		// coordinator-only stop would then end its turn before it waits and observes.
		"PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN=1",
		`PI_SUBAGENT_PI_COMMAND=${shellQuote(piBin)}`,
		`PI_CODING_AGENT_DIR=${shellQuote(ctx.configDir)}`,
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
	const prompt = parentPrompt(ctx);
	const fail = (reason, statusText) => new Error(`${reason}\nparent prompt: ${prompt}\nstatus text: ${statusText}`);
	herdr(["pane", "send-text", paneId, prompt]);
	await sleep(1000);
	herdr(["pane", "send-keys", paneId, "Enter"]);

	// The parent observes while the child's long command is still running.
	await waitFor("the child's long command", () => (existsSync(ctx.startedFile) ? true : undefined));
	const startedAt = statSync(ctx.startedFile).mtimeMs;
	let latestStatus = "(none)";

	// Only a status produced after the command started can name it; an earlier one is not the observation under test.
	const observed = await pollUntil(
		() => {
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

	return { parentSession: childResult.file, childSession: childFile, statusText, tabId: created.tab.tab_id };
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
