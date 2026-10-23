import { existsSync } from "node:fs";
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

type ResumeModeSource = "explicit" | "metadata" | "fallback";

export interface ResumeLaunchMetadata {
	mode: ResumeMode;
	modeSource: ResumeModeSource;
	agent?: string;
	name?: string;
	autoExit?: boolean;
	parentClosePolicy?: ParentClosePolicy;
	blocking?: boolean;
	async?: boolean;
}

function normalizeSessionFilePath(file: string): string {
	try {
		return resolve(file);
	} catch {
		return file;
	}
}

function sameSessionFile(left: JsonValue | undefined, right: string): boolean {
	const leftFile = readJsonString(left);

	return leftFile !== undefined && normalizeSessionFilePath(leftFile) === normalizeSessionFilePath(right);
}

/**
 * The process and session-header cwd of a resumed or restarted child: the
 * source cwd, or for a worktree child `<worktree>/<relative cwd>` (plan
 * decision 10). Definitions still resolve from the source cwd.
 */
export function getResumeCwd(metadata: StoredSubagentLaunchMetadata | undefined): string | undefined {
	const worktree = metadata?.worktree;

	if (worktree) return join(worktree.worktreePath, worktree.relativeCwd);

	return metadata?.cwd || undefined;
}

export function buildShellChangeDirectoryPrefix(cwd: string | undefined): string {
	return cwd ? `cd ${shellEscape(cwd)} && ` : "";
}

const PARENT_CLOSE_POLICY_SCHEMA = Type.Union([Type.Literal("terminate"), Type.Literal("continue")]);

/** The launch record a resume can act on: this session file plus a valid resume mode. */
function readResumeMetadataRecord(
	current: JsonValue,
	sessionFile: string,
): Omit<ResumeLaunchMetadata, "modeSource"> | null {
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
		blocking: readJsonBoolean(current.blocking),
		async: readJsonBoolean(current.async),
	};
}

/** Queue nested objects and arrays for the stack; children are visited last-first. */
function pushNestedContainers(stack: JsonValue[], current: JsonObject | JsonValue[]): void {
	for (const child of Object.values(current)) {
		if (child !== undefined && (Array.isArray(child) || isJsonObject(child))) stack.push(child);
	}
}

/**
 * Find a record that names this session file and a resume mode anywhere inside
 * a JSON value, nested objects and arrays included. Historical sessions kept
 * launch details inside tool results and custom messages, not only in the
 * launch metadata entry. Children are visited last-first.
 */
function findLaunchMetadataInValue(
	value: JsonValue,
	sessionFile: string,
): Omit<ResumeLaunchMetadata, "modeSource"> | null {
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

function getParentSessionFileFromChildSession(sessionFile: string): string | null {
	try {
		for (const entry of getEntries(sessionFile)) {
			const parentSession = isJsonObject(entry) ? readJsonString(entry.parentSession) : undefined;

			if (parentSession) return parentSession;
		}
	} catch {}

	return null;
}

export function resolveResumeLaunchMetadata(sessionFile: string, explicitMode?: ResumeMode): ResumeLaunchMetadata {
	const launchMetadata = readSubagentLaunchMetadata(sessionFile);

	if (launchMetadata) {
		return {
			mode: launchMetadata.mode,
			modeSource: "metadata",
			agent: launchMetadata.agent,
			name: launchMetadata.name,
			autoExit: launchMetadata.autoExit,
			parentClosePolicy: launchMetadata.parentClosePolicy,
			blocking: launchMetadata.blocking,
			async: launchMetadata.async,
		};
	}

	try {
		for (const entry of getEntries(sessionFile)) {
			const direct = findLaunchMetadataInValue(entry, sessionFile);

			if (direct) return { ...direct, modeSource: "metadata" };
		}
	} catch {}

	const parentSession = getParentSessionFileFromChildSession(sessionFile);

	if (parentSession && existsSync(parentSession)) {
		try {
			for (const entry of getEntries(parentSession)) {
				const parentMetadata = findLaunchMetadataInValue(entry, sessionFile);

				if (parentMetadata) return { ...parentMetadata, modeSource: "metadata" };
			}
		} catch {}
	}

	// Persisted launch metadata is authoritative. The explicit mode argument is
	// only a fallback when no metadata can be inferred, matching the
	// subagent_resume tool description.
	if (explicitMode) return { mode: explicitMode, modeSource: "explicit" };

	return { mode: "interactive", modeSource: "fallback" };
}

export function buildResumePiArgs(sessionFile: string, mode: ResumeMode = "background"): string[] {
	return mode === "background" ? ["-p", "--session", sessionFile] : ["--session", sessionFile];
}
