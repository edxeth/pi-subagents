import { closeSync, existsSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as fc from "fast-check";
import {
	JOB_LOG_PRUNE_GRACE_MS,
	pruneJobLogs,
	removeEndedSessionFolder,
	sweepJobLogFolders,
} from "../background-job-log-retention.ts";
import { createLog } from "../../background-jobs.ts";
import { createSessionFolder, jobLogFileName } from "../job-log-folders.ts";
import { type Birth, holderPathFor, type JobLogHolder, releaseHolder, replaceHolder } from "../job-log-holders.ts";
import type { OpenFiles } from "../job-log-open-files.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";

const FIRST_FAKE_PID = 5_000_000;

interface Top {
	folder: string;
	creator: number;
	ended: boolean;
	hidden: boolean;
}

interface Job {
	top: Top;
	log: string;
	starter: number;
	group?: number;
	released: boolean;
	corrupt: boolean;
	corruptedAs?: Corruption;
	escaped: boolean;
	identity: string;
}

type Corruption = "garbage" | "symlink" | "folder";

interface World {
	root: string;
	nextPid: number;
	births: Map<number, Birth>;
	alive: Set<number>;
	tops: Top[];
	jobs: Job[];
}

type Step =
	| { kind: "top" }
	| { kind: "start"; top: number; inChild: boolean }
	| { kind: "spawn"; job: number }
	| { kind: "groupExit"; job: number }
	| { kind: "release"; job: number }
	| { kind: "crash"; pick: number }
	| { kind: "corrupt"; job: number; how: Corruption }
	| { kind: "escape"; job: number }
	| { kind: "escapedExit"; job: number }
	| { kind: "claimCrash"; top: number }
	| { kind: "sessionEnd"; top: number }
	| { kind: "sweep"; during?: Exclude<Step, { kind: "sweep" }> }
	| { kind: "prune"; during?: PruneDuring };

type PruneDuring = Extract<Step, { kind: "start" | "release" | "groupExit" | "escapedExit" }> | { kind: "prune" };

const index = fc.nat({ max: 3 });

const plainStep = fc.oneof(
	{ arbitrary: fc.constant({ kind: "top" as const }), weight: 2 },
	{ arbitrary: fc.record({ kind: fc.constant("start" as const), top: index, inChild: fc.boolean() }), weight: 4 },
	{ arbitrary: fc.record({ kind: fc.constant("spawn" as const), job: index }), weight: 2 },
	{ arbitrary: fc.record({ kind: fc.constant("groupExit" as const), job: index }), weight: 2 },
	{ arbitrary: fc.record({ kind: fc.constant("release" as const), job: index }), weight: 2 },
	{ arbitrary: fc.record({ kind: fc.constant("crash" as const), pick: index }), weight: 3 },
	{
		arbitrary: fc.record({
			kind: fc.constant("corrupt" as const),
			job: index,
			how: fc.constantFrom<Corruption>("garbage", "symlink", "folder"),
		}),
		weight: 1,
	},
	{ arbitrary: fc.record({ kind: fc.constant("escape" as const), job: index }), weight: 1 },
	{ arbitrary: fc.record({ kind: fc.constant("escapedExit" as const), job: index }), weight: 1 },
	{ arbitrary: fc.record({ kind: fc.constant("claimCrash" as const), top: index }), weight: 1 },
	{ arbitrary: fc.record({ kind: fc.constant("sessionEnd" as const), top: index }), weight: 2 },
	{
		arbitrary: fc.record({
			kind: fc.constant("prune" as const),
			during: fc.option(
				fc.oneof(
					fc.record({ kind: fc.constant("start" as const), top: index, inChild: fc.boolean() }),
					fc.record({ kind: fc.constant("release" as const), job: index }),
					fc.record({ kind: fc.constant("groupExit" as const), job: index }),
					fc.record({ kind: fc.constant("escapedExit" as const), job: index }),
					fc.constant({ kind: "prune" as const }),
				),
				{ nil: undefined },
			),
		}),
		weight: 1,
	},
) satisfies fc.Arbitrary<Exclude<Step, { kind: "sweep" }>>;

const step = fc.oneof(
	{ arbitrary: plainStep, weight: 3 },
	{
		arbitrary: fc.record({ kind: fc.constant("sweep" as const), during: fc.option(plainStep, { nil: undefined }) }),
		weight: 1,
	},
) satisfies fc.Arbitrary<Step>;

function newProcess(world: World) {
	const pid = world.nextPid++;

	world.births.set(pid, { pid, startedAt: Date.now() - 1000 });
	world.alive.add(pid);

	return pid;
}

function birth(world: World, pid: number) {
	const known = world.births.get(pid);

	if (known === undefined) throw new Error(`no birth for pid ${pid}`);

	return known;
}

function elapsed(startedAt: number) {
	const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));

	return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function processTable(world: World) {
	return [...world.alive].map((pid) => `${pid} ${pid} ${elapsed(birth(world, pid).startedAt)} S\n`).join("");
}

function openFiles(world: World) {
	const open = new Map<string, number>();

	for (const job of world.jobs) if (job.escaped) open.set(job.identity, job.starter);

	return { open, byInodeOnly: false, unreadable: [] } satisfies OpenFiles;
}

function pick<T>(items: T[], at: number) {
	return items.length === 0 ? undefined : items[at % items.length];
}

function holderOf(world: World, job: Job) {
	const holder: JobLogHolder = { version: 1, starter: birth(world, job.starter) };

	if (job.group === undefined) holder.groupPending = true;
	else holder.group = birth(world, job.group);

	return holder;
}

function startJobIn(world: World, top: Top, inChild: boolean) {
	if (!inChild && (top.ended || !world.alive.has(top.creator))) return;
	const starter = inChild ? newProcess(world) : top.creator;
	const folder = inChild ? join(top.folder, `child-${starter}`) : top.folder;

	try {
		if (inChild) mkdirSync(folder, { mode: 0o700 });
		const job: Job = { top, log: "", starter, released: false, corrupt: false, escaped: false, identity: "" };
		const created = createLog((id) => join(folder, jobLogFileName(id)), holderOf(world, job));

		closeSync(created.fd);
		writeFileSync(created.logPath, "output\n");
		job.log = created.logPath;
		const stats = statSync(created.logPath);

		job.identity = `${stats.dev}:${stats.ino}`;
		world.jobs.push(job);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}

async function apply(world: World, applied: Step) {
	switch (applied.kind) {
		case "top": {
			const creator = newProcess(world);
			const folder = createSessionFolder(world.root, "01a22dc9", { version: 1, starter: birth(world, creator) });

			world.tops.push({ folder, creator, ended: false, hidden: false });

			return;
		}

		case "start": {
			const top = pick(world.tops, applied.top);

			if (top !== undefined) startJobIn(world, top, applied.inChild);

			return;
		}

		case "spawn": {
			const job = pick(world.jobs, applied.job);

			if (
				job === undefined ||
				job.group !== undefined ||
				job.released ||
				job.corrupt ||
				job.top.hidden ||
				!world.alive.has(job.starter)
			) {
				return;
			}

			job.group = newProcess(world);
			replaceHolder(holderPathFor(job.log), holderOf(world, job));

			return;
		}

		case "groupExit": {
			const job = pick(world.jobs, applied.job);

			if (job?.group !== undefined) world.alive.delete(job.group);

			return;
		}

		case "release": {
			const job = pick(world.jobs, applied.job);

			if (job === undefined || job.released || job.group === undefined || world.alive.has(job.group)) return;

			if (!world.alive.has(job.starter) || job.corruptedAs === "folder") return;
			releaseHolder(holderPathFor(job.log));
			job.released = true;

			return;
		}

		case "crash": {
			const pid = pick([...world.alive], applied.pick);

			if (pid !== undefined) world.alive.delete(pid);

			return;
		}

		case "corrupt": {
			const job = pick(world.jobs, applied.job);

			if (job === undefined || job.released || !existsSync(job.log)) return;
			corruptHolder(holderPathFor(job.log), applied.how);
			job.corrupt = true;
			job.corruptedAs = applied.how;

			return;
		}

		case "escape": {
			const job = pick(world.jobs, applied.job);

			if (job?.group !== undefined && world.alive.has(job.group) && !job.released) job.escaped = true;

			return;
		}

		case "escapedExit": {
			const job = pick(world.jobs, applied.job);

			if (job !== undefined) job.escaped = false;

			return;
		}

		case "claimCrash": {
			const top = pick(world.tops, applied.top);

			if (top === undefined || top.hidden || !existsSync(top.folder)) return;
			// WARNING: a claim crashes with its claimer: the creator at its session's end, or a sweeper of a gone creator's folder.
			const claimer = world.alive.has(top.creator) ? top.creator : newProcess(world);

			renameSync(top.folder, join(dirname(top.folder), `.deleting-${claimer}-${basename(top.folder)}-0badc0de`));
			world.alive.delete(claimer);
			top.hidden = true;

			return;
		}

		case "sessionEnd": {
			const top = pick(world.tops, applied.top);

			if (top === undefined || top.ended || !world.alive.has(top.creator)) return;
			await removeEndedSessionFolder(top.folder, {
				ownPid: top.creator,
				readProcessTable: () => Promise.resolve(processTable(world)),
				readOpenFiles: () => openFiles(world),
			});
			top.ended = true;
			world.alive.delete(top.creator);

			return;
		}

		case "sweep": {
			const sweeper = newProcess(world);
			const hiddenBefore = world.tops.filter((top) => top.hidden);

			await sweepJobLogFolders({
				ownPid: sweeper,
				readProcessTable: async () => {
					const table = processTable(world);

					if (applied.during !== undefined) await apply(world, applied.during);

					return table;
				},
				readOpenFiles: () => openFiles(world),
			});
			world.alive.delete(sweeper);

			for (const top of hiddenBefore) top.hidden = false;

			return;
		}

		case "prune": {
			prune(world, applied.during);
		}
	}
}

function corruptHolder(path: string, how: Corruption) {
	if (how === "garbage") {
		rmSync(path, { force: true, recursive: true });
		writeFileSync(path, "{");

		return;
	}

	rmSync(path, { force: true, recursive: true });

	if (how === "folder") mkdirSync(path);
	else symlinkSync(`${path}.gone`, path);
}

// WARNING: the step during a prune runs at its look at the open files, between its choice of logs and their removal.
function prune(world: World, during: PruneDuring | undefined) {
	pruneJobLogs(world.root, Date.now() + 2 * JOB_LOG_PRUNE_GRACE_MS, {
		maxBytes: 0,
		keep: new Set(),
		readOpenFiles: () => {
			if (during?.kind === "prune") prune(world, undefined);
			else if (during?.kind === "start") {
				const top = pick(world.tops, during.top);

				if (top !== undefined) startJobIn(world, top, during.inChild);
			} else if (during !== undefined) void apply(world, during);

			return openFiles(world);
		},
	});
}

function mayStillBeWritten(world: World, job: Job) {
	if (job.escaped) return true;

	if (job.released) return false;

	if (job.corrupt || job.group === undefined || world.alive.has(job.starter)) return true;

	return world.alive.has(job.group);
}

// WARNING: known interleavings of the round 3 review run first: random runs reach them rarely.
const ROUND_3_EXAMPLES: Step[][] = [
	[
		{ kind: "top" },
		{ kind: "start", top: 0, inChild: false },
		{ kind: "spawn", job: 0 },
		{ kind: "escape", job: 0 },
		{ kind: "groupExit", job: 0 },
		{ kind: "release", job: 0 },
		{ kind: "prune" },
		{ kind: "sessionEnd", top: 0 },
		{ kind: "sweep" },
	],
	[
		{ kind: "top" },
		{ kind: "start", top: 0, inChild: true },
		{ kind: "spawn", job: 0 },
		{ kind: "escape", job: 0 },
		{ kind: "groupExit", job: 0 },
		{ kind: "release", job: 0 },
		{ kind: "sessionEnd", top: 0 },
		{ kind: "sweep" },
	],
	[
		{ kind: "top" },
		{ kind: "start", top: 0, inChild: true },
		{ kind: "spawn", job: 0 },
		{ kind: "corrupt", job: 0, how: "symlink" },
		{ kind: "crash", pick: 0 },
		{ kind: "sweep" },
	],
	[
		{ kind: "top" },
		{ kind: "start", top: 0, inChild: true },
		{ kind: "spawn", job: 0 },
		{ kind: "claimCrash", top: 0 },
		{ kind: "sweep" },
	],
];

void describe("job log lifecycle properties", () => {
	void it("never deletes the log of a live or unproven writer, nor the folder of a live, unended creator", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 40, size: "max" }), async (steps) => {
				const root = join(createTestDir(), "pi-jobs");

				mkdirSync(root, { mode: 0o700 });
				process.env.PI_JOB_LOG_TEMP_ROOT = root;
				const world: World = { root, nextPid: FIRST_FAKE_PID, births: new Map(), alive: new Set(), tops: [], jobs: [] };

				for (const applied of steps) {
					// oxlint-disable-next-line no-await-in-loop -- The steps are one interleaving, in order.
					await apply(world, applied);

					for (const job of world.jobs) {
						if (!job.top.hidden && mayStillBeWritten(world, job))
							assert.ok(existsSync(job.log), `the log ${job.log} of a live or unproven writer is gone`);
					}

					for (const top of world.tops) {
						if (!top.hidden && !top.ended && world.alive.has(top.creator))
							assert.ok(existsSync(top.folder), `the folder ${top.folder} of a live creator is gone`);
					}
				}
			}),
			{ numRuns: 300, examples: ROUND_3_EXAMPLES.map((steps) => [steps]) },
		);
	});
});
