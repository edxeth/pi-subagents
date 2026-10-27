import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseMessageRule } from "../agents/message-rule-syntax.ts";
import type { HerdrPlacementPolicy } from "../mux/herdr-surfaces.ts";
import type { ZellijPlacementPolicy } from "../mux/zellij-placement.ts";
import { getEntries } from "./session.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
	readJsonStringArray,
} from "./session-json.ts";
import {
	isResumeMode,
	type StoredPolicyField,
	type StoredSubagentLaunchMetadata,
	SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE,
} from "./session-files.ts";

/**
 * Descriptive fields: labels, bookkeeping and display data. A malformed one is
 * dropped; resume behaves the same without it.
 */
const DESCRIPTIVE_STRING_FIELDS = [
	"timestamp",
	"name",
	"title",
	"sessionTitle",
	"requestedModelOverride",
	"requestedThinkingOverride",
	"ignoredModelOverride",
	"ignoredThinkingOverride",
	"injectSkills",
	"zellijPlacementGroupKey",
] as const;

const DESCRIPTIVE_BOOLEAN_FIELDS = [
	"autoExit",
	"blocking",
	"async",
	"inheritAppendSystem",
	"noSession",
	"trustProject",
	"reportContextUsage",
] as const;

/**
 * Execution-policy fields: resume turns each into launch arguments, env,
 * budgets or model/agent selection. When one is present but malformed, its
 * default would widen capabilities or discard a constraint, so the record is
 * marked in `invalidPolicyFields` and resume refuses. An absent field is a
 * legacy record and keeps its default.
 */
const POLICY_STRING_FIELDS = [
	"agent",
	"model",
	"thinking",
	"modelRef",
	"definitionModel",
	"definitionThinking",
	"allowedModels",
	"tools",
	"skills",
	"agentConfigDir",
	"cwd",
	"systemPrompt",
	"timeoutWarnThreshold",
	"contextWarnThreshold",
	"contextWarnStep",
	"flags",
	"env",
	"denyEnv",
] as const satisfies readonly StoredPolicyField[];

const POLICY_BOOLEAN_FIELDS = [
	"allowModelOverride",
	"noContextFiles",
	"boundarySystemPrompt",
] as const satisfies readonly StoredPolicyField[];

const POLICY_NUMBER_FIELDS = [
	"timeout",
	"idleTimeout",
	"replyDeadline",
] as const satisfies readonly StoredPolicyField[];

const POLICY_STRING_LIST_FIELDS = ["denyTools", "extensions"] as const satisfies readonly StoredPolicyField[];

const POLICY_MESSAGE_RULE_FIELDS = ["messageTo", "messageFrom"] as const satisfies readonly StoredPolicyField[];

const SESSION_MODE_SCHEMA = Type.Union([
	Type.Literal("standalone"),
	Type.Literal("lineage-only"),
	Type.Literal("fork"),
]);

const PARENT_CLOSE_POLICY_SCHEMA = Type.Union([Type.Literal("terminate"), Type.Literal("continue")]);

const MODEL_SOURCE_SCHEMA = Type.Union([
	Type.Literal("parent"),
	Type.Literal("agent"),
	Type.Literal("launch-override"),
	Type.Literal("resume-override"),
]);

const SYSTEM_PROMPT_MODE_SCHEMA = Type.Union([Type.Literal("append"), Type.Literal("replace")]);

const TASK_EXPANSION_SCHEMA = Type.Literal("shell");

const ON_TIMEOUT_SCHEMA = Type.Union([Type.Literal("report"), Type.Literal("block-resume")]);

const HERDR_PLACEMENT_SCHEMA = Type.Union([
	Type.Literal("auto"),
	Type.Literal("right-stack"),
	Type.Literal("down-stack"),
	Type.Literal("right"),
	Type.Literal("down"),
	Type.Literal("tab"),
]);

const ZELLIJ_PLACEMENT_SCHEMA = Type.Union([
	Type.Literal("auto"),
	Type.Literal("right-stack"),
	Type.Literal("down-stack"),
	Type.Literal("floating"),
	Type.Literal("tab-stack"),
]);

const STRING_LIST_SCHEMA = Type.Array(Type.String());

const SPAWN_BUDGET_SCHEMA = Type.Union([Type.Number(), Type.Null()]);

const WORKTREE_PATH = Type.String({ minLength: 1 });

/** Every field is required: resume rebuilds the child's cwd, guard, and handoff from it, so a partial record fails closed. */
const WORKTREE_SCHEMA = Type.Object({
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

/** Both fields are required: the refusal names the run and the attempt. */
const VERIFIER_RUN_SCHEMA = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

/** Narrow a raw JSON value to a non-empty decoded string. */
const isPresentString = (value: JsonValue | undefined): value is string => readJsonString(value) !== undefined;

/** Narrow a raw JSON value to a decoded boolean. */
const isPresentBoolean = (value: JsonValue | undefined): value is boolean => readJsonBoolean(value) !== undefined;

/** Narrow a raw JSON value to a decoded number. */
const isPresentNumber = (value: JsonValue | undefined): value is number => readJsonNumber(value) !== undefined;

/** A list is trusted only whole: a name that is not a string could have been a tool or extension. */
const isStringList = (value: JsonValue | undefined): value is string[] => Value.Check(STRING_LIST_SCHEMA, value);

const acceptsSessionMode = (value: JsonValue | undefined): value is "standalone" | "lineage-only" | "fork" =>
	Value.Check(SESSION_MODE_SCHEMA, value);

const acceptsParentClosePolicy = (value: JsonValue | undefined): value is "terminate" | "continue" =>
	Value.Check(PARENT_CLOSE_POLICY_SCHEMA, value);

const acceptsModelSource = (
	value: JsonValue | undefined,
): value is "parent" | "agent" | "launch-override" | "resume-override" => Value.Check(MODEL_SOURCE_SCHEMA, value);

const acceptsSystemPromptMode = (value: JsonValue | undefined): value is "append" | "replace" =>
	Value.Check(SYSTEM_PROMPT_MODE_SCHEMA, value);

const acceptsTaskExpansion = (value: JsonValue | undefined): value is "shell" =>
	Value.Check(TASK_EXPANSION_SCHEMA, value);

const acceptsOnTimeout = (value: JsonValue | undefined): value is "report" | "block-resume" =>
	Value.Check(ON_TIMEOUT_SCHEMA, value);

/** A message rule must parse whole: a rule the child could not read would leave its reach unknown. */
const acceptsMessageRule = (value: JsonValue | undefined): value is string => {
	if (!isPresentString(value)) return false;

	try {
		parseMessageRule(value);

		return true;
	} catch {
		return false;
	}
};

const acceptsHerdrPlacement = (value: JsonValue | undefined): value is HerdrPlacementPolicy =>
	Value.Check(HERDR_PLACEMENT_SCHEMA, value);

const acceptsZellijPlacement = (value: JsonValue | undefined): value is ZellijPlacementPolicy =>
	Value.Check(ZELLIJ_PLACEMENT_SCHEMA, value);

/**
 * Decode each listed field with one `accepts` narrowing check.
 *
 * A decoded value is stored; a present value the check rejects is reported to
 * `onInvalid` when the caller tracks policy fields, so resume can refuse a
 * launch instead of silently keeping a widening default. An absent field is a
 * legacy record and stays at its default.
 */
function decodeFields<K extends keyof StoredSubagentLaunchMetadata>(
	fields: readonly K[],
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	accepts: (value: JsonValue | undefined) => value is StoredSubagentLaunchMetadata[K],
	onInvalid: ((field: K) => void) | undefined,
): void {
	for (const field of fields) {
		const value: JsonValue | undefined = data[field];

		if (accepts(value)) {
			metadata[field] = value;
			continue;
		}

		if (value !== undefined && onInvalid) onInvalid(field);
	}
}

function decodeScalarFields(
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	invalid: StoredPolicyField[],
): void {
	decodeFields(DESCRIPTIVE_STRING_FIELDS, data, metadata, isPresentString, undefined);
	decodeFields(DESCRIPTIVE_BOOLEAN_FIELDS, data, metadata, isPresentBoolean, undefined);
	decodeFields(POLICY_STRING_FIELDS, data, metadata, isPresentString, invalid.push.bind(invalid));
	decodeFields(POLICY_BOOLEAN_FIELDS, data, metadata, isPresentBoolean, invalid.push.bind(invalid));
	decodeFields(POLICY_NUMBER_FIELDS, data, metadata, isPresentNumber, invalid.push.bind(invalid));
	// A list is trusted only whole: a name that is not a string could have been a tool or extension.
	decodeFields(POLICY_STRING_LIST_FIELDS, data, metadata, isStringList, invalid.push.bind(invalid));
	decodeFields(POLICY_MESSAGE_RULE_FIELDS, data, metadata, acceptsMessageRule, invalid.push.bind(invalid));
}

/** Decode one enum-shaped field. */
function decodeEnumField<K extends keyof StoredSubagentLaunchMetadata>(
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	field: K,
	accepts: (value: JsonValue | undefined) => value is StoredSubagentLaunchMetadata[K],
	onInvalid: ((field: K) => void) | undefined,
): void {
	decodeFields([field], data, metadata, accepts, onInvalid);
}

function decodeEnumFields(
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	invalid: StoredPolicyField[],
): void {
	// Bookkeeping enums: a malformed value is dropped, not refused.
	decodeEnumField(data, metadata, "sessionMode", acceptsSessionMode, undefined);
	decodeEnumField(data, metadata, "parentClosePolicy", acceptsParentClosePolicy, undefined);
	decodeEnumField(data, metadata, "modelSource", acceptsModelSource, undefined);
	decodeEnumField(data, metadata, "taskExpansion", acceptsTaskExpansion, undefined);
	decodeEnumField(data, metadata, "herdrPlacementPolicy", acceptsHerdrPlacement, undefined);
	decodeEnumField(data, metadata, "zellijPlacementPolicy", acceptsZellijPlacement, undefined);

	// Policy enums: a present malformed value makes the launch policy unknown.
	decodeEnumField(data, metadata, "systemPromptMode", acceptsSystemPromptMode, invalid.push.bind(invalid));
	decodeEnumField(data, metadata, "onTimeout", acceptsOnTimeout, invalid.push.bind(invalid));
}

/**
 * Refuse to launch from a record whose execution policy could not be decoded.
 * Callers pass each record that shapes the launch (the first owns the grants,
 * the latest carries invocation changes).
 */
export function assertStoredPolicyValid(metadata: StoredSubagentLaunchMetadata | undefined): void {
	if (!metadata?.invalidPolicyFields) return;

	throw new Error(
		`Cannot resume: stored launch metadata has an invalid ${metadata.invalidPolicyFields.join(", ")} policy field, ` +
			"so the child's launch policy is unknown. Refusing to launch without it.",
	);
}

/**
 * Decode the spawn grant. An absent or malformed grant is left out, which every
 * consumer reads as the restrictive default; a spawnable list keeps only its
 * string names, which can only narrow it.
 */
function decodeSpawnGrant(data: JsonObject, metadata: StoredSubagentLaunchMetadata): void {
	if (Value.Check(SPAWN_BUDGET_SCHEMA, data.spawnBudget)) metadata.spawnBudget = data.spawnBudget;

	if (data.spawnableAgents === true) {
		metadata.spawnableAgents = true;
	} else {
		const names = readJsonStringArray(data.spawnableAgents);

		if (names !== undefined) metadata.spawnableAgents = names;
	}
}

/**
 * Decode the child worktree record. It is execution policy: resume runs the
 * child in it and guards it, so a present malformed record refuses the
 * resume instead of running the child in its source cwd. Only the known
 * fields are copied.
 */
function decodeWorktree(data: JsonObject, metadata: StoredSubagentLaunchMetadata, invalid: StoredPolicyField[]): void {
	const value = data.worktree;

	if (value === undefined) return;

	if (!Value.Check(WORKTREE_SCHEMA, value)) {
		invalid.push("worktree");

		return;
	}

	metadata.worktree = {
		childId: value.childId,
		recordsFolder: value.recordsFolder,
		worktreePath: value.worktreePath,
		branch: value.branch,
		snapshotCommit: value.snapshotCommit,
		parentRoot: value.parentRoot,
		relativeCwd: value.relativeCwd,
		commonDir: value.commonDir,
		root: value.root,
		repositoryRoot: value.repositoryRoot,
	};
}

/**
 * Decode the verifier attempt marker. It refuses the resume, so a present
 * malformed marker refuses it too instead of reading as an ordinary child.
 */
function decodeVerifierRun(
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	invalid: StoredPolicyField[],
): void {
	const value = data.verifierRun;

	if (value === undefined) return;

	if (!Value.Check(VERIFIER_RUN_SCHEMA, value)) {
		invalid.push("verifierRun");

		return;
	}

	metadata.verifierRun = { runId: value.runId, index: value.index };
}

function decodeLaunchMetadata(data: JsonValue | undefined): StoredSubagentLaunchMetadata | undefined {
	if (!isJsonObject(data) || data.version !== 1 || !isResumeMode(data.mode)) return undefined;
	const metadata: StoredSubagentLaunchMetadata = { version: 1, mode: data.mode };
	const invalid: StoredPolicyField[] = [];
	decodeScalarFields(data, metadata, invalid);
	decodeEnumFields(data, metadata, invalid);
	decodeSpawnGrant(data, metadata);
	decodeWorktree(data, metadata, invalid);
	decodeVerifierRun(data, metadata, invalid);

	if (invalid.length > 0) metadata.invalidPolicyFields = invalid;

	return metadata;
}

/**
 * Every launch metadata record in the session file, in file order.
 *
 * A record is selected by `customType`, `version === 1` and a valid `mode`
 * alone. Selection never inspects any other field, so a malformed optional
 * field cannot reorder records or promote a later one.
 */
export function readSubagentLaunchMetadataEntries(path: string): StoredSubagentLaunchMetadata[] {
	const metadata: StoredSubagentLaunchMetadata[] = [];

	try {
		for (const entry of getEntries(path)) {
			if (
				!isJsonObject(entry) ||
				entry.type !== "custom" ||
				entry.customType !== SUBAGENT_LAUNCH_METADATA_CUSTOM_TYPE
			) {
				continue;
			}

			const decoded = decodeLaunchMetadata(entry.data);

			if (decoded) metadata.push(decoded);
		}
	} catch {
		return [];
	}

	return metadata;
}

/**
 * Returns the first valid launch metadata entry, which the parent writes at
 * launch. Later entries can be appended by the child session, so they never
 * override the launch grants recorded here.
 *
 * This is an ordering guard, not a trust boundary. The child session runs as
 * the same OS user as the parent, so a child that can write files can rewrite
 * this entry in place — and can equally edit its own agent definition. Nothing
 * read here is trustworthy against a hostile child; it only stops later
 * appends from widening an earlier grant.
 */
export function readSubagentLaunchMetadata(path: string): StoredSubagentLaunchMetadata | undefined {
	return readSubagentLaunchMetadataEntries(path)[0];
}
