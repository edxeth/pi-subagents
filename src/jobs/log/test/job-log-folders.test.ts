import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { removeSessionJobLogFolder, sweepJobLogFolders } from "../background-job-log-retention.ts";
import { createLog, stopAllJobs } from "../../background-jobs.ts";
import { startBashJob } from "../../../../test/support/bash-jobs.ts";
import {
	CREATING_PREFIX,
	createSessionFolder,
	currentSessionJobLogFolder,
	ensureSessionJobLogFolder,
	forgetSessionJobLogFolder,
	jobLogDisplayPath,
	jobLogFolderForJobs,
	launchJobLog,
	noteJobLogSession,
	startInJobLogFolder,
} from "../job-log-folders.ts";
import { PI_SUBAGENT_JOB_LOG_DIR, PI_SUBAGENT_JOB_LOG_ERROR } from "../../../launch-contract/child-launch-env.ts";
import { type Birth, CREATOR_HOLDER, holderPathFor, type JobLogHolder } from "../job-log-holders.ts";
import { childJobLogPlace } from "../job-log-place.ts";
import { closeJobLog, openJobLog } from "../job-log-file.ts";
import { type OpenFiles, openFileReason, readOpenFiles, scanLsofOpenFiles } from "../job-log-open-files.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../../test/support/index.ts";

const SESSION = "01a22dc9-0000-7000-8000-000000000001";

let fakePids = 4_100_000;

afterEach(() => {
	forgetSessionJobLogFolder();
});

function privateRoot() {
	const root = join(createTestDir(), "pi-jobs");

	mkdirSync(root, { mode: 0o700 });
	process.env.PI_JOB_LOG_TEMP_ROOT = root;

	return root;
}

function recordsDir() {
	return join(createTestDir(), "background-jobs");
}

function fakeBirth() {
	fakePids++;

	return { pid: fakePids, startedAt: Date.now() - 1000 } satisfies Birth;
}

function psRow(birth: Birth) {
	return `${birth.pid} ${birth.pid} 00:01 S\n`;
}

function table(...alive: Birth[]) {
	return () => Promise.resolve(alive.map(psRow).join(""));
}

const NOTHING_OPEN: OpenFiles = { open: new Map(), byInodeOnly: false, unreadable: [] };

// WARNING: the real scan of open files keeps a folder while any process of this user started after it and cannot be inspected, which another program on a busy machine often causes: a removal test passes its own.
function probes(...alive: Birth[]) {
	return { readProcessTable: table(...alive), readOpenFiles: () => NOTHING_OPEN };
}

function holder(starter: Birth, extra: Partial<JobLogHolder> = {}) {
	return { version: 1, starter, ...extra } satisfies JobLogHolder;
}

function topFolder(root: string, creator: Birth) {
	return createSessionFolder(root, SESSION, holder(creator, { recordsDir: recordsDir() }));
}

function startLog(folder: string, starter: Birth, extra: Partial<JobLogHolder> = {}) {
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const created = createLog((id) => join(folder, `${id}.log`), holder(starter, extra));

	closeSync(created.fd);

	return created.logPath;
}

void describe("job log folders in the temp folder", () => {
	void it("publishes the session's folder under a private per-user root with its creator's holder, never half made", () => {
		const root = privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());

		assert.match(basename(folder), /^01a22dc9-[0-9a-f]{6}$/);
		assert.equal(dirname(folder), root);
		assert.equal(statSync(folder).mode & 0o777, 0o700);
		assert.equal(JSON.parse(readFileSync(join(folder, CREATOR_HOLDER), "utf8")).starter.pid, process.pid);
		assert.deepEqual(readdirSync(root), [basename(folder)], "no creation folder is left behind");
		assert.equal(ensureSessionJobLogFolder(SESSION, recordsDir()), folder, "the session keeps its folder");
	});

	void it("refuses a root that is a symbolic link, without writing through it", () => {
		const target = privateRoot();
		const link = join(createTestDir(), "pi-jobs");

		symlinkSync(target, link);
		process.env.PI_JOB_LOG_TEMP_ROOT = link;

		assert.throws(
			() => ensureSessionJobLogFolder(SESSION, recordsDir()),
			new RegExp(`the job log root ${link} is a symbolic link`),
		);
		assert.deepEqual(readdirSync(target), []);
	});

	void it("refuses a root that other users can open", () => {
		const root = join(createTestDir(), "pi-jobs");

		mkdirSync(root, { mode: 0o755 });
		process.env.PI_JOB_LOG_TEMP_ROOT = root;

		assert.throws(
			() => ensureSessionJobLogFolder(SESSION, recordsDir()),
			/the job log root .* is open to other users \(mode 755, not 700\)/,
		);
	});

	void it("refuses a root that belongs to another user", (t) => {
		if (process.getuid?.() === 0) return t.skip("root owns /");
		process.env.PI_JOB_LOG_TEMP_ROOT = "/";

		assert.throws(() => ensureSessionJobLogFolder(SESSION, recordsDir()), /the job log root \/ belongs to user 0/);
	});

	void it("puts a subagent's logs in its own subfolder of the top-level session's folder", () => {
		const root = privateRoot();

		noteJobLogSession(SESSION, recordsDir());
		const top = launchJobLog().folder;

		forgetSessionJobLogFolder();

		const env = {
			[PI_SUBAGENT_JOB_LOG_DIR]: top,
			PI_SUBAGENT_SESSION: "/s/2026-11-29T10-00-00_builder.jsonl",
			PI_JOB_LOG_TEMP_ROOT: root,
		};

		const folder = jobLogFolderForJobs("child-session-id", recordsDir(), env);

		assert.equal(folder, join(top, "2026-11-29T10-00-00_builder"));
		assert.equal(launchJobLog(env).folder, top, "a grandchild gets the same top-level folder");
		assert.equal(
			jobLogDisplayPath(join(folder, "j-3f2a.log"), env),
			`${basename(top)}/2026-11-29T10-00-00_builder/j-3f2a.log`,
		);
	});

	void it("launches a child with the root's problem, which the child's job start names even under another root", () => {
		const unsafe = join(createTestDir(), "pi-jobs");

		mkdirSync(unsafe, { mode: 0o755 });
		process.env.PI_JOB_LOG_TEMP_ROOT = unsafe;
		noteJobLogSession(SESSION, recordsDir());
		const { folder, error } = launchJobLog();
		const launched = { [PI_SUBAGENT_JOB_LOG_DIR]: folder, [PI_SUBAGENT_JOB_LOG_ERROR]: error };

		assert.equal(launched[PI_SUBAGENT_JOB_LOG_DIR], "");
		assert.match(launched[PI_SUBAGENT_JOB_LOG_ERROR], /is open to other users/);
		forgetSessionJobLogFolder();
		const safe = privateRoot();

		assert.throws(
			() => jobLogFolderForJobs("child", recordsDir(), { ...launched, PI_JOB_LOG_TEMP_ROOT: safe }),
			/the parent session could not prepare the job log folder for this subagent: .*is open to other users/,
		);
		assert.deepEqual(readdirSync(safe), [], "the child made no folder of its own");
		assert.equal(launchJobLog(launched).error, launched[PI_SUBAGENT_JOB_LOG_ERROR]);
	});

	void it("refuses a subagent's folder, and the parent's read of its log, under a root that is a link", () => {
		const target = privateRoot();
		const top = topFolder(target, fakeBirth());
		const log = join(top, "builder", "j-0001.log");

		mkdirSync(dirname(log), { mode: 0o700 });
		writeFileSync(log, "followed\n");
		const link = join(createTestDir(), "linked-root");

		symlinkSync(target, link);
		process.env.PI_JOB_LOG_TEMP_ROOT = link;
		const linkedTop = join(link, basename(top));

		assert.throws(
			() =>
				jobLogFolderForJobs("child", recordsDir(), {
					[PI_SUBAGENT_JOB_LOG_DIR]: linkedTop,
					PI_SUBAGENT_SESSION: "/s/builder.jsonl",
				}),
			/the job log root .* is a symbolic link/,
		);

		const place = childJobLogPlace("/s/builder.jsonl", {
			id: "j-0001",
			logPath: join(linkedTop, "builder", "j-0001.log"),
		});

		assert.equal(place.kind, "ok");
		const opened = place.kind === "ok" ? openJobLog(place.log) : undefined;

		if (opened?.kind === "ok") closeJobLog(opened.log);
		assert.equal(opened?.kind, "unavailable");
	});

	void it("gives a subagent whose top-level folder is gone a folder of its own", async () => {
		const root = privateRoot();
		const top = ensureSessionJobLogFolder(SESSION, recordsDir());

		assert.equal((await removeSessionJobLogFolder(probes())).kind, "removed");
		const env = { [PI_SUBAGENT_JOB_LOG_DIR]: top, PI_SUBAGENT_SESSION: "/s/builder.jsonl", PI_JOB_LOG_TEMP_ROOT: root };
		const folder = jobLogFolderForJobs("continued-child", recordsDir(), env);

		assert.equal(dirname(folder), root);
		assert.notEqual(folder, top);
		assert.ok(existsSync(join(folder, CREATOR_HOLDER)), "the subagent's own folder is published with its holder");
	});
});

void describe("job log folders at a session's end", () => {
	void it("removes the session's folder with its ended jobs' logs and its subagents' logs", async () => {
		privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());

		writeFileSync(join(folder, "j-0001.log"), "out\n");
		mkdirSync(join(folder, "builder"));
		writeFileSync(join(folder, "builder", "j-0002.log"), "out\n");

		assert.deepEqual(await removeSessionJobLogFolder(probes()), { kind: "removed", folder });
		assert.equal(existsSync(folder), false);
		assert.equal(currentSessionJobLogFolder(), undefined);
	});

	void it("keeps the folder while a subagent's job may still write its log", async () => {
		privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());
		const child = fakeBirth();
		const job = fakeBirth();
		const log = startLog(join(folder, "builder"), child, { group: job });

		const removal = await removeSessionJobLogFolder(probes(job));

		assert.equal(removal.kind, "kept");
		assert.match(removal.kind === "kept" ? removal.reason : "", new RegExp(`process group ${job.pid}`));
		assert.ok(existsSync(log));
	});

	void it("keeps the folder while a job of this process is not proven ended", async () => {
		privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());
		const log = startLog(folder, { pid: process.pid, startedAt: Date.now() }, { groupPending: true });

		const removal = await removeSessionJobLogFolder(probes());

		assert.equal(removal.kind, "kept");
		assert.match(removal.kind === "kept" ? removal.reason : "", /started by this process and is not proven ended/);
		assert.ok(existsSync(log));
	});

	void it("keeps the folder when the process table cannot be read", async () => {
		privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());

		startLog(join(folder, "builder"), fakeBirth(), { group: fakeBirth() });

		const removal = await removeSessionJobLogFolder({
			...probes(),
			readProcessTable: () => Promise.reject(new Error("ps: no")),
		});

		assert.equal(removal.kind, "kept");
		assert.ok(existsSync(folder));
	});
});

void describe("the sweep of job log folders at a session's start", () => {
	void it("leaves the folder of a creator that still runs, and removes one whose creator is gone", async () => {
		const root = privateRoot();
		const alive = fakeBirth();
		const live = topFolder(root, alive);
		const gone = topFolder(root, fakeBirth());

		assert.deepEqual(await sweepJobLogFolders(probes(alive)), [gone]);
		assert.ok(existsSync(live));
	});

	void it("leaves this session's own folder, and removes an earlier session's folder of this process", async () => {
		const root = privateRoot();
		const earlier = topFolder(root, { pid: process.pid, startedAt: Date.now() });
		const own = ensureSessionJobLogFolder(SESSION, recordsDir());

		assert.deepEqual(await sweepJobLogFolders(probes()), [earlier]);
		assert.ok(existsSync(own));
	});

	void it("leaves a folder with a holder it cannot read, and one whose job's group still runs", async () => {
		const root = privateRoot();
		const unreadable = topFolder(root, fakeBirth());
		const running = topFolder(root, fakeBirth());
		const job = fakeBirth();

		writeFileSync(join(unreadable, "j-0001.holder.json"), "{");
		writeFileSync(join(unreadable, "j-0001.log"), "out\n");
		startLog(join(running, "builder"), fakeBirth(), { group: job });

		assert.deepEqual(await sweepJobLogFolders(probes(job)), []);
		assert.ok(existsSync(join(unreadable, "j-0001.log")));
		assert.ok(existsSync(running));
	});

	void it("leaves a job whose starter is gone before it named the job's process group", async () => {
		const root = privateRoot();
		const folder = topFolder(root, fakeBirth());

		startLog(folder, fakeBirth(), { groupPending: true });

		assert.deepEqual(await sweepJobLogFolders(probes()), []);
		assert.ok(existsSync(folder));
	});

	void it("removes nothing when the process table cannot be read", async () => {
		const root = privateRoot();
		const gone = topFolder(root, fakeBirth());

		assert.deepEqual(
			await sweepJobLogFolders({ ...probes(), readProcessTable: () => Promise.reject(new Error("ps: not found")) }),
			[],
		);
		assert.ok(existsSync(gone));
	});

	void it("removes a creation folder whose creator is gone, and leaves one whose creator runs", async () => {
		const root = privateRoot();
		const alive = fakeBirth();
		const crashed = join(root, `${CREATING_PREFIX}${fakeBirth().pid}-abcdef`);
		const working = join(root, `${CREATING_PREFIX}${alive.pid}-abcdef`);

		mkdirSync(crashed, { mode: 0o700 });
		mkdirSync(working, { mode: 0o700 });

		assert.deepEqual(await sweepJobLogFolders(probes(alive)), [crashed]);
		assert.ok(existsSync(working));
	});

	void it("keeps a folder in which a job started while the sweep read the process table", async () => {
		const root = privateRoot();
		const folder = topFolder(root, fakeBirth());
		const child = fakeBirth();
		const job = fakeBirth();
		let log = "";

		const removed = await sweepJobLogFolders({
			...probes(),
			readProcessTable: () => {
				log = startLog(join(folder, "builder"), child, { group: job });

				return table()();
			},
		});

		assert.deepEqual(removed, []);
		assert.ok(existsSync(log), "the log of the job admitted during the sweep is still there");
		assert.ok(existsSync(holderPathFor(log)));
		assert.deepEqual(
			readdirSync(root).filter((name) => name.startsWith(".")),
			[],
			"the claimed folder went back under its name",
		);
	});
});

function filesWith(startedAt: number | undefined) {
	return { open: new Map(), byInodeOnly: false, unreadable: [{ pid: 4242, startedAt }] } satisfies OpenFiles;
}

void describe("job log removal proves no process still has a log open (round 3 F10)", () => {
	void it("keeps the folder whose log a process that left the job's process group still writes", async (t) => {
		privateRoot();
		const folder = ensureSessionJobLogFolder(SESSION, recordsDir());
		const dir = createTestDir();
		const pidFile = join(dir, "escaped.pid");
		const leftMarker = join(dir, "left-the-group");

		t.after(() => stopAllJobs());

		let logPath = "";

		await new Promise<void>((resolve) => {
			({ logPath } = startBashJob({
				command: `perl -MPOSIX -e 'POSIX::setsid() or die; open(my $left, ">", $ARGV[0]) or die; close($left); exec "sleep", "30"' ${leftMarker} & echo $! > ${pidFile}; while [ ! -e ${leftMarker} ] && kill -0 $! 2>/dev/null; do sleep 0.01; done`,
				cwd: dir,
				logPathFor: (id) => join(folder, `${id}.log`),
				onEnd: () => resolve(),
			}));
		});

		assert.equal(existsSync(holderPathFor(logPath)), false, "the ended job's holder is gone");
		const escaped = Number(readFileSync(pidFile, "utf8"));

		t.after(() => {
			try {
				process.kill(escaped, "SIGKILL");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
			}
		});

		const removal = await removeSessionJobLogFolder();

		assert.equal(removal.kind, "kept");
		assert.match(removal.kind === "kept" ? removal.reason : "", new RegExp(`process ${escaped} still has .* open`));
		assert.ok(existsSync(logPath), "the escaped writer's log is still there");
	});

	void it("finds a file this process holds open on this platform, or says it cannot tell", () => {
		const dir = privateRoot();
		const held = join(dir, "held.log");
		const closed = join(dir, "closed.log");

		writeFileSync(held, "out\n");
		writeFileSync(closed, "out\n");
		const fd = openSync(held, "r");

		try {
			const files = readOpenFiles(dir);

			assert.match(
				openFileReason(files, held, statSync(held)) ?? "",
				/still has .* open|cannot be proven|cannot be read/,
			);

			if (files.failure === undefined && files.unreadable.length === 0) {
				assert.equal(openFileReason(files, closed, statSync(closed)), undefined);
			}
		} finally {
			closeSync(fd);
		}
	});

	void it("lets an unreadable process keep a log only when it started after the log was born", () => {
		const log = join(privateRoot(), "j-0001.log");

		writeFileSync(log, "out\n");
		const stats = statSync(log);

		assert.ok(stats.birthtimeMs > 0, "the test folder's file system records birth times");
		assert.match(
			openFileReason(filesWith(stats.birthtimeMs + 60_000), log, stats) ?? "",
			/the open files of the process 4242 of this user cannot be read/,
		);
		assert.match(openFileReason(filesWith(undefined), log, stats) ?? "", /process 4242/);
		assert.match(openFileReason(filesWith(stats.birthtimeMs - 1000), log, stats) ?? "", /process 4242/);
		assert.equal(openFileReason(filesWith(stats.birthtimeMs - 60_000), log, stats), undefined);
	});

	void it("reads lsof's list (macOS's branch) only when it names this process's own handle, else cannot tell", () => {
		const dir = privateRoot();
		const held = join(dir, "held.log");

		writeFileSync(held, "out\n");
		const fd = openSync(held, "r");

		try {
			const files = scanLsofOpenFiles(dir);
			const reason = openFileReason(files, held, statSync(held)) ?? "";

			if (files.failure === undefined) assert.equal(reason, `the process ${process.pid} still has ${held} open`);
			else assert.match(reason, /cannot be proven that no process has/);
		} finally {
			closeSync(fd);
		}

		assert.equal(scanLsofOpenFiles(join(dir, "missing")).failure?.includes("could not be opened"), true);
	});
});

void describe("a holder that cannot be read safely keeps its folder (round 3 F11)", () => {
	void it("treats a holder that is a symbolic link or a folder as unreadable, never as absent", async () => {
		const root = privateRoot();
		const linked = topFolder(root, fakeBirth());
		const folded = topFolder(root, fakeBirth());
		const target = join(createTestDir(), "gone-holder.json");

		writeFileSync(target, JSON.stringify(holder(fakeBirth(), { group: fakeBirth() })));
		writeFileSync(join(linked, "j-0001.log"), "out\n");
		symlinkSync(target, join(linked, "j-0001.holder.json"));
		mkdirSync(join(folded, "builder", "j-0002.holder.json"), { recursive: true });
		writeFileSync(join(folded, "builder", "j-0002.log"), "out\n");

		assert.deepEqual(await sweepJobLogFolders(probes()), []);
		assert.ok(existsSync(join(linked, "j-0001.log")));
		assert.ok(existsSync(join(folded, "builder", "j-0002.log")));
	});
});

function claimed(root: string, folder: string, claimer: Birth) {
	const path = join(root, `.deleting-${claimer.pid}-${basename(folder)}-0badc0de`);

	renameSync(folder, path);

	return path;
}

void describe("a claim cut short is recovered (round 3 F12)", () => {
	void it("puts a crashed claim with a live job back under its name", async () => {
		const root = privateRoot();
		const folder = topFolder(root, fakeBirth());
		const job = fakeBirth();
		const log = startLog(join(folder, "builder"), fakeBirth(), { group: job });
		const hidden = claimed(root, folder, fakeBirth());
		const kept: string[] = [];

		const removed = await sweepJobLogFolders({
			...probes(job),
			onKept: (path, reason) => kept.push(`${path}: ${reason}`),
		});

		assert.deepEqual(removed, []);
		assert.ok(existsSync(log), "the live job's log is back at its path");
		assert.equal(existsSync(hidden), false);
		assert.match(kept.join("\n"), /it is back as/);
	});

	void it("leaves a claim whose claimer still runs, and removes a crashed one that nothing holds", async () => {
		const root = privateRoot();
		const claimer = fakeBirth();
		const inProgress = claimed(root, topFolder(root, fakeBirth()), claimer);
		const crashed = claimed(root, topFolder(root, fakeBirth()), fakeBirth());

		assert.deepEqual(await sweepJobLogFolders(probes(claimer)), [crashed]);
		assert.ok(existsSync(inProgress));
	});

	void it("keeps and reports a crashed claim with a live job whose name is taken again", async () => {
		const root = privateRoot();
		const folder = topFolder(root, fakeBirth());
		const job = fakeBirth();

		startLog(folder, fakeBirth(), { group: job });
		const hidden = claimed(root, folder, fakeBirth());

		mkdirSync(folder, { mode: 0o700 });
		writeFileSync(join(folder, "other"), "x");
		const kept: string[] = [];

		await sweepJobLogFolders({
			...probes(job),
			onKept: (path, reason) => kept.push(`${path}: ${reason}`),
		});

		assert.ok(existsSync(hidden));
		assert.match(kept.join("\n"), /could not be put back/);
	});
});

void describe("a subagent that outlives its top-level folder (round 3 F13)", () => {
	void it("forwards a folder of its own to its subagents, never its removed top-level folder", async () => {
		const root = privateRoot();
		const top = ensureSessionJobLogFolder(SESSION, recordsDir());

		assert.equal((await removeSessionJobLogFolder(probes())).kind, "removed");
		noteJobLogSession("child-session-id", recordsDir());
		const env = { [PI_SUBAGENT_JOB_LOG_DIR]: top, PI_SUBAGENT_SESSION: "/s/builder.jsonl", PI_JOB_LOG_TEMP_ROOT: root };
		const forwarded = launchJobLog(env).folder;

		assert.notEqual(forwarded, top);
		assert.equal(dirname(forwarded), root);
		assert.ok(existsSync(join(forwarded, CREATOR_HOLDER)), "the forwarded folder exists with its holder");
	});

	void it("starts its job in a folder of its own when the top-level folder goes between the choice and the start", () => {
		const root = privateRoot();
		const top = topFolder(root, fakeBirth());
		const env = { [PI_SUBAGENT_JOB_LOG_DIR]: top, PI_SUBAGENT_SESSION: "/s/builder.jsonl", PI_JOB_LOG_TEMP_ROOT: root };
		const chosen: string[] = [];

		const created = startInJobLogFolder(
			"child-session-id",
			recordsDir(),
			(folder) => {
				chosen.push(folder);

				if (chosen.length === 1) rmSync(top, { recursive: true });

				return createLog((id) => join(folder, `${id}.log`), holder(fakeBirth()));
			},
			env,
		);

		closeSync(created.fd);
		assert.equal(chosen[0], join(top, "builder"));
		assert.equal(dirname(dirname(created.logPath)), root);
		assert.notEqual(dirname(created.logPath), top);
		assert.ok(existsSync(created.logPath));
	});
});
