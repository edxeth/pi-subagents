import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import type { Claimant, ClaimOwner, WorktreeRecord } from "../../src/worktree/record.ts";
import { createTestDir } from "./fixture-kit.ts";
import { assert } from "./node.ts";

/**
 * Fixtures for the worktree records-folder suites (`src/worktree/test/record.test.ts`
 * and `src/worktree/test/claim.test.ts`): a sample record, fresh records folders,
 * claim files written by hand, and outside sentinels that a planted symlink
 * points at.
 */

export const CHILD_ID = "0123456789ab";

export function sampleRecord(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
	return {
		childSessionId: "0123456789abcdef-session",
		childId: CHILD_ID,
		agent: "writer",
		branch: `pi-subagents/writer/${CHILD_ID}`,
		snapshotCommit: "a".repeat(40),
		lastCaptureCommit: null,
		parentRoot: "/work/repo",
		relativeCwd: "src",
		worktreePath: `/agent/worktrees/repo-0123/${CHILD_ID}`,
		owner: { kind: "session", sessionFile: "/sessions/parent.jsonl" },
		state: "launching",
		...overrides,
	};
}

export function freshFolder(): string {
	return join(createTestDir(), "common", "pi-subagents", CHILD_ID);
}

export function assertChildWorktreeError(error: Error, code: string, namedPath: string): true {
	assert.ok(
		error instanceof ChildWorktreeError,
		`expected ChildWorktreeError, got ${error.constructor.name}: ${error.message}`,
	);
	assert.equal(error.code, code, error.message);
	assert.ok(error.message.includes(namedPath), `expected the message to name ${namedPath}: ${error.message}`);

	return true;
}

const OWNER_FILE_SCHEMA = Type.Object({
	pid: Type.Number(),
	pgid: Type.Number(),
	sessionId: Type.String(),
	nonce: Type.String(),
});

export function readOwnerFile(folder: string): ClaimOwner {
	const parsed: unknown = JSON.parse(readFileSync(join(folder, "claim", "owner.json"), "utf8"));

	if (!Value.Check(OWNER_FILE_SCHEMA, parsed)) throw new Error(`claim/owner.json of ${folder} is not a claim owner`);

	return parsed;
}

/** Write a claim by hand, as a crashed or foreign writer could leave it. */
export function writeRawClaim(folder: string, ownerText: string | undefined): void {
	mkdirSync(join(folder, "claim"), { recursive: true });

	if (ownerText !== undefined) writeFileSync(join(folder, "claim", "owner.json"), ownerText);
}

/** Names in this module's own temporary format: `<name>.<32 hex>.tmp` and `<prefix>.<32 hex>`. */
export const HEX_A = "a".repeat(32);

export const HEX_B = "b".repeat(32);

const LIVE_CLAIMANT_SESSION = "live-session";

const SENTINEL_TEXT = '{"outside":"sentinel"}\n';

/** A folder next to the records folder holding an `owner.json` sentinel: what a planted symlink points at. */
export function outsideSentinelFolder(folder: string): string {
	const outside = join(dirname(folder), "outside");

	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "owner.json"), SENTINEL_TEXT);

	return outside;
}

export function assertSentinelIntact(outside: string, label: string): void {
	assert.equal(
		readFileSync(join(outside, "owner.json"), "utf8"),
		SENTINEL_TEXT,
		`${label}: the outside file must stay`,
	);
}

export function liveClaimant(sessionId: string = LIVE_CLAIMANT_SESSION): Claimant {
	return { pid: process.pid, pgid: process.pid, sessionId };
}
