import { Type } from "typebox";
import { Value } from "typebox/value";
import { readSidecar, replaceSidecar, sessionSidecarPath } from "../../session/session-sidecars.ts";
import type { RunningSubagent } from "../../types.ts";
import type { WorktreeRecord } from "../record.ts";

export interface WorktreeSidecar {
	lastCaptureCommit: string | null;
	handoffWithChangesDelivered: boolean;
}

export interface ChangesDelivery {
	sessionFile: string;
	lastCaptureCommit: string | null;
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

	let parsed: unknown;

	try {
		const text = readSidecar(path);

		if (text === undefined) return null;

		parsed = JSON.parse(text);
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

	replaceSidecar(getWorktreeSidecarPath(sessionFile), `${JSON.stringify(value)}\n`);
}

type RunSession = Pick<RunningSubagent, "noSession" | "sessionFile">;

function resumableSessionFile(running: RunSession) {
	return running.noSession ? undefined : running.sessionFile;
}

export function readRunSidecar(running: RunSession) {
	const sessionFile = resumableSessionFile(running);

	return sessionFile === undefined ? null : readWorktreeSidecar(sessionFile);
}

export function recordCapture(running: RunSession, before: WorktreeSidecar | null, lastCaptureCommit: string | null) {
	const sessionFile = resumableSessionFile(running);

	if (sessionFile === undefined) return;

	writeWorktreeSidecar(sessionFile, {
		lastCaptureCommit,
		handoffWithChangesDelivered: before?.handoffWithChangesDelivered ?? false,
	});
}

export function pendingDelivery(running: RunSession, lastCaptureCommit: string | null) {
	const sessionFile = resumableSessionFile(running);

	return sessionFile === undefined ? undefined : ({ sessionFile, lastCaptureCommit } satisfies ChangesDelivery);
}

export function recordDelivery(delivery: ChangesDelivery) {
	const current = readWorktreeSidecar(delivery.sessionFile);

	if (current?.handoffWithChangesDelivered === true) return;

	writeWorktreeSidecar(delivery.sessionFile, {
		lastCaptureCommit: current === null ? delivery.lastCaptureCommit : current.lastCaptureCommit,
		handoffWithChangesDelivered: true,
	});
}

export function assertMayStartNewBranch(sessionFile: string, record: WorktreeRecord | null, branch: string) {
	const sidecar = readWorktreeSidecar(sessionFile);

	if (sidecar?.handoffWithChangesDelivered === true) {
		throw new Error(
			`the child branch ${branch} was deleted after this child handed back changes on it (an integrator deletes the branch to end the child); start a new launch for follow-up work`,
		);
	}

	if (sidecar === null && record?.lastCaptureCommit !== null) {
		throw new Error(
			`the child branch ${branch} was deleted, and neither a worktree sidecar nor a record without a capture shows that this child never handed back changes`,
		);
	}
}

export function resetSidecarForNewBranch(sessionFile: string) {
	writeWorktreeSidecar(sessionFile, { lastCaptureCommit: null, handoffWithChangesDelivered: false });
}
