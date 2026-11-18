import { mock } from "node:test";
import {
	createProcessGroupInspector,
	PS_IDENTITY_ARGS,
	type ProcessProbe,
	readOwnProcessGroup,
	readProcessGroup,
	readProcessRows,
	readProcessStart,
	readProcessTableWithPs,
	rememberProcessFact,
	START_TIME_TOLERANCE_MS,
	startedNear,
} from "../process-group-liveness.ts";
import { killFixtureGroups, startSleeperGroup } from "../../../test/support/process-fixtures.ts";
import {
	after,
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	readFileSync,
	rmSync,
	writeExecutable,
} from "../../../test/support/index.ts";

const GROUP = 4242;

/** Linux procps output for `ps -A -o pgid= -o stat=`. */
const LINUX_ZOMBIE_ONLY = "    1 Ss\n 4242 Z\n 4242 Zl\n 9000 Ssl\n";

/** macOS/BSD output has wider right-aligned columns and `+` foreground flags. */
const MACOS_ZOMBIE_ONLY = "    0 Ss\n    1 Ss\n 4242 Z+\n 9000 S+\n";

const MACOS_MIXED = "    0 Ss\n 4242 Z+\n 4242 R+\n 9000 S+\n";

function errorWithCode(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function probeFor(
	platform: NodeJS.Platform,
	kill: (pid: number, signal: NodeJS.Signals | number) => true = () => true,
): ProcessProbe {
	return { platform, kill };
}

function recordingReader(responses: Array<string | Error>) {
	const calls: Array<readonly string[]> = [];

	const reader = (args: readonly string[]): Promise<string> => {
		calls.push(args);
		const response = responses[Math.min(calls.length - 1, responses.length - 1)];

		return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
	};

	return { calls, reader };
}

void describe("process group liveness", () => {
	afterEach(() => {
		mock.timers.reset();
	});

	void it("treats a group the kernel no longer knows as gone without running ps", async () => {
		const { calls, reader } = recordingReader([LINUX_ZOMBIE_ONLY]);

		const inspector = createProcessGroupInspector({
			processProbe: probeFor("linux", () => {
				throw errorWithCode("ESRCH");
			}),
			readProcessTable: reader,
		});

		assert.equal(inspector.groupExists(GROUP), false);
		assert.equal(await inspector.mayHaveLiveMembers(GROUP), false);
		assert.deepEqual(calls, []);
	});

	void it("keeps a group the kernel refuses to inspect as existing", async () => {
		const { reader } = recordingReader([LINUX_ZOMBIE_ONLY]);

		const inspector = createProcessGroupInspector({
			processProbe: probeFor("linux", () => {
				throw errorWithCode("EPERM");
			}),
			readProcessTable: reader,
		});

		assert.equal(inspector.groupExists(GROUP), true);
	});

	void it("probes the pid itself on Windows, where groups have no negative pid", () => {
		const probed: number[] = [];

		const inspector = createProcessGroupInspector({
			processProbe: probeFor("win32", (pid) => {
				probed.push(pid);

				return true;
			}),
		});

		inspector.groupExists(GROUP);
		assert.deepEqual(probed, [GROUP]);
	});

	for (const [label, platform, table, expectedLive] of [
		["a Linux zombie-only group", "linux", LINUX_ZOMBIE_ONLY, false],
		["a macOS zombie-only group", "darwin", MACOS_ZOMBIE_ONLY, false],
		["a macOS group with a live and a zombie member", "darwin", MACOS_MIXED, true],
		["a Linux group with one live member", "linux", "4242 Ssl\n", true],
	] as const) {
		void it(`classifies ${label} from one portable ps listing`, async () => {
			const { calls, reader } = recordingReader([table]);
			const inspector = createProcessGroupInspector({ processProbe: probeFor(platform), readProcessTable: reader });

			assert.equal(await inspector.mayHaveLiveMembers(GROUP), expectedLive);
			assert.deepEqual(calls, [["-A", "-o", "pgid=", "-o", "stat="]]);
		});
	}

	for (const [label, response] of [
		["is missing", errorWithCode("ENOENT")],
		["fails", errorWithCode("ETIMEDOUT")],
		["prints a row it cannot parse", "4242 Z\nUSER PID\n"],
		["prints a stat-less row", "4242\n"],
		["lists no member of a group the kernel reports", "    1 Ss\n 9000 S\n"],
		["prints nothing", ""],
	] as const) {
		void it(`stays conservative when ps ${label}`, async () => {
			const { reader } = recordingReader([response]);
			const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

			assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
		});
	}

	void it("never runs ps on a platform where its output is unknown", async () => {
		const { calls, reader } = recordingReader([LINUX_ZOMBIE_ONLY]);
		const inspector = createProcessGroupInspector({ processProbe: probeFor("win32"), readProcessTable: reader });

		assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
		assert.deepEqual(calls, []);
	});

	void it("stops asking once ps is known to be missing", async () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000 });
		const { calls, reader } = recordingReader([errorWithCode("ENOENT")]);
		const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

		await inspector.mayHaveLiveMembers(GROUP);
		mock.timers.tick(10_000);
		await inspector.mayHaveLiveMembers(GROUP);

		assert.equal(calls.length, 1);
	});

	void it("shares one scan between concurrent checks and reuses it briefly", async () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000 });
		const { calls, reader } = recordingReader(["4242 S\n"]);
		const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

		const concurrent = await Promise.all([inspector.mayHaveLiveMembers(GROUP), inspector.mayHaveLiveMembers(GROUP)]);
		assert.deepEqual(concurrent, [true, true]);
		assert.equal(calls.length, 1);

		mock.timers.tick(100);
		await inspector.mayHaveLiveMembers(GROUP);
		assert.equal(calls.length, 1, "a scan younger than the refresh interval is reused");

		mock.timers.tick(200);
		await inspector.mayHaveLiveMembers(GROUP);
		assert.equal(calls.length, 2, "an older live answer is scanned again");
	});

	void it("notices a live group turn into zombies, and keeps that answer", async () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000 });
		const { calls, reader } = recordingReader(["4242 S\n", "4242 Z\n", "4242 S\n"]);
		const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

		assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
		mock.timers.tick(300);
		assert.equal(await inspector.mayHaveLiveMembers(GROUP), false);
		mock.timers.tick(10_000);
		assert.equal(await inspector.mayHaveLiveMembers(GROUP), false, "a zombie cannot run again");
		assert.equal(calls.length, 2);
	});

	void it("reports gone when the group vanishes between two checks", async () => {
		let exists = true;
		const { reader } = recordingReader(["4242 S\n"]);

		const inspector = createProcessGroupInspector({
			processProbe: probeFor("linux", () => {
				if (!exists) throw errorWithCode("ESRCH");

				return true;
			}),
			readProcessTable: reader,
		});

		assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
		exists = false;
		assert.equal(await inspector.mayHaveLiveMembers(GROUP), false);
	});

	void it("knows a group stopped without waiting for ps", async () => {
		const { calls, reader } = recordingReader(["4242 Z\n"]);
		let exists = true;

		const inspector = createProcessGroupInspector({
			processProbe: probeFor("linux", () => {
				if (!exists) throw errorWithCode("ESRCH");

				return true;
			}),
			readProcessTable: reader,
		});

		assert.equal(inspector.knownStopped(GROUP), false, "a group no scan has examined is not proven stopped");
		assert.deepEqual(calls, []);
		await inspector.mayHaveLiveMembers(GROUP);
		assert.equal(inspector.knownStopped(GROUP), true, "a scanned zombie-only group is stopped");
		exists = false;
		assert.equal(inspector.knownStopped(GROUP), true, "a group the kernel no longer reports is stopped");
	});

	void it("does not call a live or unconfirmed group stopped", async () => {
		for (const response of ["4242 S\n", errorWithCode("ENOENT")]) {
			const { reader } = recordingReader([response]);
			const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each inspector is independent and short.
			await inspector.mayHaveLiveMembers(GROUP);
			assert.equal(inspector.knownStopped(GROUP), false);
		}
	});

	void it("does not count a live member of a group whose id only starts with the same digits", async () => {
		const { reader } = recordingReader(["42420 S\n 4242 Z\n"]);
		const inspector = createProcessGroupInspector({ processProbe: probeFor("linux"), readProcessTable: reader });

		assert.equal(await inspector.mayHaveLiveMembers(GROUP), false);
	});
});

/** An inspector on the default table reader, which runs the system `ps`. */
function realReaderInspector() {
	return createProcessGroupInspector({ processProbe: probeFor("linux") });
}

void describe("the process group of one process", () => {
	void it("reads the bare number ps prints for one pid, with its padding", async () => {
		const { calls, reader } = recordingReader([" 4242\n"]);

		assert.equal(await readProcessGroup(77, reader), GROUP);
		assert.deepEqual(calls, [["-o", "pgid=", "-p", "77"]]);
	});

	for (const output of ["", "\n", "abc\n", "4242 9000\n", "0\n", "-5\n", "42.5\n", "PGID\n4242\n"]) {
		void it(`rejects ps output that is not one process group id: ${JSON.stringify(output)}`, async () => {
			const { reader } = recordingReader([output]);

			await assert.rejects(readProcessGroup(77, reader), /ps -o pgid= -p 77 printed .*not a process group id/);
		});
	}

	void it("rejects when ps cannot run", async () => {
		const { reader } = recordingReader([errorWithCode("ENOENT")]);

		await assert.rejects(readProcessGroup(77, reader), /ENOENT/);
	});

	void it("reads again after a failed read, then keeps the first answer", async () => {
		const { calls, reader } = recordingReader([errorWithCode("EAGAIN"), " 4242\n", " 9000\n"]);
		const read = rememberProcessFact(() => readProcessGroup(77, reader));

		await assert.rejects(read(), /EAGAIN/);
		assert.equal(await read(), GROUP, "a failed read is not remembered");
		assert.equal(await read(), GROUP, "a successful read is");
		assert.equal(calls.length, 2);
	});

	void it("shares one read between concurrent callers", async () => {
		const { calls, reader } = recordingReader([" 4242\n"]);
		const read = rememberProcessFact(() => readProcessGroup(77, reader));

		assert.deepEqual(await Promise.all([read(), read()]), [GROUP, GROUP]);
		assert.equal(calls.length, 1);
	});
});

/**
 * The default table reader runs the system `ps`. A `ps` found first on PATH is
 * the external boundary: the production reader and its `execFile` call stay real.
 */
void describe("process group liveness with the system ps reader", () => {
	const savedPath = process.env.PATH;

	afterEach(() => {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
	});

	/** Puts a `ps` that runs `body` first on PATH and returns where it logs its arguments. */
	function installPs(body: string) {
		const dir = createTestDir();
		const argsFile = `${dir}/ps-args.log`;
		writeExecutable(dir, "ps", `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argsFile}'\n${body}\n`);
		process.env.PATH = `${dir}:${savedPath ?? ""}`;

		return { dir, argsFile };
	}

	void it("reads the portable listing from ps and proves a zombie-only group stopped", async () => {
		const { dir, argsFile } = installPs(`printf '    1 Ss\\n 4242 Z\\n 4242 Zl\\n'`);

		try {
			const inspector = realReaderInspector();

			assert.equal(await inspector.mayHaveLiveMembers(GROUP), false);
			assert.equal(readFileSync(argsFile, "utf8"), "-A -o pgid= -o stat=\n");
			assert.equal(inspector.knownStopped(GROUP), true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reads a process table far larger than a few bytes", async () => {
		const { dir } = installPs(
			`i=0; while [ $i -lt 2000 ]; do printf '%5d S\\n' $((i + 1)); i=$((i + 1)); done; printf ' 4242 Z\\n'`,
		);

		try {
			assert.equal(await realReaderInspector().mayHaveLiveMembers(GROUP), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("stays conservative when ps exits with an error", async () => {
		const { dir } = installPs(`printf ' 4242 Z\\n'\nexit 3`);

		try {
			const inspector = realReaderInspector();

			assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
			assert.equal(inspector.knownStopped(GROUP), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("stays conservative when no ps exists on PATH", async () => {
		const dir = createTestDir();
		process.env.PATH = dir;

		try {
			const inspector = realReaderInspector();

			assert.equal(await inspector.mayHaveLiveMembers(GROUP), true);
			assert.equal(inspector.knownStopped(GROUP), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

void describe("process group of one process", () => {
	after(killFixtureGroups);

	void it("reads the group of a process that leads its own group from the real ps", async () => {
		const sleeper = startSleeperGroup();

		assert.equal(await readProcessGroup(sleeper.pid), sleeper.pgid);
	});

	void it("reads this process's group once and keeps the answer", async () => {
		const first = readOwnProcessGroup();

		assert.equal(readOwnProcessGroup(), first, "one read per process");
		assert.equal(await first, await readProcessGroup(process.pid));
	});

	void it("asks ps for one process and fails naming what it printed when that is not a process group", async () => {
		for (const printed of ["", "   \n", "abc\n", "0\n", "12 34\n"]) {
			const calls: Array<readonly string[]> = [];

			const reader = (args: readonly string[]): Promise<string> => {
				calls.push(args);

				return Promise.resolve(printed);
			};

			// oxlint-disable-next-line eslint/no-await-in-loop -- Each output is one independent case.
			await assert.rejects(readProcessGroup(4242, reader), (error: Error) => {
				assert.ok(error.message.includes(`ps -o pgid= -p 4242 printed "${printed.trim()}"`), error.message);

				return true;
			});
			assert.deepEqual(calls, [["-o", "pgid=", "-p", "4242"]]);
		}
	});
});

void describe("process identity rows", () => {
	void it("reads pid, group, elapsed time and state from one portable listing", () => {
		const table = [
			"      1       1  8-12:54:30 Ss",
			"   4242    4242       05:07 S+",
			"   4243    4242    01:02:03 Z",
			"   9000    8999       00:00 R",
		].join("\n");

		assert.deepEqual(readProcessRows(`${table}\n`), [
			{ pid: 1, pgid: 1, elapsedSeconds: 8 * 86400 + 12 * 3600 + 54 * 60 + 30, stat: "Ss" },
			{ pid: 4242, pgid: 4242, elapsedSeconds: 5 * 60 + 7, stat: "S+" },
			{ pid: 4243, pgid: 4242, elapsedSeconds: 3600 + 2 * 60 + 3, stat: "Z" },
			{ pid: 9000, pgid: 8999, elapsedSeconds: 0, stat: "R" },
		]);
	});

	void it("reads no rows from a listing with a row it does not understand", () => {
		assert.equal(readProcessRows("   4242    4242       05:07 S+\n   4243  ??    01:02:03 Z\n"), undefined);
		assert.equal(
			readProcessRows("   4242    4242       5:7 S+\n"),
			undefined,
			"an elapsed time needs two digits per field",
		);
		assert.deepEqual(readProcessRows(""), []);
	});

	void it("matches a row to a recorded birth within the tolerance, in either direction", () => {
		const now = 1_000_000_000_000;
		const row = { pid: 4242, pgid: 4242, elapsedSeconds: 100, stat: "S" };

		assert.equal(startedNear(row, now - 100_000, now), true);
		assert.equal(startedNear(row, now - 100_000 + START_TIME_TOLERANCE_MS, now), true);
		assert.equal(startedNear(row, now - 100_000 - START_TIME_TOLERANCE_MS, now), true);
		assert.equal(startedNear(row, now - 100_000 + START_TIME_TOLERANCE_MS + 1, now), false);
		assert.equal(startedNear(row, now - 200_000, now), false, "a reused pid started at another time");
	});

	void it("reads a process's start from its elapsed time, as the sweep will compute it, and rejects what is not one", async () => {
		const now = Date.now();
		const calls: Array<readonly string[]> = [];

		const reader = (args: readonly string[]): Promise<string> => {
			calls.push(args);

			return Promise.resolve("      05:07\n");
		};

		const startedAt = await readProcessStart(4242, reader);

		assert.deepEqual(calls, [["-o", "etime=", "-p", "4242"]]);
		assert.ok(Math.abs(now - (5 * 60 + 7) * 1000 - startedAt) < 1000, String(startedAt));
		await assert.rejects(
			readProcessStart(4242, () => Promise.resolve("")),
			/ps -o etime= -p 4242 printed "", not an elapsed time/,
		);
		await assert.rejects(
			readProcessStart(4242, () => Promise.resolve("abc\n")),
			/printed "abc"/,
		);
	});

	void it("reads this process's start from the same clock as the identity rows, afresh each time", async () => {
		const first = readProcessStart(process.pid);

		assert.notEqual(
			readProcessStart(process.pid),
			first,
			"a projection onto the wall clock of the moment is never kept",
		);
		const rows = readProcessRows(await readProcessTableWithPs(PS_IDENTITY_ARGS));
		const own = rows?.find((row) => row.pid === process.pid);

		assert.ok(own);
		assert.equal(startedNear(own, await first, Date.now()), true);
	});

	void it("lists the identity rows from the real ps, including this process", async () => {
		const rows = readProcessRows(await readProcessTableWithPs(PS_IDENTITY_ARGS));

		assert.ok(rows, "the real listing is readable");
		const own = rows.find((row) => row.pid === process.pid);

		assert.ok(own, "this process is listed");
		assert.ok(!own.stat.startsWith("Z"));
		assert.equal(startedNear(own, Date.now() - process.uptime() * 1000, Date.now()), true);
	});
});
