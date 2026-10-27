import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProcessAlive as isAlive } from "../../src/runtime/tree-members.ts";
import { claimRootOwnership, ownsRoot, releaseRootOwnership } from "../../src/session/root-owner.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

/**
 * The claim on a top-level session's messages (ticket 12, review round 2):
 * one file per generation in `<tree>/root-owner/`, the highest one owns,
 * liveness by pid, no heartbeat.
 */

/** The pid of a process that has exited. */
function deadPid(): number {
	return Number(
		spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout,
	);
}

function writeClaim(tree: string, generation: number, text: string): void {
	mkdirSync(join(tree, "root-owner"), { recursive: true });
	writeFileSync(join(tree, "root-owner", `${generation}.json`), text);
}

function claims(tree: string): string[] {
	return readdirSync(join(tree, "root-owner")).toSorted();
}

void describe("the claim on a top-level session's messages", () => {
	void it("is taken by the first process, and taken back by the same process", () => {
		const tree = createTestDir();

		assert.deepEqual(claimRootOwnership(tree, isAlive), { owned: true, generation: 1 });
		assert.deepEqual(claimRootOwnership(tree, isAlive), { owned: true, generation: 1 });
		assert.equal(ownsRoot(tree, 1), true);
	});

	void it("is refused while another live process owns it", () => {
		const tree = createTestDir();
		writeClaim(tree, 1, JSON.stringify({ pid: process.ppid }));

		assert.deepEqual(claimRootOwnership(tree, isAlive), { owned: false, pid: process.ppid });
		assert.deepEqual(claims(tree), ["1.json"]);
	});

	void it("takes over from a crashed owner, or an unreadable claim, with the next generation", () => {
		const tree = createTestDir();
		writeClaim(tree, 2, JSON.stringify({ pid: deadPid() }));
		writeClaim(tree, 3, JSON.stringify({ pid: deadPid() }));

		assert.deepEqual(claimRootOwnership(tree, isAlive), { owned: true, generation: 4 });
		assert.deepEqual(claims(tree), ["4.json"], "older claims are removed");

		const garbled = createTestDir();
		writeClaim(garbled, 1, "{not json");
		assert.deepEqual(claimRootOwnership(garbled, isAlive), { owned: true, generation: 2 });
	});

	void it("is released only by the generation that still owns it", () => {
		const tree = createTestDir();
		claimRootOwnership(tree, isAlive);
		releaseRootOwnership(tree, 1);
		assert.deepEqual(claims(tree), []);

		// Taken over after this process's claim: a later generation is not this process's to remove.
		const later = createTestDir();
		writeClaim(later, 2, JSON.stringify({ pid: process.ppid }));
		assert.equal(ownsRoot(later, 1), false);
		releaseRootOwnership(later, 1);
		assert.deepEqual(claims(later), ["2.json"]);
	});
});
