#!/usr/bin/env node
// MANUAL diagnostic: drive a live forked child past pi-core's compaction
// threshold and check that pi-core compacts the child's session. NOT part of
// the automated suite.
//
// Compaction is made deterministic on any model by fixtures in the temp config
// root: models.json gives the live model a small `contextWindow` (Pi's
// documented `modelOverrides` for a built-in or extension model, or the
// model's own entry when models.json defines it), and settings.json pins the
// `compaction` settings. A few large bash results then cross
// `contextWindow - reserveTokens` whatever the model's real window is.
//
// The PRIMARY verification of compaction-handler integration lives in
// test/runtime/compaction-integration.test.ts, which imports pi-core's
// actual shouldCompact / calculateContextTokens / DEFAULT_COMPACTION_SETTINGS
// and proves the contract without needing a live LLM.
//
// Use this script only when investigating a specific real-world compaction
// regression. Most diagnostic value lives in the integration test.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { readJsonNumber, readJsonString } from "../src/session/session-json.ts";
import { buildRootPiEnv, setup, writeAgent } from "./live-test-common.mjs";
import { requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";

const PARENT_MODEL = process.env.FORK_LIVE_PARENT_MODEL ?? requireLiveTestModel();

const CHILD_AGENT = "fork-compact-probe";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

const ctx = setup("fork-compact", { modelOverride: PARENT_MODEL });

const { tmpRoot, sessionDir } = ctx;

// The root holds copied credentials: remove it however the script ends.
process.on("exit", ctx.cleanup);

/** The context window the fixture gives the live model, far below any real one. */
const FIXTURE_CONTEXT_WINDOW = 48_000;

/** Pi's compaction settings for the run: compaction starts above window - reserve tokens. */
const FIXTURE_COMPACTION = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 8_000 };

const COMPACTION_THRESHOLD = FIXTURE_CONTEXT_WINDOW - FIXTURE_COMPACTION.reserveTokens;

/**
 * Read a JSON object file of the temp config root, or an empty object when the
 * developer's config had none to copy.
 *
 * @param {string} path
 * @returns {Record<string, any>}
 */
function readConfigJson(path) {
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

/**
 * Give `modelRef` (`provider/modelId`) a small context window in the temp
 * models.json: a model that models.json defines gets the value on its entry,
 * any other model through the provider's `modelOverrides` (models.md).
 *
 * @param {string} configDir
 * @param {string} modelRef
 */
function writeSmallContextWindow(configDir, modelRef) {
	const slash = modelRef.indexOf("/");

	if (slash <= 0) throw new Error(`Live model ref must be provider/model, got ${JSON.stringify(modelRef)}.`);
	const provider = modelRef.slice(0, slash);
	const modelId = modelRef.slice(slash + 1);
	const path = join(configDir, "models.json");
	const config = readConfigJson(path);
	config.providers ??= {};
	const providerConfig = (config.providers[provider] ??= {});
	const ownEntry = providerConfig.models?.find((entry) => entry.id === modelId);

	if (ownEntry) {
		ownEntry.contextWindow = FIXTURE_CONTEXT_WINDOW;
	} else {
		providerConfig.modelOverrides ??= {};
		providerConfig.modelOverrides[modelId] = {
			...providerConfig.modelOverrides[modelId],
			contextWindow: FIXTURE_CONTEXT_WINDOW,
		};
	}

	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Pin Pi's compaction settings in the temp settings.json, replacing any
 * per-model overrides the developer's settings carried.
 *
 * @param {string} configDir
 */
function writeCompactionSettings(configDir) {
	const path = join(configDir, "settings.json");
	const settings = readConfigJson(path);
	settings.compaction = { ...FIXTURE_COMPACTION };
	writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

const { model: PARENT_MODEL_ID, thinking: PARENT_THINKING } = splitLiveTestModel(PARENT_MODEL);

writeSmallContextWindow(ctx.configDir, PARENT_MODEL_ID);

writeCompactionSettings(ctx.configDir);

// The probe forks the parent's context (so its session header names the
// parent) and runs only bash, so its own context grows until pi-core compacts.
writeAgent(
	ctx.agentsDir,
	CHILD_AGENT,
	{
		name: CHILD_AGENT,
		description: "Live fork compaction probe: runs the bash sequence its task names.",
		// The child runs the model whose context window the fixture shrank.
		model: PARENT_MODEL_ID,
		thinking: PARENT_THINKING,
		"session-mode": "fork",
		"auto-exit": "true",
		spawning: "false",
		tools: "bash",
	},
	"You are a test fixture. Follow the task exactly and do nothing else.",
);

const padCmd =
	'yes "padding line one padding line two padding line three padding line four padding line five padding line six padding line seven padding line eight" | head -3000';

// About 12k tokens per bash result (Pi truncates it to 50KB): the fixture's
// threshold falls after about three calls, so eight leave a wide margin.
const turnCount = 8;

const sequenceLines = [];

for (let i = 1; i <= turnCount; i++) {
	sequenceLines.push(`${i}. Call bash with the command. Wait for result.`);
}

sequenceLines.push(`${turnCount + 1}. Reply with exactly: DONE`);

const childTask = [
	"You are a test fixture. Run a sequence of bash calls.",
	"",
	`IMPORTANT: Make exactly ONE bash call per turn. Do NOT batch parallel tool calls. Wait for each result before issuing the next call. There must be ${turnCount} separate bash calls total, one per assistant turn.`,
	"",
	"The command to run is exactly:",
	padCmd,
	"",
	"Sequence:",
	...sequenceLines,
	"",
	"Rules:",
	"- ONE bash call per turn. Never multiple in one turn.",
	"- No other tool calls.",
	"- Do NOT investigate the workspace.",
	"- Do NOT read any file.",
	"- Just call bash, get the result, call bash again, repeat.",
].join("\n");

const parentPrompt = [
	`Immediately call the subagent tool with name "fork-compact-trim", agent "${CHILD_AGENT}", title "Fork compaction probe", and task ${JSON.stringify(childTask)}.`,
	`After the subagent returns, reply with exactly its result line and nothing else.`,
].join(" ");

console.log("[live-fork-compact] tmp:", tmpRoot);

console.log("[live-fork-compact] parent model:", PARENT_MODEL);

console.log(
	`[live-fork-compact] fixture: contextWindow ${FIXTURE_CONTEXT_WINDOW}, reserveTokens ${FIXTURE_COMPACTION.reserveTokens}, threshold ${COMPACTION_THRESHOLD}`,
);

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const env = buildRootPiEnv(ctx.configDir, process.env, {
	PI_CODING_AGENT_SESSION_DIR: sessionDir,
});

const args = [
	"-p",
	"--model",
	PARENT_MODEL,
	"--session-dir",
	sessionDir,
	"--no-extensions",
	"--extension",
	extensionSource,
	parentPrompt,
];

console.log("[live-fork-compact] running pi…");

const t0 = Date.now();

const result = spawnSync(piBin, args, {
	env,
	cwd: tmpRoot,
	stdio: ["ignore", "pipe", "pipe"],
	encoding: "utf8",
	timeout: 540_000,
});

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`[live-fork-compact] pi exited: status=${result.status} signal=${result.signal} elapsed=${elapsed}s`);

if (result.stderr) {
	const tail = result.stderr.slice(-512);

	if (tail.trim()) console.log("[live-fork-compact] stderr (last 512B):", tail);
}

const sessions = readdirSync(sessionDir, { withFileTypes: true })
	.filter((d) => d.isFile() && d.name.endsWith(".jsonl"))
	.map((d) => join(sessionDir, d.name))
	.toSorted();

let childSession = null;

for (const path of sessions) {
	const firstLine = readFileSync(path, "utf8")
		.split("\n")
		.find((l) => l.trim());

	if (!firstLine) continue;
	let parsed;

	try {
		parsed = JSON.parse(firstLine);
	} catch {
		continue;
	}

	// Two ways to identify the child: `parentSession` (fork mode) or a
	// session `name` set by the subagent launcher (standalone mode). The
	// parent session never has either.
	if (parsed?.parentSession || readJsonString(parsed?.name)?.includes("agent]")) {
		childSession = path;
	}
}

console.log("[live-fork-compact] child session:", childSession);

let pass = true;

if (!childSession) {
	console.log("  FAIL no child session produced");
	pass = false;
} else {
	const entries = readFileSync(childSession, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter(Boolean);

	const compactions = entries.filter((e) => e?.type === "compaction");
	const assistants = entries.filter((e) => e?.type === "message" && e?.message?.role === "assistant");

	// The prompt a response read: uncached input plus cache reads and writes.
	// `usage.input` alone stays near zero once prompt caching is on.
	const promptTokens = assistants.map((e) => {
		const usage = e.message.usage ?? {};

		return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	});

	const maxPromptTokens = promptTokens.length > 0 ? Math.max(...promptTokens) : 0;

	console.log(`[live-fork-compact] assistants: ${assistants.length}`);
	console.log(`[live-fork-compact] max assistant prompt tokens (input + cache): ${maxPromptTokens}`);
	console.log(`[live-fork-compact] compaction entries: ${compactions.length}`);
	console.log(
		`[live-fork-compact] compaction tokensBefore: ${compactions.map((e) => e.tokensBefore ?? "missing").join(", ")}`,
	);
	console.log(`[live-fork-compact] child session bytes: ${readFileSync(childSession).byteLength}`);

	if (compactions.length === 0) {
		console.log("  FAIL zero compaction entries — pi-core compaction did not fire");
		pass = false;
	} else {
		console.log(`  OK   ${compactions.length} compaction entries (pi-core compaction fired in child)`);
	}

	// Each compaction must have replaced a context above the fixture's
	// threshold. Pi compacts on its projection of the next prompt, which holds
	// tool results no response has read yet, so the measure is the entry's
	// `tokensBefore`, not the largest prompt a response reported.
	const belowThreshold = compactions.filter((e) => (readJsonNumber(e.tokensBefore) ?? 0) <= COMPACTION_THRESHOLD);

	if (compactions.length > 0 && belowThreshold.length > 0) {
		console.log(
			`  FAIL ${belowThreshold.length} compaction entries without tokensBefore above the threshold ${COMPACTION_THRESHOLD}`,
		);
		pass = false;
	} else if (compactions.length > 0) {
		console.log(`  OK   every compaction replaced more than ${COMPACTION_THRESHOLD} tokens`);
	}
}

process.exit(pass ? 0 : 1);
