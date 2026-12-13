import { execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { copyLiveConfig, LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel } from "./live-test-config.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

export function liveCredentialSourceDir() {
	const envConfigDir = process.env.PI_CODING_AGENT_DIR;

	return envConfigDir && existsSync(join(envConfigDir, "auth.json")) ? envConfigDir : join(homedir(), ".pi", "agent");
}

const PI_CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

function isWithin(parent, child) {
	const path = relative(parent, child);

	return path === "" || (!path.startsWith("..") && !path.startsWith("/"));
}

function findOnPath(command) {
	if (command.includes("/")) return resolve(command);

	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		const candidate = join(dir, command);

		try {
			accessSync(candidate, constants.X_OK);

			return candidate;
		} catch {}
	}

	throw new Error(`Cannot find ${command} on PATH.`);
}

function piPackageDir() {
	const bin = realpathSync(findOnPath(process.env.PI_E2E_PI_BIN ?? "pi"));

	for (let dir = dirname(bin); dir !== dirname(dir); dir = dirname(dir)) {
		const manifest = join(dir, "package.json");

		if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === "@earendil-works/pi-coding-agent") {
			return dir;
		}
	}

	return dirname(bin);
}

function assertSyntheticParentRoot(tmpRoot, workspaceDir) {
	const realRoot = realpathSync(tmpRoot);

	if (isWithin(realpathSync(homedir()), realRoot)) {
		throw new Error(`The live temp root ${realRoot} is inside the home folder; set TMPDIR outside it.`);
	}

	for (let dir = workspaceDir; ; dir = dirname(dir)) {
		const found = PI_CONTEXT_FILE_NAMES.flatMap((name) => (existsSync(join(dir, name)) ? [join(dir, name)] : []));

		if (found.length > 0) throw new Error(`Pi would load ${found.join(", ")} into the synthetic parent's prompt.`);

		if (dir === dirname(dir)) break;
	}
}

function syntheticParent(tmpRoot) {
	const workspaceDir = join(tmpRoot, "workspace");
	const homeDir = join(tmpRoot, "home");
	const cacheDir = join(tmpRoot, "cache");
	const piPackageLink = join(tmpRoot, "pi-package");

	for (const dir of [workspaceDir, homeDir, cacheDir]) mkdirSync(dir, { recursive: true });
	symlinkSync(piPackageDir(), piPackageLink);
	assertSyntheticParentRoot(tmpRoot, workspaceDir);

	return {
		parentCwd: workspaceDir,
		childPrivacyEnv: { PI_PACKAGE_DIR: piPackageLink },
		parentEnv: {
			HOME: homeDir,
			PWD: workspaceDir,
			PI_SUBAGENT_CACHE_DIR: cacheDir,
			PI_PACKAGE_DIR: piPackageLink,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	};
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
	let parent = {};

	try {
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(agentsDir, { recursive: true });
		mkdirSync(extensionsDir, { recursive: true });
		mkdirSync(snapshotsDir, { recursive: true });
		copyLiveConfig(sourceConfigDir, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"], {
			dropOperatorResources: options.syntheticParent === true,
		});

		if (options.syntheticParent === true) parent = syntheticParent(tmpRoot);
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
		...parent,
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
	"PI_SUBAGENT_RUN_USAGE_FILE",
	"PI_SUBAGENT_JOB_LOG_DIR",
	"PI_SUBAGENT_JOB_LOG_ERROR",
	"PI_SUBAGENT_FOLDER_WORKTREE",
	"PI_SUBAGENT_FOLDER_WORKTREE_RECORDS",
];

const ROOT_PI_IDENTITY_ENV_KEYS = [
	"PI_PACKAGE_DIR",
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_AUTO_EXIT",
	"PI_SUBAGENT_EXTENSIONS",
	"PI_DENY_TOOLS",
	"PI_SUBAGENT_EXEC_COMMAND",
	"PI_SUBAGENT_CACHE_DIR",
	"PI_SUBAGENT_NO_SESSION",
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
			cwd: ctx.parentCwd ?? repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: buildRootPiEnv(ctx.configDir, process.env, { ...ctx.parentEnv, ...extraEnv }),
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
