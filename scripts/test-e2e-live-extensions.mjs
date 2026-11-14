#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { readJsonString } from "../src/session/session-json.ts";
import { buildRootPiEnv, liveCredentialSourceDir } from "./live-test-common.mjs";
import { copyLiveConfig, LIVE_PI_RUN_TIMEOUT_MS, liveThinkingLine, requireLiveTestModel } from "./live-test-config.mjs";
import { GIT_ISOLATION_ENV, git } from "./live-worktree-fixture.mjs";

const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const extensionSource = join(repoRoot, "src", "index.ts");

// Resolve the model before creating any temp dir so a missing ref fails cleanly.
const LIVE_TEST_MODEL = requireLiveTestModel();

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-subagents-live-extensions-"));

const sessionDir = join(tmpRoot, "sessions");

const configDir = join(tmpRoot, "agent");

const agentsDir = join(configDir, "agents");

const extensionsDir = join(configDir, "extensions");

const allowedExtensionFile = join(extensionsDir, "live-e2e-allowed.ts");

const blockedExtensionFile = join(extensionsDir, "live-e2e-blocked.ts");

const managedPackageName = "pi-subagents-live-managed-extension";

const managedPackageRoot = join(configDir, "npm", "node_modules", managedPackageName);

const managedExtensionFile = join(managedPackageRoot, "src", "index.ts");

// A managed Git package served from a local repository. Pi accepts only
// remote URL forms as Git sources (a local path or file:// URL loads as a
// local package, without a clone), so the source names a host that never
// resolves (.invalid, RFC 2606) and Git's url.<base>.insteadOf, passed to the
// Pi run through GIT_CONFIG_* variables, sends the clone to the local remote.
const managedGitHostPrefix = "https://git.example.invalid/pi-subagents-live/";

const managedGitSource = "git:git.example.invalid/pi-subagents-live/managed-git-extension";

const managedGitRoot = join(configDir, "git", "git.example.invalid", "pi-subagents-live", "managed-git-extension");

const managedGitRemotesDir = join(tmpRoot, "git-remotes");

const managedGitRemote = join(managedGitRemotesDir, "managed-git-extension");

const managedGitEnv = {
	...GIT_ISOLATION_ENV,
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: `url.${pathToFileURL(managedGitRemotesDir).href}/.insteadOf`,
	GIT_CONFIG_VALUE_0: managedGitHostPrefix,
};

const snapshotsDir = join(tmpRoot, "snapshots");

// Credentials only; the run's config root is configDir.
const sourceConfigDir = liveCredentialSourceDir();

const keepTmp = process.env.PI_SUBAGENT_KEEP_E2E_TMP === "1";

const prompt = [
	"The subagent tool is available in this session.",
	"Use exactly this sequence.",
	'Call subagent with name "live-default-child", agent "live-e2e-ext-default", title "Live default extension check", task "Follow your exact built-in instructions."., and async false.',
	'Call subagent with name "live-allow-child", agent "live-e2e-ext-allow", title "Live allow extension check", task "Follow your exact built-in instructions."., and async false.',
	'Call subagent with name "live-managed-child", agent "live-e2e-ext-managed", title "Live managed extension check", task "Follow your exact built-in instructions."., and async false.',
	'Call subagent with name "live-git-child", agent "live-e2e-ext-git", title "Live Git extension check", task "Follow your exact built-in instructions."., and async false.',
	'After all four tool calls return, reply with exactly "LIVE_E2E_EXTENSIONS_OK" and nothing else.',
	"Do not call any other tools.",
].join(" ");

mkdirSync(sessionDir, { recursive: true });

mkdirSync(agentsDir, { recursive: true });

mkdirSync(extensionsDir, { recursive: true });

mkdirSync(snapshotsDir, { recursive: true });

copyLiveConfig(sourceConfigDir, configDir, ["auth.json", "settings.json", "models.json", "mcp.json"]);

const settingsPath = join(configDir, "settings.json");

const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};

const configuredSources = new Set((settings.packages ?? []).map((entry) => readJsonString(entry) ?? entry.source));

settings.packages = [...(settings.packages ?? []), `npm:${managedPackageName}`];

if (!configuredSources.has(managedGitSource)) settings.packages.push(managedGitSource);

writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");

mkdirSync(dirname(managedExtensionFile), { recursive: true });

writeFileSync(
	join(managedPackageRoot, "package.json"),
	JSON.stringify(
		{
			name: managedPackageName,
			version: "9.9.9",
			pi: { extensions: ["src/index.ts"] },
		},
		null,
		2,
	),
	"utf8",
);

writeFileSync(
	join(agentsDir, "live-e2e-ext-default.md"),
	`---\nname: live-e2e-ext-default\ndescription: Live extensions default-load smoke test agent.\n${liveThinkingLine(LIVE_TEST_MODEL)}auto-exit: true\nmode: background\nasync: false\nspawning: false\nextensions: ${allowedExtensionFile}, ${blockedExtensionFile}\n---\n\nFirst call \`allowed_probe_tool\`.\nThen call \`blocked_probe_tool\`.\nThen reply with exactly \`LIVE_EXT_DEFAULT_OK\`.`,
	"utf8",
);

writeFileSync(
	join(agentsDir, "live-e2e-ext-allow.md"),
	`---\nname: live-e2e-ext-allow\ndescription: Live extensions allowlist smoke test agent.\n${liveThinkingLine(LIVE_TEST_MODEL)}auto-exit: true\nmode: background\nasync: false\nspawning: false\nextensions: ./extensions/live-e2e-allowed.ts\n---\n\nCall \`allowed_probe_tool\` exactly once.\nThen reply with exactly \`LIVE_EXT_ALLOW_OK\`.`,
	"utf8",
);

writeFileSync(
	join(agentsDir, "live-e2e-ext-managed.md"),
	`---\nname: live-e2e-ext-managed\ndescription: Live managed extension reuse smoke test agent.\n${liveThinkingLine(LIVE_TEST_MODEL)}auto-exit: true\nmode: background\nasync: false\nspawning: false\nextensions: npm:${managedPackageName}\n---\n\nCall \`managed_probe_tool\` exactly once.\nThen reply with exactly \`LIVE_EXT_MANAGED_OK\`.`,
	"utf8",
);

writeFileSync(
	join(agentsDir, "live-e2e-ext-git.md"),
	`---\nname: live-e2e-ext-git\ndescription: Live managed Git extension reuse smoke test agent.\n${liveThinkingLine(LIVE_TEST_MODEL)}auto-exit: true\nmode: background\nasync: false\nspawning: false\nextensions: ${managedGitSource}\ntools: git_probe_tool\n---\n\nCall \`git_probe_tool\` exactly once.\nThen reply with exactly \`LIVE_EXT_GIT_OK\`.`,
	"utf8",
);

mkdirSync(join(managedGitRemote, "extensions"), { recursive: true });

writeFileSync(
	join(managedGitRemote, "extensions", "index.ts"),
	`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "git_probe_tool",
    label: "Git Probe Tool",
    description: "Proves the configured managed Git package was reused",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: "MANAGED_GIT_EXTENSION_OK" }],
        details: {},
      };
    },
  });
}
`,
	"utf8",
);

git(managedGitRemote, ["init", "-q", "-b", "main"]);

git(managedGitRemote, ["add", "-A"]);

git(managedGitRemote, [
	"-c",
	"user.name=Live Fixture",
	"-c",
	"user.email=live-fixture@example.invalid",
	"-c",
	"commit.gpgsign=false",
	"commit",
	"-q",
	"-m",
	"managed git extension fixture",
]);

writeFileSync(
	managedExtensionFile,
	`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "managed_probe_tool",
    label: "Managed Probe Tool",
    description: "Proves the configured managed package was reused",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: "MANAGED_PACKAGE_VERSION_9.9.9" }],
        details: {},
      };
    },
  });

}
`,
	"utf8",
);

writeFileSync(
	allowedExtensionFile,
	`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "allowed_probe_tool",
    label: "Allowed Probe Tool",
    description: "Live extensions allowlist probe",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: "ALLOWED_PROBE_OK" }],
        details: {},
      };
    },
  });

  pi.on("session_start", () => {
    const agent = process.env.PI_SUBAGENT_AGENT;
    if (!agent || !agent.startsWith("live-e2e-ext-")) return;
    const outDir = process.env.PI_E2E_EXT_SNAPSHOT_DIR;
    if (!outDir) return;
    setTimeout(() => {
      mkdirSync(outDir, { recursive: true });
      const out = join(outDir, agent + ".json");
      writeFileSync(
        out,
        JSON.stringify({
          active: pi.getActiveTools(),
          all: pi.getAllTools().map((tool) => tool.name),
        }, null, 2),
        "utf8",
      );
    }, 0);
  });
}
`,
	"utf8",
);

writeFileSync(
	blockedExtensionFile,
	`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readJsonString } from "../src/session/session-json.ts";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "blocked_probe_tool",
    label: "Blocked Probe Tool",
    description: "Live extensions blocked probe",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: "BLOCKED_PROBE_OK" }],
        details: {},
      };
    },
  });
}
`,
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

function getToolResults(events, toolName, predicate = () => true) {
	return events
		.filter(
			(event) =>
				event.type === "message" &&
				event.message?.role === "toolResult" &&
				event.message.toolName === toolName &&
				predicate(event.message),
		)
		.map((event) => event.message);
}

function getParentEvents() {
	for (const file of listJsonlFiles(sessionDir)) {
		const events = parseJsonl(file);

		if (getUserText(events).includes("LIVE_E2E_EXTENSIONS_OK")) {
			return { file, events };
		}
	}

	return null;
}

function readSnapshot(agentName) {
	const file = join(snapshotsDir, `${agentName}.json`);

	if (!existsSync(file)) {
		throw new Error(`Missing snapshot for ${agentName}: ${file}`);
	}

	return JSON.parse(readFileSync(file, "utf8"));
}

try {
	execFileSync(
		piBin,
		["-p", "--model", LIVE_TEST_MODEL, "--no-extensions", "-e", extensionSource, "--session-dir", sessionDir, prompt],
		{
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: LIVE_PI_RUN_TIMEOUT_MS,
			killSignal: "SIGKILL",
			env: buildRootPiEnv(configDir, process.env, {
				...managedGitEnv,
				PI_E2E_EXT_SNAPSHOT_DIR: snapshotsDir,
				PI_SUBAGENT_PI_COMMAND: piBin,
			}),
		},
	);

	const parent = getParentEvents();

	if (!parent) throw new Error("Could not find parent session events.");

	const assistantTexts = getAssistantTexts(parent.events);

	if (!assistantTexts.includes("LIVE_E2E_EXTENSIONS_OK")) {
		throw new Error("Parent did not produce LIVE_E2E_EXTENSIONS_OK.");
	}

	const subagentResults = getToolResults(
		parent.events,
		"subagent",
		(message) => message.details?.status === "completed" && !!message.details?.sessionFile,
	);

	if (subagentResults.length !== 4) {
		throw new Error(`Expected 4 subagent tool results, got ${subagentResults.length}.`);
	}

	const byName = new Map();

	for (const result of subagentResults) {
		const details = result.details ?? {};

		if (details.status !== "completed") {
			throw new Error(`Expected completed status, got ${details.status ?? "missing"}.`);
		}

		if (details.async !== false) {
			throw new Error(`Expected async false, got ${details.async ?? "missing"}.`);
		}

		if (!details.sessionFile || !existsSync(details.sessionFile)) {
			throw new Error("Missing child sessionFile.");
		}

		byName.set(details.name, details);
	}

	const defaultDetails = byName.get("live-default-child");
	const allowDetails = byName.get("live-allow-child");
	const managedDetails = byName.get("live-managed-child");
	const gitDetails = byName.get("live-git-child");

	if (!defaultDetails || !allowDetails || !managedDetails || !gitDetails) {
		throw new Error(`Missing expected child results. Names seen: ${JSON.stringify([...byName.keys()])}`);
	}

	const defaultEvents = parseJsonl(defaultDetails.sessionFile);
	const allowEvents = parseJsonl(allowDetails.sessionFile);
	const managedEvents = parseJsonl(managedDetails.sessionFile);
	const gitEvents = parseJsonl(gitDetails.sessionFile);

	if (!getAssistantTexts(defaultEvents).some((text) => text.includes("LIVE_EXT_DEFAULT_OK"))) {
		throw new Error("Default child did not produce LIVE_EXT_DEFAULT_OK.");
	}

	if (!getAssistantTexts(allowEvents).some((text) => text.includes("LIVE_EXT_ALLOW_OK"))) {
		throw new Error("Allowlist child did not produce LIVE_EXT_ALLOW_OK.");
	}

	if (!getAssistantTexts(managedEvents).some((text) => text.includes("LIVE_EXT_MANAGED_OK"))) {
		throw new Error("Managed child did not produce LIVE_EXT_MANAGED_OK.");
	}

	if (
		!getToolResults(managedEvents, "managed_probe_tool").some((message) =>
			message.content?.some((part) => part.type === "text" && part.text.includes("MANAGED_PACKAGE_VERSION_9.9.9")),
		)
	) {
		throw new Error("Managed child did not execute the configured managed package tool.");
	}

	if (!getAssistantTexts(gitEvents).some((text) => text.includes("LIVE_EXT_GIT_OK"))) {
		throw new Error("Git child did not produce LIVE_EXT_GIT_OK.");
	}

	if (
		!getToolResults(gitEvents, "git_probe_tool").some(
			(message) =>
				message.isError !== true &&
				message.content?.some((part) => part.type === "text" && part.text.includes("MANAGED_GIT_EXTENSION_OK")),
		)
	) {
		throw new Error("Git child did not successfully execute git_probe_tool from the managed checkout.");
	}

	// Pi cloned the source into its managed Git root (a local source would load in place, with no clone).
	if (!existsSync(join(managedGitRoot, ".git"))) {
		throw new Error(`Pi did not clone the configured Git source into ${managedGitRoot}.`);
	}

	const gitExtensionEntry = JSON.parse(readFileSync(`${gitDetails.sessionFile}.ext`, "utf8").trim());

	if (!gitExtensionEntry.extensions?.includes(managedGitRoot)) {
		throw new Error(`Git child did not persist the managed checkout path. Entry: ${JSON.stringify(gitExtensionEntry)}`);
	}

	const defaultSnapshot = readSnapshot("live-e2e-ext-default");
	const allowSnapshot = readSnapshot("live-e2e-ext-allow");

	if (!defaultSnapshot.all?.includes("allowed_probe_tool") || !defaultSnapshot.all?.includes("blocked_probe_tool")) {
		throw new Error(`Default child did not load all probe extensions. Snapshot: ${JSON.stringify(defaultSnapshot)}`);
	}

	if (
		!defaultSnapshot.active?.includes("allowed_probe_tool") ||
		!defaultSnapshot.active?.includes("blocked_probe_tool")
	) {
		throw new Error(`Default child did not keep both probe tools active. Snapshot: ${JSON.stringify(defaultSnapshot)}`);
	}

	if (!allowSnapshot.all?.includes("allowed_probe_tool")) {
		throw new Error(`Allowlist child did not load allowed_probe_tool. Snapshot: ${JSON.stringify(allowSnapshot)}`);
	}

	if (allowSnapshot.all?.includes("blocked_probe_tool") || allowSnapshot.active?.includes("blocked_probe_tool")) {
		throw new Error(`Allowlist child still loaded blocked_probe_tool. Snapshot: ${JSON.stringify(allowSnapshot)}`);
	}

	console.log(
		`live extensions ok: unrestricted child loaded both probe tools, allowlisted child loaded only allowed_probe_tool, configured npm allowlist reused ${managedPackageRoot}, configured Git allowlist reused ${managedGitRoot} (${defaultDetails.id}, ${allowDetails.id}, ${managedDetails.id}, ${gitDetails.id})`,
	);
} finally {
	for (const file of [allowedExtensionFile, blockedExtensionFile]) {
		try {
			unlinkSync(file);
		} catch {}
	}

	if (!keepTmp) {
		try {
			rmSync(tmpRoot, { recursive: true, force: true });
		} catch {}
	}
}
