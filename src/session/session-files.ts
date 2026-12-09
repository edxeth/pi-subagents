import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import type { HerdrPlacementPolicy } from "../mux/herdr-placement-policy.ts";
import type { ParentClosePolicy, SessionEntryLike, SubagentParamsInput } from "../types.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "./session-json.ts";
import { isSwarmLeadMessageType } from "../swarm/swarm-message-types.ts";
import { sessionSidecarPath } from "./session-sidecars.ts";

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export interface ChildContextBoundaryEntryOptions {
	name: string;
	spawningAllowed: boolean;
}

export type ResumeMode = "interactive" | "background";

export interface PersistedSubagentLaunchMetadata {
	version: 1;
	timestamp: string;
	name: string;
	title?: string;
	sessionTitle?: string;
	agent?: string;
	mode: ResumeMode;
	sessionMode: SubagentSessionMode;
	autoExit?: boolean;
	parentClosePolicy: ParentClosePolicy;
	// WARNING: deprecated alias; readers treat blocking: true as async: false, so prefer async.
	blocking?: boolean;
	async: boolean;
	model?: string;
	thinking?: string;
	modelRef?: string;
	definitionModel?: string;
	definitionThinking?: string;
	allowedModels?: string;
	allowModelOverride?: boolean;
	modelSource?: "parent" | "agent" | "launch-override" | "resume-override";
	requestedModelOverride?: string;
	requestedThinkingOverride?: string;
	ignoredModelOverride?: string;
	ignoredThinkingOverride?: string;
	tools?: string;
	skills?: string;
	injectSkills?: string;
	denyTools: string[];
	spawnableAgents?: string[] | true;
	spawnBudget?: number | null;
	extensions?: string[];
	noContextFiles: boolean;
	inheritAppendSystem?: boolean;
	noSession: boolean;
	trustProject?: boolean;
	agentConfigDir: string;
	cwd: string;
	systemPromptMode?: "append" | "replace";
	systemPrompt?: string;
	boundarySystemPrompt: boolean;
	taskExpansion?: "shell";
	timeout?: number;
	idleTimeout?: number;
	idleAlert?: number;
	replyDeadline?: number;
	timeoutWarnThreshold?: string;
	onTimeout?: "report" | "block-resume";
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;
	herdrPlacementPolicy?: HerdrPlacementPolicy;

	flags?: string;
	env?: string;
	denyEnv?: string;
	worktree?: PersistedWorktreeLaunchMetadata;
	verifierRun?: PersistedVerifierRunLaunchMetadata;
	messageTo?: string;
	messageFrom?: string;
}

export type PersistedVerifierRunLaunchMetadata = {
	runId: string;
	index: number;
};

export type PersistedWorktreeLaunchMetadata = {
	childId: string;
	recordsFolder: string;
	worktreePath: string;
	branch: string;
	snapshotCommit: string;
	parentRoot: string;
	relativeCwd: string;
	commonDir: string;
	root: string;
	repositoryRoot: string;
};

export type StoredSubagentLaunchMetadata = { version: 1; mode: ResumeMode } & Partial<
	Omit<PersistedSubagentLaunchMetadata, "version" | "mode">
> & { invalidPolicyFields?: StoredPolicyField[] };

export type StoredPolicyField =
	| "tools"
	| "denyTools"
	| "skills"
	| "extensions"
	| "noContextFiles"
	| "allowModelOverride"
	| "allowedModels"
	| "agent"
	| "model"
	| "thinking"
	| "modelRef"
	| "definitionModel"
	| "definitionThinking"
	| "agentConfigDir"
	| "cwd"
	| "systemPromptMode"
	| "systemPrompt"
	| "boundarySystemPrompt"
	| "timeout"
	| "idleTimeout"
	| "replyDeadline"
	| "timeoutWarnThreshold"
	| "onTimeout"
	| "contextWarnThreshold"
	| "contextWarnStep"
	| "flags"
	| "env"
	| "denyEnv"
	| "worktree"
	| "verifierRun"
	| "messageTo"
	| "messageFrom";

export const SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE = "pi-subagents_launch_metadata";

const ENTRY_MARKER_SCHEMA = Type.Object({
	type: Type.Optional(Type.Unknown()),
	customType: Type.Optional(Type.Unknown()),
});

export function generateSubagentSessionFile(sessionDir: string) {
	const ts = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23)}Z`;

	const uuid = [
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 6),
	].join("-");

	return join(sessionDir, `${ts}_${uuid}.jsonl`);
}

export function subagentSessionFileId(sessionFile: string) {
	const match = /^[^_]+_([0-9a-f-]+)\.jsonl$/.exec(basename(sessionFile));

	if (!match) throw new Error(`${sessionFile} is not a subagent session file name (<timestamp>_<id>.jsonl)`);

	return match[1];
}

export function getDoneSentinelFile(sessionFile: string, id: string) {
	const base = basename(sessionFile, ".jsonl");

	return join(tmpdir(), `pi-subagent-done-${base}-${id}.txt`);
}

interface ChildSessionHeader {
	type: "session";
	version: 3;
	id: string;
	timestamp: string;
	cwd: string;
	name?: string;
	parentSession?: string;
}

function buildChildSessionHeader(cwd: string, sessionName?: string, parentSession?: string) {
	const header: ChildSessionHeader = {
		type: "session",
		version: 3,
		id: randomUUID(),
		timestamp: new Date().toISOString(),
		cwd,
	};

	if (sessionName) header.name = sessionName;

	if (parentSession) header.parentSession = parentSession;

	return header satisfies ChildSessionHeader;
}

function writeHeaderOnlySubagentSessionFile(
	childSessionFile: string,
	cwd = process.cwd(),
	parentSessionFile?: string,
	sessionName?: string,
) {
	if (existsSync(childSessionFile)) return;
	mkdirSync(dirname(childSessionFile), { recursive: true });
	writeFileSync(
		childSessionFile,
		`${JSON.stringify(buildChildSessionHeader(cwd, sessionName, parentSessionFile))}\n`,
		"utf8",
	);
}

function isParentOnlyEntry(entry: SessionEntry) {
	if (!("customType" in entry)) return false;

	return (
		entry.customType === "subagent_roster" ||
		(entry.type === "custom_message" && isSwarmLeadMessageType(entry.customType))
	);
}

function nextKeptEntryIds(rawBranch: SessionEntry[]) {
	const nextKept = new Map<string, string>();
	let dropped: string[] = [];

	for (const entry of rawBranch) {
		if (isParentOnlyEntry(entry)) {
			dropped.push(entry.id);
			continue;
		}

		for (const id of dropped) nextKept.set(id, entry.id);
		dropped = [];
	}

	return nextKept;
}

const AGENT_LIST_SECTION = "subagents";

type SystemPromptPatch = { sections?: Record<string, string | null> };

function withoutAgentListSection<T extends SystemPromptPatch>(message: T) {
	if (!message.sections || !(AGENT_LIST_SECTION in message.sections)) return message;
	const { [AGENT_LIST_SECTION]: _parentList, ...sections } = message.sections;

	return { ...message, sections };
}

function withoutParentAgentList(entry: SessionEntry) {
	if (entry.type === "message" && entry.message.role === "system")
		return { ...entry, message: withoutAgentListSection(entry.message) };

	if (entry.type === "compaction" && entry.systemMessage)
		return { ...entry, systemMessage: withoutAgentListSection(entry.systemMessage) };

	return entry;
}

function inheritForkBranch(parentManager: SessionManager, leafId: string) {
	const rawBranch = parentManager.getBranch(leafId);
	const nextKept = nextKeptEntryIds(rawBranch);
	const branch: SessionEntry[] = [];
	let prevId: string | null = null;

	for (const entry of rawBranch) {
		if (isParentOnlyEntry(entry)) continue;
		const copy = { ...withoutParentAgentList(entry), parentId: prevId };

		if (copy.type === "compaction")
			copy.firstKeptEntryId = nextKept.get(copy.firstKeptEntryId) ?? copy.firstKeptEntryId;
		branch.push(copy);
		prevId = entry.id;
	}

	return (branch.length > 0 ? branch : undefined) satisfies SessionEntry[] | undefined;
}

function seedForkSubagentSessionFile(
	parentSessionFile: string,
	childSessionFile: string,
	cwd: string,
	seedOptions?: {
		sessionName?: string;
		activeLeafId?: string | null;
	},
) {
	const parentManager = SessionManager.open(parentSessionFile, undefined, cwd);
	const leafId = seedOptions?.activeLeafId ?? parentManager.getLeafId();

	if (!leafId) {
		writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, seedOptions?.sessionName);

		return;
	}

	const branch = inheritForkBranch(parentManager, leafId);

	if (!branch) {
		writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, seedOptions?.sessionName);

		return;
	}

	const header = buildChildSessionHeader(cwd, seedOptions?.sessionName, parentSessionFile);

	writeFileSync(childSessionFile, `${[header, ...branch].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

export function seedSubagentSessionFile(
	mode: Exclude<SubagentSessionMode, "standalone">,
	parentSessionFile: string,
	childSessionFile: string,
	cwd = process.cwd(),
	seedOptions?: {
		sessionName?: string;
		activeLeafId?: string | null;
	},
) {
	mkdirSync(dirname(childSessionFile), { recursive: true });

	if (mode === "lineage-only") {
		writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, seedOptions?.sessionName);

		return;
	}

	seedForkSubagentSessionFile(parentSessionFile, childSessionFile, cwd, seedOptions);
}

function readScannedEntryId(entry: JsonValue) {
	if (!isJsonObject(entry) || entry.type === "session") return undefined;

	return readJsonString(entry.id);
}

function getLastSessionEntryId(sessionFile: string) {
	if (!existsSync(sessionFile)) return null;

	const lines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const id = readScannedEntryId(parseJson(lines[i]));

			if (id !== undefined) return id;
		} catch {}
	}

	return null;
}

export function writeChildContextBoundaryEntry(
	childSessionFile: string,
	options: ChildContextBoundaryEntryOptions,
	content: string,
) {
	if (!existsSync(childSessionFile)) return;
	const parentId = getLastSessionEntryId(childSessionFile);

	const line = JSON.stringify({
		type: "custom_message",
		customType: "subagent_boundary",
		content,
		display: false,
		details: { name: options.name, spawningAllowed: options.spawningAllowed },
		id: randomUUID().replace(/-/g, "").slice(0, 8),
		parentId,
		timestamp: new Date().toISOString(),
	});

	writeFileSync(childSessionFile, `${line}\n`, { flag: "a" });
}

export function writeSubagentExtensionEntry(path: string, extensions: string[] | undefined) {
	if (extensions === undefined) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		sessionSidecarPath(path, "ext"),
		`${JSON.stringify({ extensions, timestamp: new Date().toISOString() })}\n`,
	);
}

export function writeSubagentModelStateEntries(
	path: string,
	metadata: Pick<PersistedSubagentLaunchMetadata, "model" | "thinking">,
) {
	if (!metadata.model) return;
	const slash = metadata.model.indexOf("/");

	if (slash === -1) return;
	mkdirSync(dirname(path), { recursive: true });

	if (!existsSync(path)) writeHeaderOnlySubagentSessionFile(path);
	let parentId = getLastSessionEntryId(path);
	const modelId = randomUUID().slice(0, 8);
	appendFileSync(
		path,
		`${JSON.stringify({
			type: "model_change",
			id: modelId,
			parentId,
			timestamp: new Date().toISOString(),
			provider: metadata.model.slice(0, slash),
			modelId: metadata.model.slice(slash + 1),
		})}\n`,
		"utf8",
	);
	parentId = modelId;

	if (!metadata.thinking) return;
	appendFileSync(
		path,
		`${JSON.stringify({
			type: "thinking_level_change",
			id: randomUUID().slice(0, 8),
			parentId,
			timestamp: new Date().toISOString(),
			thinkingLevel: metadata.thinking,
		})}\n`,
		"utf8",
	);
}

export function writeSubagentLaunchMetadataEntry(path: string, metadata: StoredSubagentLaunchMetadata) {
	if (!existsSync(path)) return;
	const parentId = getLastSessionEntryId(path);

	const line = JSON.stringify({
		type: "custom",
		customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
		data: metadata,
		id: randomUUID().replace(/-/g, "").slice(0, 8),
		parentId,
		timestamp: new Date().toISOString(),
	});

	appendFileSync(path, `${line}\n`, "utf8");
}

const waitForSessionFile: (path: string, timeoutMs?: number, startedAt?: number) => Promise<boolean> = async (
	path,
	timeoutMs = 5000,
	startedAt = Date.now(),
) => {
	if (existsSync(path)) return true;

	if (Date.now() - startedAt >= timeoutMs) return false;
	await new Promise<void>((resolve) => setTimeout(resolve, 100));

	return waitForSessionFile(path, timeoutMs, startedAt);
};

export async function writeSubagentLaunchMetadataEntryWhenReady(
	path: string,
	metadata: PersistedSubagentLaunchMetadata,
	timeoutMs = 5000,
) {
	if (await waitForSessionFile(path, timeoutMs)) {
		writeSubagentLaunchMetadataEntry(path, metadata);

		return;
	}

	writeHeaderOnlySubagentSessionFile(path, metadata.cwd, undefined, metadata.sessionTitle);
	writeSubagentLaunchMetadataEntry(path, metadata);
}

export function isResumeMode(value: unknown): value is ResumeMode {
	return value === "interactive" || value === "background";
}

export function isSubagentLaunchMarker(entry: JsonValue | SessionEntryLike | undefined) {
	return (
		Value.Check(ENTRY_MARKER_SCHEMA, entry) &&
		entry.type === "custom" &&
		entry.customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE
	);
}

export function getSubagentActivityStartIndex(entries: ReadonlyArray<JsonValue | SessionEntryLike>) {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (isSubagentLaunchMarker(entries[i])) return i + 1;
	}

	return 0;
}

export function readSubagentExtensionEntry(path: string) {
	try {
		const extPath = sessionSidecarPath(path, "ext");

		if (!existsSync(extPath)) return undefined;
		const content = readFileSync(extPath, "utf8");
		const entry = JSON.parse(content.trim());

		if (Array.isArray(entry?.extensions)) return entry.extensions;
	} catch {}

	return undefined;
}

export function resolveEffectiveSessionMode(_params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	if (agentDefs?.sessionMode) return agentDefs.sessionMode satisfies SubagentSessionMode;

	return "lineage-only" satisfies SubagentSessionMode;
}

export type ResolveSubagentNoSession = (agentDefs: AgentDefaults | null) => boolean;

export function resolveTaskSessionMode(
	agentDefs: AgentDefaults | null,
	resolveSubagentNoSession: ResolveSubagentNoSession,
	getNoSessionSeedMode: (sessionMode: SubagentSessionMode) => Exclude<SubagentSessionMode, "standalone"> | null,
) {
	const sessionMode = resolveEffectiveSessionMode({}, agentDefs);

	if (!resolveSubagentNoSession(agentDefs)) return sessionMode satisfies SubagentSessionMode;

	return (getNoSessionSeedMode(sessionMode) ?? sessionMode) satisfies SubagentSessionMode;
}

export function buildPiPromptArgs(skills: string[], taskArg: string, directTask: boolean) {
	const skillPrompts = skills.map((skill) => `/skill:${skill}`);
	const isArtifactTask = taskArg.startsWith("@");
	const needsSeparator = isArtifactTask && (skillPrompts.length > 0 || directTask);

	return [...(needsSeparator ? [""] : []), ...skillPrompts, taskArg];
}

export function buildIdentityBlock(agentDefs: AgentDefaults | null, systemPrompt?: string) {
	return [agentDefs?.body, systemPrompt]
		.filter((value): value is string => value !== undefined && value.trim() !== "")
		.join("\n\n");
}
