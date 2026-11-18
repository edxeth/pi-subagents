import { execFileSync } from "node:child_process";
import { after, describe, it } from "node:test";
import type { ProcessProbe } from "../../runtime/process-group-liveness.ts";
import { isProcessProvenGone } from "../liveness.ts";
import {
	killFixtureGroups,
	reapedIdentity,
	startOrphanedGroup,
	startSleeperGroup,
} from "../../../test/support/process-fixtures.ts";
import { assert } from "../../../test/support/index.ts";

/** A group id no real process uses in these injected-probe cases. */
const INJECTED_GROUP = 4242;

const INJECTED_PID = 4243;

/** `ps -A -o pgid= -o stat=` rows (Linux procps form) without any member of the injected group. */
const TABLE_WITHOUT_GROUP = "    1 Ss\n 9000 S+\n 9001 Ssl\n";

/** The injected group still holds a zombie: a member, so not proof. */
const TABLE_WITH_ZOMBIE_MEMBER = `    1 Ss\n ${INJECTED_GROUP} Z\n 9000 S+\n`;

const TABLE_WITH_LIVE_MEMBER = `    1 Ss\n ${INJECTED_GROUP} S\n 9000 S+\n`;

/** A row this parser cannot read makes the whole listing unreadable. */
const UNREADABLE_TABLE = "    1 Ss\ngarbage\n";

function errorWithCode(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** "exists" succeeds; any other answer is thrown as an error with that code. */
function answer(code: string): true {
	if (code === "exists") return true;

	throw errorWithCode(code);
}

/** A probe where `kill(pid, 0)` answers with `pidAnswer` and `kill(-pgid, 0)` with `groupAnswer` ("exists" or an error code). */
function probeAnswering(pidAnswer: string, groupAnswer: string): ProcessProbe {
	return {
		platform: process.platform,
		kill: (pid: number) => answer(pid < 0 ? groupAnswer : pidAnswer),
	};
}

void describe("proof of stop", () => {
	after(killFixtureGroups);

	void it("does not prove a live process gone", async () => {
		const sleeper = startSleeperGroup();

		assert.equal(await isProcessProvenGone(sleeper), false);
	});

	void it("proves a process gone when kill(pid, 0) reports ESRCH and its group has no member", async () => {
		const reaped = await reapedIdentity();

		assert.equal(await isProcessProvenGone(reaped), true);
	});

	void it("does not prove a dead group leader gone while a member of its group runs", async () => {
		const group = await startOrphanedGroup();

		assert.throws(
			() => process.kill(group.pid, 0),
			(error: Error) => "code" in error && error.code === "ESRCH",
			"the fixture leader must be gone before the check",
		);
		assert.equal(
			execFileSync("ps", ["-o", "pgid=", "-p", String(group.memberPid)], { encoding: "utf8" }).trim(),
			String(group.pgid),
			"the member must run in the leader's group",
		);
		assert.equal(await isProcessProvenGone({ pid: group.pid, pgid: group.pgid }), false);
	});

	void it("does not prove gone a PID that answers with a permission error", async () => {
		const probe = probeAnswering("EPERM", "ESRCH");

		assert.equal(
			await isProcessProvenGone({ pid: INJECTED_PID, pgid: INJECTED_GROUP }, { processProbe: probe }),
			false,
		);
		// A real process of another user: PID 1 answers EPERM to a non-root caller and is alive for root.
		assert.equal(await isProcessProvenGone({ pid: 1, pgid: 1 }), false);
	});

	void it("proves a process gone only from a listing that ran and shows no member of its group", async () => {
		// The kernel reports neither the PID nor the group, so the listing alone decides each case.
		const probe = probeAnswering("ESRCH", "ESRCH");
		const identity = { pid: INJECTED_PID, pgid: INJECTED_GROUP };
		const listedArgs: Array<readonly string[]> = [];

		const provenWith = (readProcessTable: (args: readonly string[]) => Promise<string>) =>
			isProcessProvenGone(identity, { processProbe: probe, readProcessTable });

		assert.equal(
			await provenWith((args) => {
				listedArgs.push(args);

				return Promise.resolve(TABLE_WITHOUT_GROUP);
			}),
			true,
			"a successful listing without a member proves it",
		);
		assert.equal(listedArgs.length, 1, "the proof must come from a listing that ran");
		assert.equal(await provenWith(() => Promise.reject(new Error("ps failed"))), false, "failed listing");
		assert.equal(await provenWith(() => Promise.resolve(TABLE_WITH_ZOMBIE_MEMBER)), false, "zombie member");
		assert.equal(await provenWith(() => Promise.resolve(TABLE_WITH_LIVE_MEMBER)), false, "live member");
		assert.equal(await provenWith(() => Promise.resolve(UNREADABLE_TABLE)), false, "unreadable listing");
		assert.equal(await provenWith(() => Promise.resolve("")), false, "empty listing");
	});

	void it("does not prove a group gone while the kernel still reports it, even when the listing shows no member", async () => {
		for (const groupAnswer of ["exists", "EPERM"]) {
			assert.equal(
				// oxlint-disable-next-line eslint/no-await-in-loop -- Each kernel answer is one independent case.
				await isProcessProvenGone(
					{ pid: INJECTED_PID, pgid: INJECTED_GROUP },
					{
						processProbe: probeAnswering("ESRCH", groupAnswer),
						readProcessTable: () => Promise.resolve(TABLE_WITHOUT_GROUP),
					},
				),
				false,
				groupAnswer,
			);
		}
	});

	void it("does not prove gone an identity without a usable PID or process group", async () => {
		const options = {
			processProbe: probeAnswering("ESRCH", "ESRCH"),
			readProcessTable: () => Promise.resolve(TABLE_WITHOUT_GROUP),
		};

		// Control: a usable identity with these answers is proven gone.
		assert.equal(await isProcessProvenGone({ pid: INJECTED_PID, pgid: INJECTED_GROUP }, options), true);

		for (const identity of [
			{ pid: 0, pgid: INJECTED_GROUP },
			{ pid: INJECTED_PID, pgid: 0 },
			{ pid: -INJECTED_PID, pgid: INJECTED_GROUP },
			{ pid: Number.NaN, pgid: INJECTED_GROUP },
			{ pid: INJECTED_PID, pgid: 1.5 },
		]) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each identity is one independent case.
			assert.equal(await isProcessProvenGone(identity, options), false, JSON.stringify(identity));
		}
	});
});
