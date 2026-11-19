import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copyLiveConfig, LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel } from "./live-test-config.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

export function liveCredentialSourceDir() {
	const envConfigDir = process.env.PI_CODING_AGENT_DIR;

	return envConfigDir && existsSync(join(envConfigDir, "auth.json")) ? envConfigDir : join(homedir(), ".pi", "agent");
}

export function setup(label, options = {}) {
	const model = options.modelOverride ?? requireLiveTestModel();
	const tmpRoot = mkdtempSync(join(tmpdir(), `pi-fm-${label}-`));
	const configDir = join(tmpRoot, "agent");
	const agentsDir = join(configDir, "agents");
	const extensionsDir = join(configDir, "extensions");
	const sessionDir = join(tmpRoot, "sessions");
	const snapshotsDir = join(tmpRoot, "snapshots");
	const sourceConfigDir = liveCredentialSourceDir();
	const keepTmp = process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1";

	try {
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(extensionsDir, { recursive: true });
		mkdirSync(snapshotsDir, { recursive: true });
		copyLiveConfig(sourceConfigDir, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"]);
	} catch (error) {
		rmSync(tmpRoot, { recursive: true, force: true });
		throw error;
	}

	function cleanup() {
		if (keepTmp) {
			console.error(`kept temp dir: ${tmpRoot}`);

			return;
		}

		try {
			rmSync(tmpRoot, { recursive: true, force: true });
		} catch {}
	}

	return {
		tmpRoot,
		configDir,
		agentsDir,
		extensionsDir,
		sessionDir,
		snapshotsDir,
		model,
		cleanup,
		keepTmp,
	};
}

export function writeAgent(agentsDir, name, frontmatter, body) {
	const fmLines = Object.entries(frontmatter)
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => `${key}: ${value}`)
		.join("\n");

	writeFileSync(join(agentsDir, `${name}.md`), `---\n${fmLines}\n---\n\n${body}`, "utf8");
}

// WARNING: unset these in a root run, never blank them: an empty PI_SUBAGENT_SPAWNABLE is a deny-all grant.
const ROOT_PI_LINEAGE_ENV_KEYS = [
	"PI_SUBAGENT_SPAWNABLE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_SESSION",
];

const ROOT_PI_IDENTITY_ENV_KEYS = [
	"PI_PACKAGE_DIR",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_EXTENSIONS",
	"PI_DENY_TOOLS",
	"PI_ARTIFACT_PROJECT_ROOT",
];

export function rootIsolationUnsetFlags() {
	return ROOT_PI_LINEAGE_ENV_KEYS.map((key) => `-u ${key}`).join(" ");
}

export function rootIsolationBlankAssignments() {
	return ROOT_PI_IDENTITY_ENV_KEYS.map((key) => `${key}=`).join(" ");
}

export function buildRootPiEnv(configDir, baseEnv, extraEnv = {}) {
	const envOverride = {
		...baseEnv,
		PI_CODING_AGENT_DIR: configDir,
		PI_SUBAGENT_DISABLE_AMBIENT_AWARENESS: "1",
		...Object.fromEntries(ROOT_PI_IDENTITY_ENV_KEYS.map((name) => [name, ""])),
		...extraEnv,
	};

	for (const name of ROOT_PI_LINEAGE_ENV_KEYS) {
		if (!(name in extraEnv)) delete envOverride[name];
	}

	return envOverride;
}

export function runPi(ctx, prompt, extraEnv = {}) {
	return execFileSync(
		process.env.PI_E2E_PI_BIN ?? "pi",
		["-p", "--model", ctx.model, "--no-extensions", "-e", extensionSource, "--session-dir", ctx.sessionDir, prompt],
		{
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: buildRootPiEnv(ctx.configDir, process.env, extraEnv),
			timeout: LIVE_PI_RUN_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);
}

export function parseJsonl(file) {
	if (!existsSync(file)) return [];
	const events = [];

	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;

		try {
			events.push(JSON.parse(line));
		} catch {}
	}

	return events;
}

export function listJsonlFiles(dir) {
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

export function getUserText(events) {
	return events
		.filter((e) => e.type === "message" && e.message?.role === "user")
		.flatMap((e) => e.message.content ?? [])
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("\n");
}

export function getAssistantTexts(events) {
	return events
		.filter((e) => e.type === "message" && e.message?.role === "assistant")
		.flatMap((e) => e.message.content ?? [])
		.filter((p) => p.type === "text")
		.map((p) => p.text.trim());
}

export function getToolResults(events, toolName) {
	return events
		.filter((e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === toolName)
		.map((e) => e.message);
}

export function getSessionHeader(events) {
	return events.find((e) => e.type === "session");
}

function getAllSubagentChildren(events) {
	const results = getToolResults(events, "subagent");
	const children = [];

	for (const r of results) {
		const d = r.details ?? {};

		if (d.status === "batch" && Array.isArray(d.children)) {
			children.push(...d.children);
		} else if (d.name || d.agent) {
			children.push(d);
		}
	}

	return children;
}

export function findSubagentChild(events, agent) {
	return getAllSubagentChildren(events).find((child) => child.agent === agent) ?? null;
}
