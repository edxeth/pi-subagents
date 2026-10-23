import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	getWorktreeSidecarPath,
	readWorktreeSidecar,
	writeWorktreeSidecar,
} from "../../src/session/worktree-sidecar.ts";
import { assert, createTestDir, join } from "../support/index.ts";

/**
 * The worktree sidecar (plan decision 6): next to the child's session file,
 * written by the owning session after each capture, read by resume. It holds
 * the last capture commit on the child branch and whether a handoff with
 * changes was ever delivered, and it outlives the records folder.
 */

const COMMIT = "c".repeat(40);

function sessionFile(): string {
	return join(createTestDir(), "child.jsonl");
}

void describe("the worktree sidecar", () => {
	void it("reads null before the first capture", () => {
		assert.equal(readWorktreeSidecar(sessionFile()), null);
	});

	void it("round-trips both fields next to the session file", () => {
		const file = sessionFile();

		writeWorktreeSidecar(file, { lastCaptureCommit: COMMIT, handoffWithChangesDelivered: true });

		assert.equal(getWorktreeSidecarPath(file), `${file}.worktree`);
		assert.deepEqual(readWorktreeSidecar(file), { lastCaptureCommit: COMMIT, handoffWithChangesDelivered: true });
		assert.deepEqual(JSON.parse(readFileSync(`${file}.worktree`, "utf8")), {
			lastCaptureCommit: COMMIT,
			handoffWithChangesDelivered: true,
		});
	});

	void it("keeps a null capture commit and replaces an earlier value", () => {
		const file = sessionFile();

		writeWorktreeSidecar(file, { lastCaptureCommit: COMMIT, handoffWithChangesDelivered: true });
		writeWorktreeSidecar(file, { lastCaptureCommit: null, handoffWithChangesDelivered: false });

		assert.deepEqual(readWorktreeSidecar(file), { lastCaptureCommit: null, handoffWithChangesDelivered: false });
	});

	for (const [label, text] of [
		["not JSON", "{"],
		["a missing field", JSON.stringify({ lastCaptureCommit: null })],
		["a wrong type", JSON.stringify({ lastCaptureCommit: 3, handoffWithChangesDelivered: false })],
		["an empty commit", JSON.stringify({ lastCaptureCommit: "", handoffWithChangesDelivered: false })],
	] as const) {
		void it(`fails closed, naming the file, on ${label}`, () => {
			const file = sessionFile();

			writeFileSync(`${file}.worktree`, text);

			assert.throws(
				() => readWorktreeSidecar(file),
				(error: Error) => error.message.includes(`${file}.worktree`),
			);
		});
	}

	void it("refuses to write an invalid value", () => {
		assert.throws(
			() => writeWorktreeSidecar(sessionFile(), { lastCaptureCommit: "", handoffWithChangesDelivered: false }),
			/invalid worktree sidecar/,
		);
	});
});
