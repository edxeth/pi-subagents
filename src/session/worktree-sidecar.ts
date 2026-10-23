import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";

/**
 * The worktree sidecar of a worktree child (plan decision 6). The owning
 * session writes it next to the child's session file after each capture;
 * resume reads it. It outlives the records folder, which the sweep deletes
 * once the worktree and the child branch are gone, so resume can still tell
 * a child that never handed back changes (it gets a new launch snapshot) from
 * a child whose changed branch the integrator deleted (an error).
 */
export interface WorktreeSidecar {
	/** The last capture commit on the child branch; null when no capture reached it. */
	lastCaptureCommit: string | null;
	/** Whether a handoff with changes was ever delivered for this child. */
	handoffWithChangesDelivered: boolean;
}

const SIDECAR_SCHEMA = Type.Object({
	lastCaptureCommit: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
	handoffWithChangesDelivered: Type.Boolean(),
});

export function getWorktreeSidecarPath(sessionFile: string): string {
	return `${sessionFile}.worktree`;
}

/** The sidecar, or null before the first capture. A sidecar that cannot be used fails closed, naming its file. */
export function readWorktreeSidecar(sessionFile: string): WorktreeSidecar | null {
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
	};
}

/** Replace the sidecar through a temporary file, so a reader sees the old or the new content, never a part. */
export function writeWorktreeSidecar(sessionFile: string, value: WorktreeSidecar): void {
	if (!Value.Check(SIDECAR_SCHEMA, value)) {
		throw new Error(`refusing to write an invalid worktree sidecar for ${sessionFile}: ${JSON.stringify(value)}`);
	}

	const path = getWorktreeSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, "utf8");
	renameSync(temporary, path);
}
