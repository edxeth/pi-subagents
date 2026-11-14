#!/usr/bin/env node
/**
 * Live headless regression: pi -p awaits children, even when an async
 * launch shares a batch with bash and the coordinator-only stop is disabled.
 * Interactive parents keep such launches detached; a print-mode parent has
 * no later interactive turn and must receive the completed report here.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { copyLiveConfig, LIVE_PI_RUN_TIMEOUT_MS, liveThinkingLine, requireLiveTestModel } from "./live-test-config.mjs";
import { liveCredentialSourceDir } from "./live-test-common.mjs";

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

// Resolve the model before creating any temp dir so a missing ref fails cleanly.
const LIVE_TEST_MODEL = requireLiveTestModel();

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-subagents-live-mixed-batch-"));

const configDir = join(tmpRoot, "agent");

const workDir = join(tmpRoot, "work");

const agentsDir = join(workDir, ".pi", "agents");

const enabledSessionDir = join(tmpRoot, "enabled");

const disabledSessionDir = join(tmpRoot, "disabled");

const sourceConfigDir = liveCredentialSourceDir();

const keepTmp = process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1";

mkdirSync(configDir, { recursive: true });

mkdirSync(agentsDir, { recursive: true });

mkdirSync(enabledSessionDir, { recursive: true });

mkdirSync(disabledSessionDir, { recursive: true });

copyLiveConfig(sourceConfigDir, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"]);

// Agent that completes quickly
writeFileSync(
	join(agentsDir, "mixed-test-agent.md"),
	`---\nname: mixed-test-agent\ndescription: Fast async child for mixed-batch live regression.\n${liveThinkingLine(LIVE_TEST_MODEL)}auto-exit: true\nmode: background\nasync: true\ntools: bash\n---\n\nReply exactly: MIXED_BATCH_CHILD_OK`,
	"utf8",
);

function listJsonlFiles(dir) {
	const files = [];

	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);

		if (entry.isDirectory()) {
			files.push(...listJsonlFiles(fullPath));
			continue;
		}

		if (entry.isFile() && fullPath.endsWith(".jsonl")) files.push(fullPath);
	}

	return files;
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

function getUserText(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "user")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function getAssistantTexts(events) {
	return events
		.filter((event) => event.type === "message" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text.trim());
}

function getToolResults(events, toolName) {
	return events
		.filter(
			(event) =>
				event.type === "message" && event.message?.role === "toolResult" && event.message.toolName === toolName,
		)
		.map((event) => event.message);
}

function findParentSession(sessionDir, marker) {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes(marker)) return { file, events };
	}

	throw new Error(`Could not find parent session for ${marker}.`);
}

function runPi(sessionDir, marker, extraEnv = {}) {
	execFileSync(
		piBin,
		[
			"-p",
			"--model",
			LIVE_TEST_MODEL,
			"--no-extensions",
			"-e",
			extensionSource,
			"--session-dir",
			sessionDir,
			// Single combined prompt: launch subagent AND run a bash command in the same turn.
			[
				marker,
				'Call subagent with name "mixed-child", agent "mixed-test-agent", title "Mixed batch test", task "do the mixed batch test".',
				"ALSO run: bash command 'echo MIXED_BATCH_BASH_OK'.",
				"Do BOTH in the same response — subagent AND bash.",
				'If the subagent result has status "started", write exactly "MIXED_BATCH_STARTED_SEEN" and nothing else.',
				'If the subagent result has status "completed", write exactly "MIXED_BATCH_COMPLETED_SEEN" and nothing else.',
				"Do not write anything else.",
			].join("\n"),
		],
		{
			cwd: workDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: LIVE_PI_RUN_TIMEOUT_MS,
			killSignal: "SIGKILL",
			env: {
				...process.env,
				PI_PACKAGE_DIR: "",
				PI_CODING_AGENT_DIR: configDir,
				PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS: "1",
				PI_SUBAGENT_AGENT: "",
				PI_SUBAGENT_NAME: "",
				PI_SUBAGENT_AUTO_EXIT: "",
				PI_DENY_TOOLS: "",
				PI_SUBAGENT_PI_COMMAND: piBin,
				PI_ARTIFACT_PROJECT_ROOT: "",
				PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN: extraEnv.DISABLE ?? "",
				...extraEnv,
			},
		},
	);
}

let passed = 0;

let failed = 0;

function assert(condition, message) {
	if (!condition) {
		console.error(`FAIL: ${message}`);
		failed++;

		return false;
	}

	console.log(`  ok: ${message}`);
	passed++;

	return true;
}

try {
	// ===============================================================
	// Test 1: Headless parent with the coordinator-only stop enabled.
	// ===============================================================
	const enabledMarker = "MIXED_BATCH_ENABLED_MARKER";
	runPi(enabledSessionDir, enabledMarker, {});

	const enabledSession = findParentSession(enabledSessionDir, enabledMarker);
	const enabledSubagentResults = getToolResults(enabledSession.events, "subagent");
	const enabledBashResults = getToolResults(enabledSession.events, "bash");

	assert(enabledSubagentResults.length === 1, `Expected 1 subagent result, got ${enabledSubagentResults.length}`);
	assert(enabledBashResults.length === 1, `Expected 1 bash result, got ${enabledBashResults.length}`);

	// Print-mode policy forces this await, not the bash sibling. In an
	// interactive session the same batch returns a started result instead.
	const enabledTexts = getAssistantTexts(enabledSession.events).join("\n");
	const enabledStatus = enabledSubagentResults[0]?.details?.status ?? "(missing)";
	assert(
		enabledStatus === "completed",
		`Expected subagent result status "completed" in enabled mode, got "${enabledStatus}"`,
	);
	assert(
		!enabledTexts.includes("MIXED_BATCH_STARTED_SEEN"),
		"A headless parent must receive the completed child report",
	);

	console.log(`\n✓ headless mixed batch (enabled): subagent awaited (${LIVE_TEST_MODEL})`);

	// ===============================================================
	// Test 2: Disabling the turn stop does not disable headless awaiting.
	// ===============================================================
	const disabledMarker = "MIXED_BATCH_DISABLED_MARKER";
	runPi(disabledSessionDir, disabledMarker, { DISABLE: "1" });

	const disabledSession = findParentSession(disabledSessionDir, disabledMarker);
	const disabledSubagentResults = getToolResults(disabledSession.events, "subagent");
	const disabledBashResults = getToolResults(disabledSession.events, "bash");

	assert(disabledSubagentResults.length === 1, `Expected 1 subagent result, got ${disabledSubagentResults.length}`);
	assert(disabledBashResults.length === 1, `Expected 1 bash result, got ${disabledBashResults.length}`);

	// Headless awaiting applies with either coordinator-only-turn setting.
	const disabledStatus = disabledSubagentResults[0]?.details?.status ?? "(missing)";
	assert(disabledStatus === "completed", `Unexpected subagent status in disabled mode: "${disabledStatus}"`);

	console.log(`\n✓ mixed batch (disabled): both tools fired with env var set (${LIVE_TEST_MODEL})`);
} finally {
	if (!keepTmp) {
		try {
			rmSync(tmpRoot, { recursive: true, force: true });
		} catch {}
	}
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);

process.exit(failed > 0 ? 1 : 0);
