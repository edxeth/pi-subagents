import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { isProcessAlive } from "../../src/runtime/tree-members.ts";
import {
	claimRootOwnership,
	holdsRootOwnership,
	releaseRootOwnership,
	type RootGrant,
	type RootOwnership,
} from "../../src/session/root-owner.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

/**
 * The claim on a top-level session's messages (ticket 12, review rounds 2
 * and 3): at most one live claimant holds it, a claim never rests on a
 * superseded look at the lock, and a dead owner is taken over by exactly one
 * claimant. Claimants other than this process use made-up pids, alive while
 * a test says so; the liveness callback is also where a test pauses a
 * claimant between its look at the lock and its next step.
 */

const REPOSITORY = join(import.meta.dirname, "..", "..");

const HERE = { pid: process.pid, alive: isProcessAlive };

/** Claimants racing in real processes. */
const RACERS = 4;

function grantOf(result: RootOwnership): RootGrant {
	assert.ok(result.owned, JSON.stringify(result));

	return result.grant;
}

/** A claimant with a made-up pid; a pid is alive while `running` has it. */
function claimant(pid: number, running: ReadonlySet<number>) {
	return { pid, alive: (other: number) => running.has(other) };
}

/** The pid of a process that has exited. */
function deadPid(): number {
	return Number(
		spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout,
	);
}

/**
 * Wait for the go file, claim, print the result, and stay alive until stdin
 * closes: a racer that exited early would be a dead owner the later racers
 * rightly take over.
 */
const RACER_SCRIPT = `
const [tree, go, repository] = process.argv.slice(1);
const { existsSync } = await import("node:fs");
const { claimRootOwnership } = await import(repository + "/src/session/root-owner.ts");
const { isProcessAlive } = await import(repository + "/src/runtime/tree-members.ts");
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(go)) Atomics.wait(wait, 0, 0, 1);
const result = claimRootOwnership(tree, { pid: process.pid, alive: isProcessAlive });
process.stdout.write(JSON.stringify({ owned: result.owned }));
process.stdin.resume();
`;

/** Rounds of the thread race; each starts all racers on a fresh tree with a dead owner. */
const THREAD_ROUNDS = 200;

/**
 * One racer of the thread race: per round, wait until every racer has
 * arrived, claim with a made-up pid (every racer counts as alive), and store
 * 1 when it owns. A racer that fails sets `failed`, so the others stop
 * waiting for it, and ends its thread with the error.
 */
const THREAD_SCRIPT = `
const { workerData } = require("node:worker_threads");
const { repository, trees, arrivals, owned, failed, index, racers, firstPid } = workerData;
const race = ({ claimRootOwnership }) => {
	const claimant = { pid: firstPid + index, alive: (pid) => pid >= firstPid && pid < firstPid + racers };
	for (const [round, tree] of trees.entries()) {
		Atomics.add(arrivals, round, 1);
		while (Atomics.load(arrivals, round) < racers) if (Atomics.load(failed, 0) === 1) return;
		const result = claimRootOwnership(tree, claimant);
		owned[round * racers + index] = result.owned ? 1 : 0;
	}
};
import(repository + "/src/session/root-owner.ts").then(race).catch((error) => {
	Atomics.store(failed, 0, 1);
	throw error;
});
`;

const DEAD = 9001;

const A = 9002;

const B = 9003;

const C = 9004;

void describe("the claim on a top-level session's messages", () => {
	void it("is taken by the first claimant, and taken back by the same process", () => {
		const tree = createTestDir();
		const grant = grantOf(claimRootOwnership(tree, HERE));

		// A reload claims again in the same process: the same grant, not a second one.
		assert.deepEqual(claimRootOwnership(tree, HERE), { owned: true, grant });
		assert.equal(holdsRootOwnership(tree, grant), true);
	});

	void it("is refused while another live process owns it", () => {
		const tree = createTestDir();
		const running = new Set([A, B]);
		grantOf(claimRootOwnership(tree, claimant(A, running)));

		assert.deepEqual(claimRootOwnership(tree, claimant(B, running)), { owned: false, pid: A });
	});

	void it("is taken over from a dead owner, whose grant then neither holds nor releases anything", () => {
		const tree = createTestDir();
		const dead = grantOf(claimRootOwnership(tree, claimant(DEAD, new Set())));
		const taken = grantOf(claimRootOwnership(tree, claimant(A, new Set([A]))));

		assert.equal(holdsRootOwnership(tree, dead), false);
		assert.equal(releaseRootOwnership(tree, dead), false, "a superseded owner's release reports it owned nothing");
		assert.equal(holdsRootOwnership(tree, taken), true);
	});

	void it("is taken over from a claim file it cannot read", () => {
		const tree = createTestDir();
		mkdirSync(join(tree, "root-owner.lock"));
		writeFileSync(join(tree, "root-owner.lock", "hand-made"), "not json");
		const taken = grantOf(claimRootOwnership(tree, claimant(A, new Set([A]))));

		assert.equal(holdsRootOwnership(tree, taken), true);
		assert.deepEqual(readdirSync(join(tree, "root-owner.lock")), [taken.token]);
	});

	void it("is released only by its holder, and a released claim is not taken back by its old grant", () => {
		const tree = createTestDir();
		const running = new Set([A, B]);
		const first = grantOf(claimRootOwnership(tree, claimant(A, running)));
		assert.equal(releaseRootOwnership(tree, first), true);
		assert.equal(releaseRootOwnership(tree, first), false, "released once");
		const second = grantOf(claimRootOwnership(tree, claimant(B, running)));

		assert.equal(holdsRootOwnership(tree, first), false);
		assert.equal(holdsRootOwnership(tree, second), true);
	});

	// Review round 3, R2-1: A looks at a dead owner and pauses; B takes over and releases; C claims and lives on.
	void it("never grants a claim from a superseded look at the lock", () => {
		const tree = createTestDir();
		const running = new Set([A, B, C]);
		grantOf(claimRootOwnership(tree, claimant(DEAD, new Set())));
		let c: RootGrant | undefined;
		let paused = false;

		const a = claimRootOwnership(tree, {
			pid: A,
			alive: (pid) => {
				if (pid === DEAD && !paused) {
					paused = true;
					releaseRootOwnership(tree, grantOf(claimRootOwnership(tree, claimant(B, running))));
					c = grantOf(claimRootOwnership(tree, claimant(C, running)));
				}

				return running.has(pid);
			},
		});

		assert.deepEqual(a, { owned: false, pid: C });
		assert.ok(c);
		assert.equal(holdsRootOwnership(tree, c), true);
	});

	void it("lets exactly one of two claimants take over a dead owner", () => {
		const tree = createTestDir();
		const running = new Set([A, B]);
		grantOf(claimRootOwnership(tree, claimant(DEAD, new Set())));
		let b: RootOwnership | undefined;

		// A pauses after seeing the dead owner; B takes it over in that pause.
		const a = claimRootOwnership(tree, {
			pid: A,
			alive: (pid) => {
				b ??= claimRootOwnership(tree, claimant(B, running));

				return running.has(pid);
			},
		});

		assert.equal(b?.owned, true);
		assert.deepEqual(a, { owned: false, pid: B });
	});

	void it("lets exactly one of several real processes take over a dead owner", async () => {
		const tree = createTestDir();
		const go = join(createTestDir(), "go");
		grantOf(claimRootOwnership(tree, { pid: deadPid(), alive: () => false }));

		const racers = Array.from({ length: RACERS }, () =>
			spawn(process.execPath, ["--input-type=module", "-e", RACER_SCRIPT, tree, go, REPOSITORY], {
				cwd: REPOSITORY,
				stdio: ["pipe", "pipe", "inherit"],
			}),
		);

		const exits = racers.map(async (racer) => once(racer, "exit"));

		const outputs = racers.map(async (racer, index) =>
			Promise.race([
				once(racer.stdout, "data").then(([chunk]: unknown[]) => String(chunk)),
				exits[index]?.then(() => "exited without a result"),
			]),
		);

		writeFileSync(go, "");
		const results = await Promise.all(outputs);

		for (const racer of racers) racer.stdin.end();
		await Promise.all(exits);

		assert.equal(results.filter((text) => text === '{"owned":true}').length, 1, results.join(" "));
		assert.equal(results.filter((text) => text === '{"owned":false}').length, RACERS - 1, results.join(" "));
	});

	// Threads start each round together, so a claimant often looks while another is between its takeover and its claim.
	void it("lets exactly one of several threads take over a dead owner, round after round", async () => {
		const trees = Array.from({ length: THREAD_ROUNDS }, () => {
			const tree = createTestDir();
			grantOf(claimRootOwnership(tree, claimant(DEAD, new Set())));

			return tree;
		});

		const arrivals = new Int32Array(new SharedArrayBuffer(THREAD_ROUNDS * Int32Array.BYTES_PER_ELEMENT));
		const failed = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
		const owned = new Int32Array(new SharedArrayBuffer(THREAD_ROUNDS * RACERS * Int32Array.BYTES_PER_ELEMENT));

		const threads = Array.from(
			{ length: RACERS },
			(_, index) =>
				new Worker(THREAD_SCRIPT, {
					eval: true,
					workerData: { repository: REPOSITORY, trees, arrivals, owned, failed, index, racers: RACERS, firstPid: A },
				}),
		);

		const exits = await Promise.allSettled(threads.map(async (thread) => once(thread, "exit")));
		assert.deepEqual(
			exits.filter((exit) => exit.status === "rejected"),
			[],
			"every racer thread finished",
		);

		for (let round = 0; round < THREAD_ROUNDS; round += 1) {
			const winners = owned.slice(round * RACERS, (round + 1) * RACERS).filter((value) => value === 1).length;

			assert.equal(winners, 1, `round ${round}: ${winners} owners`);
		}
	});
});
