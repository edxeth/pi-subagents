import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { sessionSidecarPath } from "../../session/session-sidecars.ts";

export interface WorktreeSidecar {
	lastCaptureCommit: string | null;
	handoffWithChangesDelivered: boolean;
}

const SIDECAR_SCHEMA = Type.Object({
	lastCaptureCommit: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
	handoffWithChangesDelivered: Type.Boolean(),
});

export function getWorktreeSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "worktree");
}

export function readWorktreeSidecar(sessionFile: string) {
	const path = getWorktreeSidecarPath(sessionFile);

	if (!existsSync(path)) return null;

	let parsed: unknown;

	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`the worktree sidecar ${path} cannot be read: ${String(error)}`, { cause: error });
	}

	if (!Value.Check(SIDECAR_SCHEMA, parsed)) {
		throw new Error(`the worktree sidecar ${path} is malformed: ${JSON.stringify(parsed)}`);
	}

	return {
		lastCaptureCommit: parsed.lastCaptureCommit,
		handoffWithChangesDelivered: parsed.handoffWithChangesDelivered,
	} satisfies WorktreeSidecar | null;
}

export function writeWorktreeSidecar(sessionFile: string, value: WorktreeSidecar) {
	if (!Value.Check(SIDECAR_SCHEMA, value)) {
		throw new Error(`refusing to write an invalid worktree sidecar for ${sessionFile}: ${JSON.stringify(value)}`);
	}

	const path = getWorktreeSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, "utf8");
	renameSync(temporary, path);
}
