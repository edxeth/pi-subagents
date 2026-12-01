import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseMessageRule } from "../agents/message-rule-syntax.ts";
import type { HerdrPlacementPolicy } from "../mux/herdr-placement-policy.ts";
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
	Type.Literal("tab"),
	Type.Literal("same-tab"),
	Type.Literal("grouped"),
]);

const STRING_LIST_SCHEMA = Type.Array(Type.String());

const SPAWN_BUDGET_SCHEMA = Type.Union([Type.Number(), Type.Null()]);

const WORKTREE_PATH = Type.String({ minLength: 1 });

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

const VERIFIER_RUN_SCHEMA = Type.Object({
	runId: Type.String({ minLength: 1 }),
	index: Type.Integer({ minimum: 1 }),
});

const isPresentString = (value: JsonValue | undefined): value is string => readJsonString(value) !== undefined;

const isPresentBoolean = (value: JsonValue | undefined): value is boolean => readJsonBoolean(value) !== undefined;

const isPresentNumber = (value: JsonValue | undefined): value is number => readJsonNumber(value) !== undefined;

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

function decodeFields<K extends keyof StoredSubagentLaunchMetadata>(
	fields: readonly K[],
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	accepts: (value: JsonValue | undefined) => value is StoredSubagentLaunchMetadata[K],
	onInvalid: ((field: K) => void) | undefined,
) {
	for (const field of fields) {
		const value: JsonValue | undefined = data[field];

		if (accepts(value)) {
			metadata[field] = value;
			continue;
		}

		if (value !== undefined && onInvalid) onInvalid(field);
	}
}

function decodeScalarFields(data: JsonObject, metadata: StoredSubagentLaunchMetadata, invalid: StoredPolicyField[]) {
	decodeFields(DESCRIPTIVE_STRING_FIELDS, data, metadata, isPresentString, undefined);
	decodeFields(DESCRIPTIVE_BOOLEAN_FIELDS, data, metadata, isPresentBoolean, undefined);
	decodeFields(POLICY_STRING_FIELDS, data, metadata, isPresentString, invalid.push.bind(invalid));
	decodeFields(POLICY_BOOLEAN_FIELDS, data, metadata, isPresentBoolean, invalid.push.bind(invalid));
	decodeFields(POLICY_NUMBER_FIELDS, data, metadata, isPresentNumber, invalid.push.bind(invalid));
	decodeFields(POLICY_STRING_LIST_FIELDS, data, metadata, isStringList, invalid.push.bind(invalid));
	decodeFields(POLICY_MESSAGE_RULE_FIELDS, data, metadata, acceptsMessageRule, invalid.push.bind(invalid));
}

function decodeEnumField<K extends keyof StoredSubagentLaunchMetadata>(
	data: JsonObject,
	metadata: StoredSubagentLaunchMetadata,
	field: K,
	accepts: (value: JsonValue | undefined) => value is StoredSubagentLaunchMetadata[K],
	onInvalid: ((field: K) => void) | undefined,
) {
	decodeFields([field], data, metadata, accepts, onInvalid);
}

function decodeEnumFields(data: JsonObject, metadata: StoredSubagentLaunchMetadata, invalid: StoredPolicyField[]) {
	decodeEnumField(data, metadata, "sessionMode", acceptsSessionMode, undefined);
	decodeEnumField(data, metadata, "parentClosePolicy", acceptsParentClosePolicy, undefined);
	decodeEnumField(data, metadata, "modelSource", acceptsModelSource, undefined);
	decodeEnumField(data, metadata, "taskExpansion", acceptsTaskExpansion, undefined);
	decodeEnumField(data, metadata, "herdrPlacementPolicy", acceptsHerdrPlacement, undefined);

	decodeEnumField(data, metadata, "systemPromptMode", acceptsSystemPromptMode, invalid.push.bind(invalid));
	decodeEnumField(data, metadata, "onTimeout", acceptsOnTimeout, invalid.push.bind(invalid));
}

export function assertStoredPolicyValid(metadata: StoredSubagentLaunchMetadata | undefined) {
	if (!metadata?.invalidPolicyFields) return;

	throw new Error(
		`Cannot resume: stored launch metadata has an invalid ${metadata.invalidPolicyFields.join(", ")} policy field, ` +
			"so the child's launch policy is unknown. Refusing to launch without it.",
	);
}

function decodeSpawnGrant(data: JsonObject, metadata: StoredSubagentLaunchMetadata) {
	if (Value.Check(SPAWN_BUDGET_SCHEMA, data.spawnBudget)) metadata.spawnBudget = data.spawnBudget;

	if (data.spawnableAgents === true) {
		metadata.spawnableAgents = true;
	} else {
		const names = readJsonStringArray(data.spawnableAgents);

		if (names !== undefined) metadata.spawnableAgents = names;
	}
}

// WARNING: idleAlert is a notification setting: a malformed value is dropped, never a reason to refuse a resume.
function decodeIdleAlert(data: JsonObject, metadata: StoredSubagentLaunchMetadata) {
	const seconds = readJsonNumber(data.idleAlert);

	if (seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0) metadata.idleAlert = seconds;
}

function decodeWorktree(data: JsonObject, metadata: StoredSubagentLaunchMetadata, invalid: StoredPolicyField[]) {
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

function decodeVerifierRun(data: JsonObject, metadata: StoredSubagentLaunchMetadata, invalid: StoredPolicyField[]) {
	const value = data.verifierRun;

	if (value === undefined) return;

	if (!Value.Check(VERIFIER_RUN_SCHEMA, value)) {
		invalid.push("verifierRun");

		return;
	}

	metadata.verifierRun = { runId: value.runId, index: value.index };
}

function decodeLaunchMetadata(data: JsonValue | undefined) {
	if (!isJsonObject(data) || data.version !== 1 || !isResumeMode(data.mode)) return undefined;
	const metadata: StoredSubagentLaunchMetadata = { version: 1, mode: data.mode };
	const invalid: StoredPolicyField[] = [];
	decodeScalarFields(data, metadata, invalid);
	decodeEnumFields(data, metadata, invalid);
	decodeSpawnGrant(data, metadata);
	decodeIdleAlert(data, metadata);
	decodeWorktree(data, metadata, invalid);
	decodeVerifierRun(data, metadata, invalid);

	if (invalid.length > 0) metadata.invalidPolicyFields = invalid;

	return metadata satisfies StoredSubagentLaunchMetadata | undefined;
}

export function readSubagentLaunchMetadataEntries(path: string) {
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
		return [] satisfies StoredSubagentLaunchMetadata[];
	}

	return metadata satisfies StoredSubagentLaunchMetadata[];
}

export function readSubagentLaunchMetadata(path: string) {
	return readSubagentLaunchMetadataEntries(path)[0] satisfies StoredSubagentLaunchMetadata | undefined;
}
