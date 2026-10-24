import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { promises as fsPromises } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { after, describe, it, mock } from "node:test";
import { Type } from "typebox";
import type { ProcessProbe } from "../../src/runtime/process-group-liveness.ts";
import { ChildWorktreeError } from "../../src/worktree/errors.ts";
import { isProcessProvenGone } from "../../src/worktree/liveness.ts";
import { acquireClaim, writeChildIdentity, writeRecord } from "../../src/worktree/record.ts";
import { Value } from "typebox/value";
import {
	adoptFixtureGroup,
	killFixtureGroups,
	reapedIdentity,
	startSleeperGroup,
} from "../support/process-fixtures.ts";
import {
	assertChildWorktreeError,
	assertSentinelIntact,
	CHILD_ID,
	freshFolder,
	HEX_A,
	HEX_B,
	liveClaimant,
	outsideSentinelFolder,
	readOwnerFile,
	sampleRecord,
	writeRawClaim,
} from "../support/worktree-records.ts";
import { assert, createDeferred, createTestDir, join } from "../support/index.ts";

const CONTENDER_REPORT_SCHEMA = Type.Object({
	ok: Type.Boolean(),
	nonce: Type.Optional(Type.String()),
	code: Type.Optional(Type.String()),
});

/** "exists" succeeds; any other answer is thrown as an error with that code. */
function answer(code: string): true {
	if (code === "exists") return true;

	throw Object.assign(new Error(code), { code });
}

/** The probe answers of a holder: `kill(pid, 0)` with `pidAnswer`, `kill(-pgid, 0)` with `groupAnswer` ("exists" or an error code). */
function probeAnswering(pidAnswer: string, groupAnswer: string): ProcessProbe {
	return { platform: process.platform, kill: (pid: number) => answer(pid < 0 ? groupAnswer : pidAnswer) };
}

interface ContenderReport {
	ok: boolean;
	nonce?: string;
	code?: string;
}

/** A separate process that takes the claim when it reads "go", reports, and releases it when its stdin ends. */
const CONTENDER_SOURCE = `
const { acquireClaim } = await import(process.env.RECORD_MODULE_URL);
let claim;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
	if (input !== "go\\n") return;
	acquireClaim(process.env.CLAIM_FOLDER, { pid: process.pid, pgid: process.pid, sessionId: process.env.CLAIM_SESSION }).then(
		(held) => {
			claim = held;
			process.stdout.write(JSON.stringify({ ok: true, nonce: held.owner.nonce }) + "\\n");
		},
		(error) => process.stdout.write(JSON.stringify({ ok: false, code: error.code ?? error.message }) + "\\n"),
	);
});
process.stdin.on("end", () => {
	(claim ? claim.release() : Promise.resolve()).then(
		() => process.exit(0),
		(error) => {
			process.stderr.write(String(error));
			process.exit(1);
		},
	);
});
process.stdout.write("ready\\n");
`;

/** Every entry below `folder`, keyed by relative path: a folder as "<folder>", a file as its text. */
function folderContents(folder: string): Map<string, string> {
	const contents = new Map<string, string>();

	for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		contents.set(path.slice(folder.length + 1), entry.isDirectory() ? "<folder>" : readFileSync(path, "utf8"));
	}

	return contents;
}

function lineReader(child: ChildProcessWithoutNullStreams): () => Promise<string> {
	let buffered = "";
	const waiting: Array<() => void> = [];

	child.stdout.on("data", (chunk: Buffer) => {
		buffered += chunk.toString("utf8");

		for (const wake of waiting.splice(0)) wake();
	});

	const next = async (): Promise<string> => {
		while (!buffered.includes("\n")) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the next chunk of output.
			await new Promise<void>((resolve) => waiting.push(resolve));
		}

		const end = buffered.indexOf("\n");
		const line = buffered.slice(0, end);
		buffered = buffered.slice(end + 1);

		return line;
	};

	return next;
}

function startContender(folder: string, sessionId: string) {
	const child = spawn(process.execPath, ["--input-type=module", "-e", CONTENDER_SOURCE], {
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...process.env,
			RECORD_MODULE_URL: pathToFileURL(join(import.meta.dirname, "../../src/worktree/record.ts")).href,
			CLAIM_FOLDER: folder,
			CLAIM_SESSION: sessionId,
		},
	});

	if (child.pid === undefined) throw new Error("the claim contender did not start");
	adoptFixtureGroup(child.pid);
	let stderr = "";

	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});

	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

	return { child, nextLine: lineReader(child), exited, stderr: () => stderr };
}

void describe("worktree claim", () => {
	after(killFixtureGroups);

	void it("lets exactly one of two concurrent claim attempts in one process succeed", async () => {
		const folder = freshFolder();

		const outcomes = await Promise.allSettled([
			acquireClaim(folder, liveClaimant("first")),
			acquireClaim(folder, liveClaimant("second")),
		]);

		const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
		const lost = outcomes.filter((outcome) => outcome.status === "rejected");

		assert.equal(won.length, 1, "exactly one attempt holds the claim");
		assert.equal(lost.length, 1);
		assert.ok(lost[0].reason instanceof ChildWorktreeError);
		assert.equal(lost[0].reason.code, "claim-held");
		assert.equal(readOwnerFile(folder).nonce, won[0].value.owner.nonce);
	});

	void it("lets exactly one of two claimant processes succeed", { timeout: 30_000 }, async () => {
		const folder = freshFolder();
		const contenders = [startContender(folder, "process-a"), startContender(folder, "process-b")];

		for (const contender of contenders) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Both must be ready before either starts.
			assert.equal(await contender.nextLine(), "ready", contender.stderr());
		}

		for (const contender of contenders) contender.child.stdin.write("go\n");

		const reports = await Promise.all(
			contenders.map(async (contender): Promise<ContenderReport> => {
				const parsed: unknown = JSON.parse(await contender.nextLine());

				if (!Value.Check(CONTENDER_REPORT_SCHEMA, parsed))
					throw new Error(`unexpected contender report: ${String(parsed)}`);

				return parsed;
			}),
		);

		const winners = reports.filter((report) => report.ok);

		assert.equal(winners.length, 1, JSON.stringify(reports));
		assert.deepEqual(
			reports.filter((report) => !report.ok).map((report) => report.code),
			["claim-held"],
		);
		assert.equal(readOwnerFile(folder).nonce, winners[0].nonce);

		for (const contender of contenders) contender.child.stdin.end();

		assert.deepEqual(await Promise.all(contenders.map((contender) => contender.exited)), [0, 0]);
		assert.equal(existsSync(join(folder, "claim")), false, "the winner released its claim");
	});

	void it("frees the claim on release, and a repeated release of the same handle does nothing", async () => {
		const folder = freshFolder();
		const first = await acquireClaim(folder, liveClaimant("first"));

		assert.equal(first.folder, folder);
		await first.release();
		assert.equal(existsSync(join(folder, "claim")), false);

		const second = await acquireClaim(folder, liveClaimant("second"));

		// Release is one-shot per handle: a later call does nothing.
		await first.release();
		assert.equal(readOwnerFile(folder).nonce, second.owner.nonce, "a stale handle must not release the new claim");
		await second.release();
		assert.deepEqual(readdirSync(folder), [], "release leaves no folder behind");
	});

	void it("never lets two releases of one handle remove a newer claim taken between them", async () => {
		const folder = freshFolder();
		const first = await acquireClaim(folder, liveClaimant("first"));

		const releasing = first.release();
		const releasingAgain = first.release();

		await releasing;
		const second = await acquireClaim(folder, liveClaimant("second"));

		await releasingAgain;
		await first.release();

		assert.deepEqual(readOwnerFile(folder), second.owner, "the second claim must survive");
		await second.release();
	});

	void it("refuses to release a handle whose claim was taken over, and keeps the new claim", async () => {
		const folder = freshFolder();
		const dead = await reapedIdentity();
		const stale = await acquireClaim(folder, { ...dead, sessionId: "dead-session" });
		const taker = await acquireClaim(folder, liveClaimant("taker"));

		await assert.rejects(stale.release(), /now belongs to session taker/);
		assert.deepEqual(readOwnerFile(folder), taker.owner);
	});

	void it("takes over a claim whose holder is proven gone and leaves no stale or takeover folder", async () => {
		const folder = freshFolder();
		const dead = await reapedIdentity();
		const stale = await acquireClaim(folder, { ...dead, sessionId: "dead-session" });

		const claim = await acquireClaim(folder, liveClaimant());

		assert.notEqual(claim.owner.nonce, stale.owner.nonce);
		assert.deepEqual(readOwnerFile(folder), claim.owner);
		assert.deepEqual(readdirSync(folder), ["claim"]);
		await claim.release();
	});

	void it("refuses a claimant without a usable PID, process group, or session id and creates no claim", async () => {
		const folder = freshFolder();

		for (const claimant of [
			{ pid: 0, pgid: 1, sessionId: "s" },
			{ pid: 1, pgid: 0, sessionId: "s" },
			{ pid: process.pid, pgid: process.pid, sessionId: "" },
		]) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each claimant is one independent case.
			await assert.rejects(acquireClaim(folder, claimant), /claimant needs/);
		}

		assert.equal(existsSync(join(folder, "claim")), false);
	});

	void it("takes a claim normally when its holder released it while it was being judged", async () => {
		const folder = freshFolder();
		const holder = await acquireClaim(folder, liveClaimant("holder"));

		const claim = await acquireClaim(folder, liveClaimant("next"), {
			isGone: async (owner) => {
				assert.equal(owner.nonce, holder.owner.nonce);
				await holder.release();

				return true;
			},
		});

		assert.deepEqual(readOwnerFile(folder), claim.owner);
		assert.deepEqual(readdirSync(folder), ["claim"], "no takeover/ or stale folder stays behind");
	});

	void it("lets exactly one of two contenders that both judged one claim stale take it over", async () => {
		const folder = freshFolder();
		const stale = await acquireClaim(folder, { pid: 999_999, pgid: 999_999, sessionId: "stale-session" });
		const bothJudged = createDeferred<void>();
		const firstDone = createDeferred<void>();
		let staleJudgements = 0;
		const secondSawOwners: string[] = [];

		const judgeStale = async (): Promise<void> => {
			staleJudgements += 1;

			if (staleJudgements === 2) bothJudged.resolve();
			await bothJudged.promise;
		};

		const first = acquireClaim(folder, liveClaimant("first"), {
			isGone: async (owner) => {
				if (owner.nonce !== stale.owner.nonce) return false;
				await judgeStale();

				return true;
			},
		}).finally(() => firstDone.resolve());

		const second = acquireClaim(folder, liveClaimant("second"), {
			isGone: async (owner) => {
				secondSawOwners.push(owner.sessionId);

				if (owner.nonce !== stale.owner.nonce) return false;
				await judgeStale();
				// The second contender acts only after the first finished its takeover.
				await firstDone.promise;

				return true;
			},
		});

		const [firstOutcome, secondOutcome] = await Promise.allSettled([first, second]);

		assert.equal(firstOutcome.status, "fulfilled");
		assert.equal(secondOutcome.status, "rejected");
		assert.ok(secondOutcome.reason instanceof ChildWorktreeError);
		assert.equal(secondOutcome.reason.code, "claim-held");
		assert.deepEqual(
			secondSawOwners,
			["stale-session", "first"],
			"the second contender re-read the claim under takeover/",
		);
		assert.deepEqual(readOwnerFile(folder), firstOutcome.value.owner, "the new claim was never replaced");
		assert.deepEqual(readdirSync(folder), ["claim"], "no stale or takeover folder stays behind");
	});

	void it("never removes a leftover takeover/ folder and names it in the error", async () => {
		const folder = freshFolder();
		const dead = await reapedIdentity();
		const stale = await acquireClaim(folder, { ...dead, sessionId: "dead-session" });
		const takeover = join(folder, "takeover");
		mkdirSync(takeover);

		for (let attempt = 0; attempt < 2; attempt += 1) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- A retry must meet the same refusal.
			await assert.rejects(acquireClaim(folder, liveClaimant()), (error: Error) => {
				assertChildWorktreeError(error, "claim-unreadable", takeover);
				assert.match(error.message, /only when no Pi session uses/);

				return true;
			});
		}

		assert.equal(existsSync(takeover), true, "takeover/ must stay");
		assert.deepEqual(readOwnerFile(folder), stale.owner, "the stale claim is left alone");
	});

	void it("refuses a leftover takeover/ folder when no claim exists, and creates, moves, or deletes nothing", async () => {
		const folder = freshFolder();
		const stopped = await reapedIdentity();
		// A stopped child whose claim was released, then a takeover interrupted after it moved a claim aside (plan decision 6).
		const released = await acquireClaim(folder, { ...stopped, sessionId: "dead-session" });
		await writeRecord(folder, sampleRecord());
		await writeChildIdentity(folder, stopped);
		await released.release();
		const takeover = join(folder, "takeover");
		mkdirSync(takeover);
		writeFileSync(join(takeover, "taker.json"), `${JSON.stringify(stopped)}\n`);
		const movedAside = join(folder, `stale.${HEX_A}`);
		mkdirSync(movedAside);
		writeFileSync(join(movedAside, "owner.json"), `${JSON.stringify({ ...stopped, sessionId: "s", nonce: HEX_A })}\n`);
		const before = folderContents(folder);
		assert.ok(!before.has("claim"), "no claim exists");

		for (let attempt = 0; attempt < 2; attempt += 1) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- A retry must meet the same refusal.
			await assert.rejects(acquireClaim(folder, liveClaimant()), (error: Error) => {
				assertChildWorktreeError(error, "claim-unreadable", takeover);
				assert.match(error.message, /only when no Pi session uses/);

				return true;
			});
		}

		assert.deepEqual(folderContents(folder), before, "no claim was created and nothing was moved or deleted");
	});

	void it("does not take over a claim whose holder is alive or answers with a permission error", async () => {
		const folder = freshFolder();
		const sleeper = startSleeperGroup();
		const held = await acquireClaim(folder, { ...sleeper, sessionId: "sleeping-session" });

		await assert.rejects(acquireClaim(folder, liveClaimant()), (error: Error) =>
			assertChildWorktreeError(error, "claim-held", join(folder, "claim")),
		);
		assert.deepEqual(readOwnerFile(folder), held.owner);

		// PID 1 belongs to another user: a non-root caller gets EPERM, root sees it alive.
		const otherFolder = freshFolder();
		const foreign = await acquireClaim(otherFolder, { pid: 1, pgid: 1, sessionId: "foreign-session" });

		await assert.rejects(acquireClaim(otherFolder, liveClaimant()), (error: Error) =>
			assertChildWorktreeError(error, "claim-held", join(otherFolder, "claim")),
		);
		assert.deepEqual(readOwnerFile(otherFolder), foreign.owner);
	});

	void it("does not take over a claim whose holder answers EPERM or whose group cannot be listed", async () => {
		const cases: Array<{ label: string; options: Parameters<typeof isProcessProvenGone>[1] }> = [
			{ label: "EPERM", options: { processProbe: probeAnswering("EPERM", "ESRCH") } },
			{
				label: "listing failure",
				options: {
					processProbe: probeAnswering("ESRCH", "exists"),
					readProcessTable: () => Promise.reject(new Error("ps failed")),
				},
			},
		];

		for (const { label, options } of cases) {
			const folder = freshFolder();
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each holder answer is one independent case.
			const held = await acquireClaim(folder, { pid: 4243, pgid: 4242, sessionId: `${label}-session` });

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each holder answer is one independent case.
			await assert.rejects(
				acquireClaim(folder, liveClaimant(), { isGone: (owner) => isProcessProvenGone(owner, options) }),
				(error: Error) => assertChildWorktreeError(error, "claim-held", join(folder, "claim")),
				label,
			);
			assert.deepEqual(readOwnerFile(folder), held.owner, label);
		}
	});

	void it("treats a nonce in another format as unreadable and moves or deletes nothing, inside or outside the folder", async () => {
		for (const nonce of ["x/../../outside-empty-folder", "a".repeat(31), "A".repeat(32), `${HEX_A}/..`]) {
			const base = createTestDir();
			const folder = join(base, "pi-subagents", CHILD_ID);
			// Where `stale.<nonce>` would point for the path-bearing nonce: an empty folder outside the records folder.
			const sentinel = join(base, "pi-subagents", "outside-empty-folder");
			const ownerText = JSON.stringify({ pid: 4243, pgid: 4242, sessionId: "crafted", nonce });
			mkdirSync(sentinel, { recursive: true });
			writeRawClaim(folder, ownerText);

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each nonce is one independent case.
			await assert.rejects(
				acquireClaim(folder, liveClaimant(), { isGone: () => Promise.resolve(true) }),
				(error: Error) => assertChildWorktreeError(error, "claim-unreadable", join(folder, "claim")),
				nonce,
			);
			assert.equal(readFileSync(join(folder, "claim", "owner.json"), "utf8"), ownerText, nonce);
			assert.deepEqual(readdirSync(folder), ["claim"], nonce);
			assert.equal(existsSync(sentinel), true, `${nonce}: the outside folder must stay`);
		}
	});

	void it("takes the free slot when the holder releases while the claim is being inspected", async () => {
		const realLstat = fsPromises.lstat;
		const realReaddir = fsPromises.readdir;

		// Each case releases the holder right before one file-system step of the inspection, then lets that step run.
		for (const step of ["lstat", "readdir"] as const) {
			const folder = freshFolder();
			const claimPath = join(folder, "claim");
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each step is one independent case.
			const holder = await acquireClaim(folder, liveClaimant("holder"));
			let released = false;

			const releaseBefore = async (path: string): Promise<void> => {
				const fromInspection = new Error("call site").stack?.includes("inspectClaimFolder") === true;

				if (released || path !== claimPath || !fromInspection) return;

				released = true;
				await holder.release();
			};

			// The code under test calls both with the path alone, so these one-argument wrappers pass every call through.
			if (step === "lstat") {
				mock.method(fsPromises, "lstat", async (path: string) => {
					await releaseBefore(path);

					return realLstat(path);
				});
			} else {
				mock.method(fsPromises, "readdir", async (path: string) => {
					await releaseBefore(path);

					return realReaddir(path);
				});
			}

			// Publish the wrapper to the ES-module named imports of node:fs/promises.
			syncBuiltinESMExports();

			try {
				// oxlint-disable-next-line eslint/no-await-in-loop -- Each step is one independent case.
				const claim = await acquireClaim(folder, liveClaimant("next"), { isGone: () => Promise.resolve(false) });

				assert.equal(released, true, `${step}: the holder must have released during the inspection`);
				assert.deepEqual(readOwnerFile(folder), claim.owner, step);
			} finally {
				mock.restoreAll();
				syncBuiltinESMExports();
			}
		}
	});

	void it("fails closed when the inspection of a claim that still exists fails for another reason", async () => {
		const folder = freshFolder();
		const claimPath = join(folder, "claim");
		const holder = await acquireClaim(folder, liveClaimant("holder"));
		const realReaddir = fsPromises.readdir;

		mock.method(fsPromises, "readdir", async (path: string) => {
			if (path === claimPath)
				throw Object.assign(new Error(`EACCES: permission denied, scandir '${path}'`), { code: "EACCES" });

			return realReaddir(path);
		});
		syncBuiltinESMExports();

		try {
			await assert.rejects(
				acquireClaim(folder, liveClaimant("next"), { isGone: () => Promise.resolve(true) }),
				(error: Error) => {
					assertChildWorktreeError(error, "claim-unreadable", claimPath);
					assert.match(error.message, /EACCES/);

					return true;
				},
			);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
		}

		assert.deepEqual(readOwnerFile(folder), holder.owner);
		assert.deepEqual(readdirSync(folder), ["claim"]);
	});

	void it("treats a symlinked claim folder or owner.json as unreadable and never follows it to delete", async () => {
		const dead = await reapedIdentity();
		const deadOwner = JSON.stringify({ ...dead, sessionId: "dead-session", nonce: HEX_A });

		// claim/ itself is a link to an outside folder whose owner.json names a dead holder.
		const linkedClaimFolder = freshFolder();
		const outsideClaim = outsideSentinelFolder(linkedClaimFolder);
		writeFileSync(join(outsideClaim, "owner.json"), deadOwner);
		mkdirSync(linkedClaimFolder, { recursive: true });
		symlinkSync(outsideClaim, join(linkedClaimFolder, "claim"));

		await assert.rejects(acquireClaim(linkedClaimFolder, liveClaimant()), (error: Error) =>
			assertChildWorktreeError(error, "claim-unreadable", join(linkedClaimFolder, "claim")),
		);
		assert.equal(readFileSync(join(outsideClaim, "owner.json"), "utf8"), deadOwner);
		assert.equal(lstatSync(join(linkedClaimFolder, "claim")).isSymbolicLink(), true);
		assert.deepEqual(readdirSync(linkedClaimFolder), ["claim"]);

		// claim/owner.json is a link to an outside file with the same content.
		const linkedOwnerFolder = freshFolder();
		const outsideOwner = outsideSentinelFolder(linkedOwnerFolder);
		const held = await acquireClaim(linkedOwnerFolder, liveClaimant("holder"));
		writeFileSync(join(outsideOwner, "owner.json"), JSON.stringify(held.owner));
		rmSync(join(linkedOwnerFolder, "claim", "owner.json"));
		symlinkSync(join(outsideOwner, "owner.json"), join(linkedOwnerFolder, "claim", "owner.json"));

		await assert.rejects(held.release(), (error: Error) =>
			assertChildWorktreeError(error, "claim-unreadable", join(linkedOwnerFolder, "claim")),
		);
		await assert.rejects(
			acquireClaim(linkedOwnerFolder, liveClaimant(), { isGone: () => Promise.resolve(true) }),
			(error: Error) => assertChildWorktreeError(error, "claim-unreadable", join(linkedOwnerFolder, "claim")),
		);
		assert.equal(readFileSync(join(outsideOwner, "owner.json"), "utf8"), JSON.stringify(held.owner));
		assert.deepEqual(readdirSync(linkedOwnerFolder), ["claim"]);
		assert.deepEqual(readdirSync(join(linkedOwnerFolder, "claim")), ["owner.json"]);
	});

	void it("never deletes a foreign entry while it removes a claim folder, and names it", async () => {
		const folder = freshFolder();
		const outside = outsideSentinelFolder(folder);
		const claim = await acquireClaim(folder, liveClaimant());
		writeFileSync(join(folder, "claim", "notes.txt"), "user file\n");
		symlinkSync(join(outside, "owner.json"), join(folder, "claim", `owner.json.${HEX_B}.tmp`));

		await assert.rejects(claim.release(), (error: Error) => {
			assertChildWorktreeError(error, "claim-unreadable", "notes.txt");
			assert.ok(error.message.includes(`owner.json.${HEX_B}.tmp`), error.message);

			return true;
		});

		// The claim was moved aside in one step; the removal of that folder stopped before deleting anything.
		const released = join(folder, `released.${claim.owner.nonce}`);

		assert.deepEqual(readdirSync(released).toSorted(), ["notes.txt", "owner.json", `owner.json.${HEX_B}.tmp`]);
		assertSentinelIntact(outside, "release");
	});

	void it("leaves alone a claim without a PID or process group, or with a missing or unreadable owner.json", async () => {
		const ownerTexts: Array<string | undefined> = [
			JSON.stringify({ pgid: 4242, sessionId: "no-pid", nonce: "n1" }),
			JSON.stringify({ pid: 4243, sessionId: "no-group", nonce: "n2" }),
			JSON.stringify({ pid: 0, pgid: 0, sessionId: "zero", nonce: "n3" }),
			"{ torn",
			undefined,
		];

		for (const ownerText of ownerTexts) {
			const folder = freshFolder();
			const claimPath = join(folder, "claim");
			let judged = false;
			writeRawClaim(folder, ownerText);

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each claim text is one independent case.
			await assert.rejects(
				acquireClaim(folder, liveClaimant(), {
					isGone: () => {
						judged = true;

						return Promise.resolve(true);
					},
				}),
				(error: Error) => {
					assertChildWorktreeError(error, "claim-unreadable", claimPath);
					assert.match(error.message, /only when no Pi session uses/);

					return true;
				},
			);
			assert.equal(judged, false, "an unreadable owner is never judged");
			assert.deepEqual(readdirSync(claimPath), ownerText === undefined ? [] : ["owner.json"]);

			if (ownerText !== undefined) assert.equal(readFileSync(join(claimPath, "owner.json"), "utf8"), ownerText);
		}
	});
});
