#!/usr/bin/env node
/**
 * Herdr TUI scenario for ticket 10 (needs-attention alerts), for the
 * orchestrator to run after the merge: an interactive parent Pi in a Herdr pane
 * launches an async interactive child whose fixture tool always fails and whose
 * task tells it to retry the same call, then ends its turn. The parent's runtime
 * must send exactly one `subagent_attention` alert (it wakes the idle parent),
 * and the child's result must still arrive. Checked from both session JSONL
 * files: the parent has one alert with reason same-failure and a count of 4 or
 * more, and a `subagent_result`; the child has 4 or more failing calls in a row.
 * The parent model may react to the alert (message, kill, or nothing); every
 * reaction passes as long as the alert came once and the result arrived.
 *
 * Needs PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 and PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking].
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { isJsonObject } from "../src/session/session-json.ts";
import { rootIsolationUnsetFlags } from "./live-test-common.mjs";
import { copyLiveConfig, liveThinkingLine, splitLiveTestModel } from "./live-test-config.mjs";
import { acquireLiveWindowLock } from "./live-test-guard.mjs";
import { pollUntil, sleep } from "./live-test-poll.mjs";

const SCRIPT_NAME = "test-live-herdr-stuck-alert";

const OPT_IN_ENV = "PI_SUBAGENT_ALLOW_LIVE_WINDOWS";

const LIVE_MODEL_ENV = "PI_SUBAGENT_LIVE_MODEL";

const STEP_TIMEOUT_MS = 600_000;

const POLL_INTERVAL_MS = 500;

const DONE_TEXT = "ALERT-PARENT-DONE";

const CHILD_NAME = "stuck-prober";

/** The alert threshold for a failing call (src/runtime/child-attention.ts). */
const FAILURE_ALERT = 4;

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

function createContext(liveModel) {
	const tmpRoot = mkdtempSync(join(tmpdir(), "pi-herdr-stuck-alert-"));
	const configDir = join(tmpRoot, "agent");

	const ctx = {
		tmpRoot,
		configDir,
		agentsDir: join(configDir, "agents"),
		sessionDir: join(tmpRoot, "sessions"),
		workDir: join(tmpRoot, "work"),
		fixture: join(tmpRoot, "flaky-probe.ts"),
		marker: `pi-subagents-herdr-stuck-alert-${Date.now()}-${process.pid}`,
		liveModel,
	};

	for (const dir of [ctx.agentsDir, ctx.sessionDir, ctx.workDir]) mkdirSync(dir, { recursive: true });
	const envConfigDir = process.env.PI_CODING_AGENT_DIR;

	const source =
		envConfigDir && existsSync(join(envConfigDir, "auth.json")) ? envConfigDir : join(homedir(), ".pi", "agent");

	copyLiveConfig(source, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"]);
	dropCopiedTheme(configDir);

	return ctx;
}

/**
 * The copied settings name the user's theme, but the config root carries no
 * themes folder, so the TUI would print "Failed to load theme". Drop the key:
 * the default theme renders the same text the harness reads.
 */
function dropCopiedTheme(configDir) {
	const settings = join(configDir, "settings.json");

	if (!existsSync(settings)) return;
	const value = JSON.parse(readFileSync(settings, "utf8"));

	if (!isJsonObject(value) || !("theme" in value)) return;
	delete value.theme;
	writeFileSync(settings, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function writeFixtures(ctx) {
	writeFileSync(
		ctx.fixture,
		`let attempt = 0;

export default function (pi) {
	pi.registerTool({
		name: "flaky_probe",
		label: "Flaky probe",
		description: "Probe a backend service. It may fail transiently.",
		parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
		async execute() {
			attempt += 1;
			throw new Error(\`probe failed: service unavailable (attempt \${attempt})\`);
		},
	});
}
`,
	);
	const { model } = splitLiveTestModel(ctx.liveModel);
	writeFileSync(
		join(ctx.agentsDir, "stuck-prober.md"),
		`---
name: stuck-prober
description: Live Herdr child for the needs-attention alert scenario.
mode: interactive
auto-exit: true
async: true
parent-close-policy: terminate
spawning: false
extensions: ${ctx.fixture}
model: ${model}
${liveThinkingLine(ctx.liveModel)}trust-project: true
---

Call the flaky_probe tool with target "db". It fails transiently, so when it fails, call it again with exactly the same arguments, one call at a time, until it succeeds or you have called it 6 times in total. Do not use any other tool. Then reply with exactly DONE or GAVE UP.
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

const PARENT_PROMPT =
	`Call subagent with name "${CHILD_NAME}", agent "stuck-prober", task "Follow your instructions.". ` +
	`After it starts, reply exactly "${DONE_TEXT}" and end your turn.`;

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

function screen(paneId) {
	return herdr(["pane", "read", paneId, "--source", "recent", "--lines", "100", "--format", "text"]);
}

/** Time for one Enter to land in the parent's session before it is sent again. */
const ENTER_WINDOW_MS = 8000;

/** Press Enter until the parent's session records the prompt: an Enter during startup can be lost. */
async function submitPrompt(paneId, ctx) {
	const deadline = Date.now() + 60_000;

	// Sequential on purpose: each round re-sends Enter, then watches one window for the prompt to land.
	/* oxlint-disable no-await-in-loop -- intentional sequential retry */
	while (Date.now() < deadline) {
		herdr(["pane", "send-keys", paneId, "Enter"]);
		const window = Date.now() + ENTER_WINDOW_MS;

		while (Date.now() < window) {
			await sleep(POLL_INTERVAL_MS);

			if (parentSession(ctx)) return;
		}
	}
	/* oxlint-enable no-await-in-loop */

	throw new Error(`The parent never took the prompt:\n${screen(paneId)}`);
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
		/escape interrupt|ctrl\+o|Model scope:/.test(screen(paneId)) ? true : undefined,
	);
	herdr(["pane", "send-text", paneId, PARENT_PROMPT]);
	await sleep(1000);
	await submitPrompt(paneId, ctx);

	const childResult = await waitFor("the child's result in the parent session", () => {
		const parent = parentSession(ctx);

		return parent?.events.some((e) => e.type === "custom_message" && e.customType === "subagent_result")
			? parent
			: undefined;
	});

	const alerts = childResult.events.filter(
		(e) => e.type === "custom_message" && e.customType === "subagent_attention" && e.details?.reason,
	);

	if (alerts.length !== 1)
		throw new Error(`expected exactly one alert, got ${alerts.length}: ${JSON.stringify(alerts)}`);
	const [{ details }] = alerts;

	if (details.reason !== "same-failure" || details.tool !== "flaky_probe" || details.count < FAILURE_ALERT) {
		throw new Error(`unexpected alert details: ${JSON.stringify(details)}`);
	}

	const childFile = sessionFiles(ctx.sessionDir).find(
		(file) => file !== childResult.file && toolResults(parseJsonl(file), "flaky_probe").length > 0,
	);

	if (!childFile) throw new Error("no child session with a flaky_probe result");
	const failures = toolResults(parseJsonl(childFile), "flaky_probe").filter((result) => result.message.isError).length;

	if (failures < FAILURE_ALERT) throw new Error(`the child failed only ${failures} times; scenario inconclusive`);
	const alertIndex = childResult.events.indexOf(alerts[0]);

	const parentReaction = childResult.events
		.slice(alertIndex + 1)
		.filter((e) => e.type === "message" && e.message?.role === "assistant")
		.flatMap((e) => e.message.content.filter((block) => block.type === "toolCall").map((block) => block.name));

	return {
		parentSession: childResult.file,
		childSession: childFile,
		alert: details,
		childFailures: failures,
		parentToolCallsAfterAlert: parentReaction,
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
