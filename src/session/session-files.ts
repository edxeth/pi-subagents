import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDefaults } from "../agents/definitions.ts";
import type { HerdrPlacementPolicy } from "../mux/herdr-surfaces.ts";
import type { ZellijPlacementPolicy } from "../mux/zellij-placement.ts";
import type { ParentClosePolicy, SessionEntryLike, SubagentParamsInput } from "../types.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "./session-json.ts";

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

/** The subset of the launch-time boundary options that the persisted boundary entry records. */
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
	/** @deprecated compat — stop writing. Readers treat `blocking: true` as `async: false`. */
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
	/** Optional for legacy sessions; resume treats a missing grant as deny-all. */
	spawnableAgents?: string[] | true;
	/** Optional for legacy sessions; resume treats a missing grant as zero. */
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
	/** Wall-clock budget the parent re-arms when this session is resumed. */
	timeout?: number;
	/** Idle budget the parent re-arms when this session is resumed. */
	idleTimeout?: number;
	/** The agent's `reply-deadline` in seconds, which a resume passes again; absent when the agent set none. */
	replyDeadline?: number;
	timeoutWarnThreshold?: string;
	onTimeout?: "report" | "block-resume";
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;
	herdrPlacementPolicy?: HerdrPlacementPolicy;
	zellijPlacementPolicy?: ZellijPlacementPolicy;
	zellijPlacementGroupKey?: string;

	flags?: string;
	env?: string;
	/** Comma- or newline-separated env names (with `*` globs) excluded from the inherited parent env. */
	denyEnv?: string;
	/** The child worktree this child runs in; absent for a child that runs in its source cwd and for sessions launched before worktrees existed. */
	worktree?: PersistedWorktreeLaunchMetadata;
	/** The llm-as-a-verifier attempt this session is; absent for every other child. Attempt sessions are not resumable. */
	verifierRun?: PersistedVerifierRunLaunchMetadata;
	/** The agent's `message-to` rule as written by `formatMessageRule`; absent means the default `parent, children`. */
	messageTo?: string;
	/** The agent's `message-from` rule, like `messageTo`. */
	messageFrom?: string;
}

/**
 * The verified run an attempt session belongs to, written by the fan-out launch.
 * A type alias, not an interface, so it stays assignable to the JSON value the metadata reader decodes.
 */
export type PersistedVerifierRunLaunchMetadata = {
	runId: string;
	/** 1-based attempt index: the attempt is `w<index>`. */
	index: number;
};

/**
 * Where a worktree child runs and what it hands back to. Every path is absolute.
 * A type alias, not an interface, so it stays assignable to the JSON value the metadata reader decodes.
 */
export type PersistedWorktreeLaunchMetadata = {
	/** Short form of the child session id, from the session file name (`subagentSessionFileId`). */
	childId: string;
	/** `<commonDir>/pi-subagents/<childId>`: the record and the claim. */
	recordsFolder: string;
	/** Top-level folder of the child worktree. */
	worktreePath: string;
	/** The child branch. */
	branch: string;
	/** The launch snapshot commit. */
	snapshotCommit: string;
	/** Top-level folder of the parent checkout the child hands back to. */
	parentRoot: string;
	/** The child's cwd below the worktree's top level; empty at the top level. */
	relativeCwd: string;
	/** Git common dir of the repository. */
	commonDir: string;
	/** The worktree root every nested child of the top-level session uses. */
	root: string;
	/** The top-level session's repository root, which names artifacts. */
	repositoryRoot: string;
};

/**
 * A launch metadata record as read back from a session file.
 *
 * Only `version` and `mode` select a record. Every other field was written by
 * some version of this extension and may be missing, or malformed after a
 * hand edit, so each one is optional and decoded on its own. A field that fails
 * its decode is omitted; it never rejects the record. That matters for the
 * spawn grant (`spawnBudget`, `spawnableAgents`, `denyTools`): the first
 * selected record owns it. An omitted `spawnBudget` or `spawnableAgents` reads
 * as the restrictive default (zero budget, no spawnable agents), and a list
 * keeps only its string names, so an unrelated bad field can neither widen the
 * grant nor hand authority to a later record.
 *
 * Execution-policy fields (see `StoredPolicyField`) are different. Absent
 * means a legacy record and keeps its default. Present but malformed means
 * the constraint is unknown, and the default would widen capabilities or drop
 * a budget. Decoding omits the value and names the field in
 * `invalidPolicyFields` so resume refuses instead of launching. The marker is
 * read-side only and is never written.
 */
export type StoredSubagentLaunchMetadata = { version: 1; mode: ResumeMode } & Partial<
	Omit<PersistedSubagentLaunchMetadata, "version" | "mode">
> & { invalidPolicyFields?: StoredPolicyField[] };

/**
 * Stored fields that resume turns into launch arguments, environment, budgets
 * or agent and model selection, or into a refusal (`verifierRun`). A present
 * value that fails its decode makes the whole launch policy unknown.
 */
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

/** Matches any object entry, whether parsed from JSONL or already shaped by a caller. */
const ENTRY_MARKER_SCHEMA = Type.Object({
	type: Type.Optional(Type.Unknown()),
	customType: Type.Optional(Type.Unknown()),
});

/**
 * Generate a unique session file path for a subagent.
 */
export function generateSubagentSessionFile(sessionDir: string): string {
	const ts = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23)}Z`;

	const uuid = [
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 10),
		Math.random().toString(16).slice(2, 6),
	].join("-");

	return join(sessionDir, `${ts}_${uuid}.jsonl`);
}

/**
 * The random id part of a session file name that `generateSubagentSessionFile`
 * made (`<timestamp>_<id>.jsonl`). A worktree child's id comes from it, because
 * the worktree exists before the session header does; resume recomputes it
 * from the same name.
 */
export function subagentSessionFileId(sessionFile: string): string {
	const match = /^[^_]+_([0-9a-f-]+)\.jsonl$/.exec(basename(sessionFile));

	if (!match) throw new Error(`${sessionFile} is not a subagent session file name (<timestamp>_<id>.jsonl)`);

	return match[1];
}

export function getDoneSentinelFile(sessionFile: string, id: string): string {
	const base = basename(sessionFile, ".jsonl");

	return join(tmpdir(), `pi-subagent-done-${base}-${id}.txt`);
}

/** The session header line a child session file starts with. `name` and `parentSession` are written only when known. */
interface ChildSessionHeader {
	type: "session";
	version: 3;
	id: string;
	timestamp: string;
	cwd: string;
	name?: string;
	parentSession?: string;
}

function buildChildSessionHeader(cwd: string, sessionName?: string, parentSession?: string): ChildSessionHeader {
	const header: ChildSessionHeader = {
		type: "session",
		version: 3,
		id: randomUUID(),
		timestamp: new Date().toISOString(),
		cwd,
	};

	if (sessionName) header.name = sessionName;

	if (parentSession) header.parentSession = parentSession;

	return header;
}

function writeHeaderOnlySubagentSessionFile(
	childSessionFile: string,
	cwd = process.cwd(),
	parentSessionFile?: string,
	sessionName?: string,
): void {
	if (existsSync(childSessionFile)) return;
	mkdirSync(dirname(childSessionFile), { recursive: true });
	writeFileSync(
		childSessionFile,
		`${JSON.stringify(buildChildSessionHeader(cwd, sessionName, parentSessionFile))}\n`,
		"utf8",
	);
}

/** The parent branch a fork child inherits, roster-free and re-chained, or undefined when nothing survives. */
function inheritForkBranch(parentManager: SessionManager, leafId: string): SessionEntry[] | undefined {
	// Filter roster reminders out of the inherited branch, then re-chain the
	// surviving entries. getBranch walks parentId links, so dropping an entry
	// without re-linking leaves the next entry pointing at a missing id and
	// silently truncates the fork's inherited context at that point.
	const rawBranch = parentManager.getBranch(leafId);
	const branch: SessionEntry[] = [];
	let prevId: string | null = null;

	for (const entry of rawBranch) {
		if ("customType" in entry && entry.customType === "subagent_roster") continue;
		branch.push({ ...entry, parentId: prevId });
		prevId = entry.id;
	}

	return branch.length > 0 ? branch : undefined;
}

function seedForkSubagentSessionFile(
	parentSessionFile: string,
	childSessionFile: string,
	cwd: string,
	seedOptions?: {
		sessionName?: string;
		activeLeafId?: string | null;
	},
): void {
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
): void {
	mkdirSync(dirname(childSessionFile), { recursive: true });

	// Write a session header for lineage-only so the session file exists before
	// the background child starts. This prevents a race where the parent's
	// writeSubagentLaunchMetadataEntryWhenReady fallback writes a header that
	// the child then duplicates when Pi starts.
	if (mode === "lineage-only") {
		writeHeaderOnlySubagentSessionFile(childSessionFile, cwd, parentSessionFile, seedOptions?.sessionName);

		return;
	}

	seedForkSubagentSessionFile(parentSessionFile, childSessionFile, cwd, seedOptions);
}

/** The id of the last non-`session` record line, or undefined when the line is not a usable record. */
function readScannedEntryId(entry: JsonValue): string | undefined {
	if (!isJsonObject(entry) || entry.type === "session") return undefined;

	return readJsonString(entry.id);
}

function getLastSessionEntryId(sessionFile: string): string | null {
	if (!existsSync(sessionFile)) return null;

	const lines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const id = readScannedEntryId(parseJson(lines[i]));

			if (id !== undefined) return id;
		} catch {
			// Ignore malformed historical lines here; session loading will report them later.
		}
	}

	return null;
}

export function writeChildContextBoundaryEntry(
	childSessionFile: string,
	options: ChildContextBoundaryEntryOptions,
	content: string,
): void {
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

export function writeSubagentExtensionEntry(path: string, extensions: string[] | undefined): void {
	if (extensions === undefined) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.ext`, `${JSON.stringify({ extensions, timestamp: new Date().toISOString() })}\n`);
}

export function writeSubagentModelStateEntries(
	path: string,
	metadata: Pick<PersistedSubagentLaunchMetadata, "model" | "thinking">,
): void {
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

export function writeSubagentLaunchMetadataEntry(path: string, metadata: StoredSubagentLaunchMetadata): void {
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

async function waitForSessionFile(path: string, timeoutMs = 5000, startedAt = Date.now()): Promise<boolean> {
	if (existsSync(path)) return true;

	if (Date.now() - startedAt >= timeoutMs) return false;
	await new Promise<void>((resolve) => setTimeout(resolve, 100));

	return waitForSessionFile(path, timeoutMs, startedAt);
}

export async function writeSubagentLaunchMetadataEntryWhenReady(
	path: string,
	metadata: PersistedSubagentLaunchMetadata,
	timeoutMs = 5000,
): Promise<void> {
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

/**
 * Index of the first entry that belongs to this subagent's own activity.
 *
 * Forked child sessions are seeded with the parent transcript before the
 * `pi-subagents_launch_metadata` marker. Counting stats or usage from index 0
 * would include inherited parent history. Return the index just after the
 * marker, or 0 for standalone/lineage sessions that have no marker.
 */
export function getSubagentActivityStartIndex(entries: ReadonlyArray<JsonValue | SessionEntryLike>): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];

		if (
			Value.Check(ENTRY_MARKER_SCHEMA, entry) &&
			entry.type === "custom" &&
			entry.customType === SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE
		) {
			return i + 1;
		}
	}

	return 0;
}

/**
 * Reads the extension list written by writeSubagentExtensionEntry from the
 * companion file. Returns the extension array or undefined if no file exists.
 */
export function readSubagentExtensionEntry(path: string): string[] | undefined {
	try {
		const extPath = `${path}.ext`;

		if (!existsSync(extPath)) return undefined;
		const content = readFileSync(extPath, "utf8");
		const entry = JSON.parse(content.trim());

		if (Array.isArray(entry?.extensions)) return entry.extensions;
	} catch {
		// best-effort; fall back to --no-extensions
	}

	return undefined;
}

export function resolveEffectiveSessionMode(
	_params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
): SubagentSessionMode {
	if (agentDefs?.sessionMode) return agentDefs.sessionMode;

	return "lineage-only";
}

export type ResolveSubagentNoSession = (agentDefs: AgentDefaults | null) => boolean;

export function resolveTaskSessionMode(
	agentDefs: AgentDefaults | null,
	resolveSubagentNoSession: ResolveSubagentNoSession,
	getNoSessionSeedMode: (sessionMode: SubagentSessionMode) => Exclude<SubagentSessionMode, "standalone"> | null,
): SubagentSessionMode {
	const sessionMode = resolveEffectiveSessionMode({}, agentDefs);

	if (!resolveSubagentNoSession(agentDefs)) return sessionMode;

	return getNoSessionSeedMode(sessionMode) ?? sessionMode;
}

export function buildPiPromptArgs(skills: string[], taskArg: string, directTask: boolean): string[] {
	const skillPrompts = skills.map((skill) => `/skill:${skill}`);
	const isArtifactTask = taskArg.startsWith("@");
	const needsSeparator = isArtifactTask && (skillPrompts.length > 0 || directTask);

	return [...(needsSeparator ? [""] : []), ...skillPrompts, taskArg];
}

export function buildIdentityBlock(agentDefs: AgentDefaults | null, systemPrompt?: string): string {
	return [agentDefs?.body, systemPrompt]
		.filter((value): value is string => value !== undefined && value.trim() !== "")
		.join("\n\n");
}
