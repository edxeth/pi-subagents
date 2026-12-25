import { join, resolve } from "node:path";
import { shellEscape } from "../mux.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getEntries } from "../session/session.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonBoolean,
	readJsonString,
} from "../session/session-json.ts";
import { readSubagentLaunchMetadata } from "../session/launch-metadata-reader.ts";
import { isResumeMode, type StoredSubagentLaunchMetadata, type ResumeMode } from "../session/session-files.ts";
import type { ParentClosePolicy } from "../types.ts";

export interface ResumeLaunchMetadata {
	mode: ResumeMode;
	agent?: string;
	name?: string;
	autoExit?: boolean;
	parentClosePolicy?: ParentClosePolicy;
	async?: boolean;
}

function sameSessionFile(left: JsonValue | undefined, right: string) {
	const leftFile = readJsonString(left);

	return leftFile !== undefined && resolve(leftFile) === resolve(right);
}

export function getResumeCwd(metadata: StoredSubagentLaunchMetadata | undefined) {
	const worktree = metadata?.worktree;

	if (worktree) return join(worktree.worktreePath, worktree.relativeCwd);

	return metadata?.cwd || undefined;
}

export function buildShellChangeDirectoryPrefix(cwd: string | undefined) {
	return cwd ? `cd ${shellEscape(cwd)} && ` : "";
}

const PARENT_CLOSE_POLICY_SCHEMA = Type.Union([Type.Literal("terminate"), Type.Literal("continue")]);

function readResumeMetadataRecord(current: JsonValue, sessionFile: string) {
	if (!isJsonObject(current) || !sameSessionFile(current.sessionFile, sessionFile) || !isResumeMode(current.mode)) {
		return null;
	}

	return {
		mode: current.mode,
		agent: readJsonString(current.agent),
		name: readJsonString(current.name),
		autoExit: readJsonBoolean(current.autoExit),
		parentClosePolicy: Value.Check(PARENT_CLOSE_POLICY_SCHEMA, current.parentClosePolicy)
			? current.parentClosePolicy
			: undefined,
		async: readJsonBoolean(current.async),
	} satisfies ResumeLaunchMetadata;
}

function pushNestedContainers(stack: JsonValue[], current: JsonObject | JsonValue[]) {
	for (const child of Object.values(current)) {
		if (child !== undefined && (Array.isArray(child) || isJsonObject(child))) stack.push(child);
	}
}

function findLaunchMetadataInValue(value: JsonValue, sessionFile: string) {
	const stack: JsonValue[] = [value];
	const seen = new Set<JsonObject | JsonValue[]>();

	while (stack.length > 0) {
		const current = stack.pop();

		if (current === undefined || !(Array.isArray(current) || isJsonObject(current))) continue;

		if (seen.has(current)) continue;
		seen.add(current);

		const metadata = readResumeMetadataRecord(current, sessionFile);

		if (metadata) return metadata;

		pushNestedContainers(stack, current);
	}

	return null;
}

function findLaunchMetadataInEntries(entries: JsonValue[], sessionFile: string) {
	for (const entry of entries) {
		const metadata = findLaunchMetadataInValue(entry, sessionFile);

		if (metadata) return metadata;
	}

	return null;
}

function entriesOrNone(sessionFile: string) {
	try {
		return getEntries(sessionFile);
	} catch {
		return [] satisfies JsonValue[];
	}
}

function recordedParentSession(entries: JsonValue[]) {
	for (const entry of entries) {
		const parentSession = isJsonObject(entry) ? readJsonString(entry.parentSession) : undefined;

		if (parentSession) return parentSession;
	}

	return undefined;
}

function findLaunchResultMetadata(sessionFile: string) {
	const entries = entriesOrNone(sessionFile);
	const own = findLaunchMetadataInEntries(entries, sessionFile);

	if (own) return own;
	const parentSession = recordedParentSession(entries);

	return parentSession ? findLaunchMetadataInEntries(entriesOrNone(parentSession), sessionFile) : null;
}

export function resolveResumeLaunchMetadata(sessionFile: string, explicitMode?: ResumeMode) {
	const launchMetadata = readSubagentLaunchMetadata(sessionFile);

	if (launchMetadata) {
		return {
			mode: launchMetadata.mode,
			agent: launchMetadata.agent,
			name: launchMetadata.name,
			autoExit: launchMetadata.autoExit,
			parentClosePolicy: launchMetadata.parentClosePolicy,
			async: launchMetadata.async,
		} satisfies ResumeLaunchMetadata;
	}

	const unrecorded: ResumeLaunchMetadata = { mode: explicitMode ?? "interactive" };

	return findLaunchResultMetadata(sessionFile) ?? unrecorded;
}

export function buildResumePiArgs(sessionFile: string, mode: ResumeMode) {
	return mode === "background" ? ["-p", "--session", sessionFile] : ["--session", sessionFile];
}
