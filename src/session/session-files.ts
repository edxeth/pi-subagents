import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import { parseMessageRule } from "../agents/message-rule-syntax.ts";
import { SUBAGENTS_SECTION } from "../agents/roster-section.ts";
import { HERDR_PLACEMENT_POLICIES } from "../mux/herdr-placement-policy.ts";
import { isSwarmLeadMessageType } from "../swarm/swarm-message-types.ts";
import type { SessionEntryLike } from "../types.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonObject,
	readJsonString,
	readJsonStringArray,
} from "./session-json.ts";
import { readSidecar, replaceSidecar, sessionSidecarPath } from "./session-sidecars.ts";

const RESUME_MODE = Type.Enum(["interactive", "background"]);

const SESSION_MODE = Type.Enum(["standalone", "lineage-only", "fork"]);

export type ResumeMode = Static<typeof RESUME_MODE>;

export type SubagentSessionMode = Static<typeof SESSION_MODE>;

export type SeededSessionMode = Exclude<SubagentSessionMode, "standalone">;

const WORKTREE_PATH = Type.String({ minLength: 1 });

const WORKTREE = Type.Object({
	childId: WORKTREE_PATH,
	recordsFolder: WORKTREE_PATH,
	worktreePath: WORKTREE_PATH,
	branch: WORKTREE_PATH,
	snapshotCommit: WORKTREE_PATH,
	parentRoot: WORKTREE_PATH,
	relativeCwd: Type.String(),
	commonDir: WORKTREE_PATH,
	root: WORKTREE_PATH,
	repositoryRoot: WORKTREE_PATH,
});

const VERIFIER_RUN = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

export type PersistedWorktreeLaunchMetadata = Static<typeof WORKTREE>;

export type PersistedVerifierRunLaunchMetadata = Static<typeof VERIFIER_RUN>;

function isMessageRule(value: string) {
	try {
		parseMessageRule(value);

		return true;
	} catch {
		return false;
	}
}

const MESSAGE_RULE = Type.Refine(Type.String(), isMessageRule);

// WARNING: a malformed value of these fields is dropped and never refuses a resume.
export const DESCRIPTIVE_LAUNCH_FIELDS = Type.Object({
	timestamp: Type.String(),
	name: Type.String(),
	title: Type.Optional(Type.String()),
	sessionTitle: Type.Optional(Type.String()),
	sessionMode: SESSION_MODE,
	autoExit: Type.Optional(Type.Boolean()),
	parentClosePolicy: Type.Enum(["terminate", "continue"]),
	// WARNING: deprecated alias; readers treat blocking: true as async: false, so prefer async.
	blocking: Type.Optional(Type.Boolean()),
	async: Type.Boolean(),
	modelSource: Type.Optional(Type.Enum(["parent", "agent", "launch-override", "resume-override"])),
	requestedModelOverride: Type.Optional(Type.String()),
	requestedThinkingOverride: Type.Optional(Type.String()),
	ignoredModelOverride: Type.Optional(Type.String()),
	ignoredThinkingOverride: Type.Optional(Type.String()),
	injectSkills: Type.Optional(Type.String()),
	spawnableAgents: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Literal(true)])),
	spawnBudget: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	inheritAppendSystem: Type.Optional(Type.Boolean()),
	noSession: Type.Boolean(),
	trustProject: Type.Optional(Type.Boolean()),
	taskExpansion: Type.Optional(Type.Literal("shell")),
	idleAlert: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
	reportContextUsage: Type.Optional(Type.Boolean()),
	herdrPlacementPolicy: Type.Optional(Type.Enum(HERDR_PLACEMENT_POLICIES)),
});

// WARNING: a malformed value of these fields makes a resume refuse: launching without it would widen what the child may do.
export const POLICY_LAUNCH_FIELDS = Type.Object({
	agent: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	modelRef: Type.Optional(Type.String()),
	definitionModel: Type.Optional(Type.String()),
	definitionThinking: Type.Optional(Type.String()),
	allowedModels: Type.Optional(Type.String()),
	tools: Type.Optional(Type.String()),
	skills: Type.Optional(Type.String()),
	agentConfigDir: Type.String(),
	cwd: Type.String(),
	systemPrompt: Type.Optional(Type.String()),
	timeoutWarnThreshold: Type.Optional(Type.String()),
	contextWarnThreshold: Type.Optional(Type.String()),
	contextWarnStep: Type.Optional(Type.String()),
	flags: Type.Optional(Type.String()),
	env: Type.Optional(Type.String()),
	denyEnv: Type.Optional(Type.String()),
	allowModelOverride: Type.Optional(Type.Boolean()),
	noContextFiles: Type.Boolean(),
	boundarySystemPrompt: Type.Boolean(),
	timeout: Type.Optional(Type.Number()),
	idleTimeout: Type.Optional(Type.Number()),
	replyDeadline: Type.Optional(Type.Number()),
	denyTools: Type.Array(Type.String()),
	extensions: Type.Optional(Type.Array(Type.String())),
	messageTo: Type.Optional(MESSAGE_RULE),
	messageFrom: Type.Optional(MESSAGE_RULE),
	systemPromptMode: Type.Optional(Type.Enum(["append", "replace"])),
	onTimeout: Type.Optional(Type.Enum(["report", "block-resume"])),
	worktree: Type.Optional(WORKTREE),
	verifierRun: Type.Optional(VERIFIER_RUN),
});

type LaunchFields = Static<typeof DESCRIPTIVE_LAUNCH_FIELDS> & Static<typeof POLICY_LAUNCH_FIELDS>;

export type PersistedSubagentLaunchMetadata = { version: 1; mode: ResumeMode } & LaunchFields;

export const STORED_LAUNCH_METADATA = Type.Object({
	version: Type.Literal(1),
	mode: RESUME_MODE,
	...Type.Partial(DESCRIPTIVE_LAUNCH_FIELDS).properties,
	...Type.Partial(POLICY_LAUNCH_FIELDS).properties,
	invalidPolicyFields: Type.Optional(Type.Array(Type.String())),
});

export type StoredSubagentLaunchMetadata = Static<typeof STORED_LAUNCH_METADATA>;

export const SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE = "pi-subagents_launch_metadata";

const LAUNCH_MARKER = Type.Object({
	type: Type.Literal("custom"),
	customType: Type.Literal(SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE),
});

export function generateSubagentSessionFile(sessionDir: string) {
	const ts = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23)}Z`;
	const id = randomBytes(14).toString("hex");

	return join(sessionDir, `${ts}_${id.slice(0, 8)}-${id.slice(8, 16)}-${id.slice(16, 24)}-${id.slice(24)}.jsonl`);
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

export interface ChildSessionSeedOptions {
	sessionName?: string;
	activeLeafId?: string | null;
}

function childSessionHeader(cwd: string, parentSession: string, sessionName: string | undefined) {
	return {
		type: "session",
		version: 3,
		id: randomUUID(),
		timestamp: new Date().toISOString(),
		cwd,
		...(sessionName ? { name: sessionName } : undefined),
		parentSession,
	};
}

function isParentOnlyEntry(entry: SessionEntry) {
	if (!("customType" in entry)) return false;

	// WARNING: nothing writes subagent_roster now, but sessions of earlier versions hold it.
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

type SystemPromptPatch = { sections?: Record<string, string | null> };

function withoutAgentListSection<T extends SystemPromptPatch>(message: T) {
	if (!message.sections || !(SUBAGENTS_SECTION in message.sections)) return message;
	const { [SUBAGENTS_SECTION]: _parentList, ...sections } = message.sections;

	return { ...message, sections };
}

function withoutParentAgentList(entry: SessionEntry) {
	if (entry.type === "message" && entry.message.role === "system")
		return { ...entry, message: withoutAgentListSection(entry.message) };

	if (entry.type === "compaction" && entry.systemMessage)
		return { ...entry, systemMessage: withoutAgentListSection(entry.systemMessage) };

	return entry;
}

function inheritForkBranch(parentSessionFile: string, cwd: string, activeLeafId: string | null | undefined) {
	const parentManager = SessionManager.open(parentSessionFile, undefined, cwd);
	const leafId = activeLeafId ?? parentManager.getLeafId();
	const branch: SessionEntry[] = [];

	if (!leafId) return branch;
	const rawBranch = parentManager.getBranch(leafId);
	const nextKept = nextKeptEntryIds(rawBranch);
	let prevId: string | null = null;

	for (const entry of rawBranch) {
		if (isParentOnlyEntry(entry)) continue;
		const copy = { ...withoutParentAgentList(entry), parentId: prevId };

		if (copy.type === "compaction")
			copy.firstKeptEntryId = nextKept.get(copy.firstKeptEntryId) ?? copy.firstKeptEntryId;
		branch.push(copy);
		prevId = entry.id;
	}

	return branch;
}

export function seedSubagentSessionFile(
	mode: SeededSessionMode,
	parentSessionFile: string,
	childSessionFile: string,
	cwd: string,
	{ sessionName, activeLeafId }: ChildSessionSeedOptions = {},
) {
	const inherited = mode === "fork" ? inheritForkBranch(parentSessionFile, cwd, activeLeafId) : [];

	if (inherited.length === 0 && existsSync(childSessionFile)) return;
	const entries = [childSessionHeader(cwd, parentSessionFile, sessionName), ...inherited];

	mkdirSync(dirname(childSessionFile), { recursive: true });
	writeFileSync(childSessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function entryIdOf(line: string) {
	try {
		const entry = parseJson(line);

		return isJsonObject(entry) && entry.type !== "session" ? readJsonString(entry.id) : undefined;
	} catch (error) {
		// WARNING: a child killed while it wrote leaves a torn line, and Pi drops such a line when it loads the session.
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}

function lastEntryId(sessionFile: string) {
	const lines = readFileSync(sessionFile, "utf8").split("\n");

	for (let i = lines.length - 1; i >= 0; i--) {
		const id = entryIdOf(lines[i]);

		if (id !== undefined) return id;
	}

	return null;
}

function appendEntries(sessionFile: string, entries: readonly JsonObject[]) {
	let parentId = lastEntryId(sessionFile);

	const lines = entries.map((entry) => {
		const id = randomUUID().slice(0, 8);
		const line = JSON.stringify({ ...entry, id, parentId, timestamp: new Date().toISOString() });
		parentId = id;

		return `${line}\n`;
	});

	appendFileSync(sessionFile, lines.join(""), "utf8");
}

export function writeChildContextBoundaryEntry(
	childSessionFile: string,
	details: { name: string; spawningAllowed: boolean },
	content: string,
) {
	appendEntries(childSessionFile, [
		{
			type: "custom_message",
			customType: "subagent_boundary",
			content,
			display: false,
			details: { name: details.name, spawningAllowed: details.spawningAllowed },
		},
	]);
}

export function writeSubagentModelStateEntries(
	path: string,
	{ model, thinking }: Pick<PersistedSubagentLaunchMetadata, "model" | "thinking">,
) {
	const slash = model?.indexOf("/") ?? -1;

	if (model === undefined || slash === -1) return;
	const modelChange = { type: "model_change", provider: model.slice(0, slash), modelId: model.slice(slash + 1) };

	appendEntries(
		path,
		thinking ? [modelChange, { type: "thinking_level_change", thinkingLevel: thinking }] : [modelChange],
	);
}

export function writeSubagentLaunchMetadataEntry(path: string, metadata: StoredSubagentLaunchMetadata) {
	appendEntries(path, [{ type: "custom", customType: SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE, data: metadata }]);
}

export function isResumeMode(value: unknown): value is ResumeMode {
	return Value.Check(RESUME_MODE, value);
}

export function isSubagentLaunchMarker(entry: JsonValue | SessionEntryLike | undefined) {
	return Value.Check(LAUNCH_MARKER, entry);
}

export function getSubagentActivityStartIndex(entries: ReadonlyArray<JsonValue | SessionEntryLike>) {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (isSubagentLaunchMarker(entries[i])) return i + 1;
	}

	return 0;
}

export function writeSubagentExtensionEntry(path: string, extensions: string[] | undefined) {
	if (extensions === undefined) return;
	mkdirSync(dirname(path), { recursive: true });
	replaceSidecar(
		sessionSidecarPath(path, "ext"),
		`${JSON.stringify({ extensions, timestamp: new Date().toISOString() })}\n`,
	);
}

export function readSubagentExtensionEntry(path: string) {
	try {
		const record = parseJson(readSidecar(sessionSidecarPath(path, "ext")) ?? "null");

		return readJsonStringArray(readJsonObject(record).extensions);
	} catch {
		return undefined;
	}
}

export function resolveEffectiveSessionMode(agentDefs: AgentDefaults | null) {
	return (agentDefs?.sessionMode ?? "lineage-only") satisfies SubagentSessionMode;
}

export function getNoSessionSeedMode(sessionMode: SubagentSessionMode) {
	return sessionMode === "standalone" ? null : "fork";
}

export function resolveTaskSessionMode(agentDefs: AgentDefaults | null, noSession: boolean) {
	const sessionMode = resolveEffectiveSessionMode(agentDefs);

	return ((noSession ? getNoSessionSeedMode(sessionMode) : null) ?? sessionMode) satisfies SubagentSessionMode;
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
