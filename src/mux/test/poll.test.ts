import fs from "node:fs";
import { spawn } from "node:child_process";
import { EventEmitter, getEventListeners, once } from "node:events";
import { join } from "node:path";
import { pollForExit, readDoneSentinel } from "../poll.ts";
import { consumeSubagentExitSignal } from "../../session/exit-sidecar.ts";
import { mock } from "node:test";
import { assert, createTestDir, describe, existsSync, it, rmSync, writeFileSync } from "../../../test/support/index.ts";
import { useOnlyFakeHerdrCore } from "../../../test/support/herdr-core-fake.ts";

function configureFakeHerdrCore(dir: string, screen = "__SUBAGENT_DONE_0__\n") {
	const screenFile = join(dir, "screen.txt");
	writeFileSync(screenFile, screen);
	useOnlyFakeHerdrCore(dir);
	process.env.FAKE_HC_SCREEN = screenFile;
}

type PollOptions = Parameters<typeof pollForExit>[2];

function pollRecords(
	surface: string,
	signal: AbortSignal,
	{ sessionFile, ...options }: Omit<PollOptions, "readOutcome"> & { sessionFile?: string },
) {
	return pollForExit(surface, signal, {
		...options,
		readOutcome: () =>
			(sessionFile ? consumeSubagentExitSignal(sessionFile) : null) ??
			(options.doneSentinelFile ? readDoneSentinel(options.doneSentinelFile) : null),
	});
}

void describe("pollForExit", () => {
	void it("does not fail when the PID marker is removed between existence check and read", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		const processIdFile = `${doneSentinelFile}.pid`;
		configureFakeHerdrCore(dir);
		writeFileSync(processIdFile, `${process.pid}\n`);

		let removed = false;

		const fileExists = (path: string) => {
			const exists = existsSync(path);

			if (!removed && exists && path === processIdFile) {
				removed = true;
				rmSync(processIdFile, { force: true });
			}

			return exists;
		};

		try {
			const result = await pollRecords("surface:pid-removal-race", new AbortController().signal, {
				interval: 10,
				doneSentinelFile,
				probes: { fileExists },
			});

			assert.equal(removed, true, "the marker vanished between the check and the read");
			assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("does not treat a normal launcher unlink after PID read as abrupt death", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		const processIdFile = `${doneSentinelFile}.pid`;
		const pid = 42_424_242;
		configureFakeHerdrCore(dir);
		writeFileSync(processIdFile, `${pid}\n`);

		const kill = mock.fn((candidatePid: number) => {
			assert.equal(candidatePid, pid);
			rmSync(processIdFile, { force: true });
			throw Object.assign(new Error("No such process"), { code: "ESRCH" });
		});

		try {
			const result = await pollRecords("surface:pid-exit-race", new AbortController().signal, {
				interval: 10,
				doneSentinelFile,
				probes: { kill },
			});

			assert.equal(kill.mock.callCount(), 1);
			assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("reports a child process that died without publishing a completion signal", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		configureFakeHerdrCore(dir, "clean pane output\n");

		const child = spawn(process.execPath, ["-e", "process.exit(23)"]);
		await once(child, "exit");
		writeFileSync(`${doneSentinelFile}.pid`, `${child.pid}\n`);
		const controller = new AbortController();

		try {
			const result = await pollRecords("surface:dead-child", controller.signal, {
				interval: 10,
				doneSentinelFile,
				onTick: () => controller.abort(),
			});

			assert.deepEqual(result, {
				reason: "error",
				exitCode: 1,
				errorMessage: "Interactive child process exited without a completion signal.",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("looks once per interval until the sentinel appears, then removes its abort listener", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		configureFakeHerdrCore(dir, "clean pane output\n");
		const controller = new AbortController();
		const poll = new EventEmitter();
		let looks = 0;

		const polling = pollForExit("surface:long-wait", controller.signal, {
			interval: 60,
			readOutcome: () => {
				looks += 1;

				return readDoneSentinel(doneSentinelFile);
			},
			onTick: () => poll.emit("waiting"),
		});

		for (const look of [1, 2]) {
			// oxlint-disable-next-line no-await-in-loop -- each look follows the wait of the look before it
			await once(poll, "waiting");
			t.mock.timers.tick(59);
			// oxlint-disable-next-line no-await-in-loop -- lets a look that came too early run before it is counted
			await new Promise((done) => setImmediate(done));
			assert.equal(looks, look, "no look before the interval is over");

			if (look === 2) writeFileSync(doneSentinelFile, "__SUBAGENT_DONE_5__\n");
			t.mock.timers.tick(1);
		}

		assert.deepEqual(await polling, { reason: "sentinel", exitCode: 5 });
		assert.equal(looks, 3);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});

	void it("keeps polling through reads that fail while the terminal is still there", async () => {
		const dir = createTestDir();
		configureFakeHerdrCore(dir);
		process.env.FAKE_HC_READ_FAILURES = "2";

		try {
			const result = await pollRecords("surface:transient-read", new AbortController().signal, { interval: 10 });

			assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("fails at once when the read says the terminal is gone", async () => {
		const dir = createTestDir();
		const log = join(dir, "herdr-core.log");
		configureFakeHerdrCore(dir);
		process.env.FAKE_HC_READ_EXIT = "3";

		try {
			await assert.rejects(
				pollRecords("surface:gone", new AbortController().signal, { interval: 10 }),
				/Failed to read subagent surface/,
			);
			assert.equal(fs.readFileSync(log, "utf8").match(/^read /gm)?.length, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("fails after three reads in a row fail", async () => {
		const dir = createTestDir();
		const log = join(dir, "herdr-core.log");
		configureFakeHerdrCore(dir);
		process.env.FAKE_HC_READ_EXIT = "1";

		try {
			await assert.rejects(
				pollRecords("surface:unreadable", new AbortController().signal, { interval: 10 }),
				/Failed to read subagent surface/,
			);
			assert.equal(fs.readFileSync(log, "utf8").match(/^read /gm)?.length, 3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("ends an interval wait at the abort, without the interval passing, and leaves no abort listener", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		configureFakeHerdrCore(createTestDir(), "");
		const controller = new AbortController();

		await assert.rejects(
			pollRecords("surface:abort-wait", controller.signal, {
				interval: 30_000,
				onTick: () => setImmediate(() => controller.abort()),
			}),
			/Aborted/,
		);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});

	void it("rejects without ticking when the watch is aborted while a screen read is in flight", async () => {
		const dir = createTestDir();
		configureFakeHerdrCore(dir, "still running\n");
		const hold = join(dir, "read-hold");
		process.env.FAKE_HC_READ_HOLD = hold;
		const controller = new AbortController();
		let ticks = 0;

		try {
			const polling = pollRecords("surface:aborted-read", controller.signal, {
				interval: 30_000,
				onTick: () => {
					ticks += 1;
				},
			});

			const settled = polling.then(
				() => "resolved",
				(error: Error) => error.message,
			);

			const deadline = Date.now() + 10_000;

			while (!existsSync(`${hold}.reading`) && Date.now() < deadline) {
				// oxlint-disable-next-line no-await-in-loop -- waits for the fake read to start.
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			assert.ok(existsSync(`${hold}.reading`), "the screen read started");
			controller.abort();
			writeFileSync(`${hold}.release`, "");

			assert.match(await settled, /Aborted while waiting for subagent to finish/);
			assert.equal(ticks, 0, "no deadline tick after the watch ended");
		} finally {
			delete process.env.FAKE_HC_READ_HOLD;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("rejects an already aborted signal before reading anything", async () => {
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(
			pollRecords("surface:pre-aborted", controller.signal, { interval: 10 }),
			/Aborted while waiting for subagent to finish/,
		);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});

	void it("keeps supervising a live process marker", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		configureFakeHerdrCore(dir);
		writeFileSync(`${doneSentinelFile}.pid`, `${process.pid}\n`);

		try {
			const result = await pollRecords("surface:live-child", new AbortController().signal, {
				interval: 10,
				doneSentinelFile,
			});

			assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const probe of [
		{ name: "EPERM", error: () => Object.assign(new Error("permission denied"), { code: "EPERM" }) },
		{ name: "an unknown error", error: () => new Error("liveness probe unavailable") },
	]) {
		void it(`keeps supervising when the process probe returns ${probe.name}`, async () => {
			const dir = createTestDir();
			const doneSentinelFile = join(dir, "done.txt");
			const pid = 42_424_243;
			configureFakeHerdrCore(dir);
			writeFileSync(`${doneSentinelFile}.pid`, `${pid}\n`);

			const kill = mock.fn((candidatePid: number) => {
				assert.equal(candidatePid, pid);
				throw probe.error();
			});

			try {
				const result = await pollRecords(`surface:probe-${probe.name}`, new AbortController().signal, {
					interval: 10,
					doneSentinelFile,
					probes: { kill },
				});

				assert.equal(kill.mock.callCount(), 1);
				assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	void it("keeps the session exit sidecar ahead of sentinel and PID signals", async () => {
		const dir = createTestDir();
		const sessionFile = join(dir, "child.jsonl");
		const doneSentinelFile = join(dir, "done.txt");
		writeFileSync(sessionFile, "");
		writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "done" }));
		writeFileSync(doneSentinelFile, "__SUBAGENT_DONE_7__\n");
		writeFileSync(`${doneSentinelFile}.pid`, "42424244\n");

		try {
			const result = await pollRecords("surface:sidecar-priority", new AbortController().signal, {
				interval: 10,
				sessionFile,
				doneSentinelFile,
			});

			assert.deepEqual(result, { reason: "done", exitCode: 0 });
			assert.equal(existsSync(`${sessionFile}.exit`), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("keeps the done sentinel ahead of a dead PID marker", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		writeFileSync(doneSentinelFile, "__SUBAGENT_DONE_7__\n");
		writeFileSync(`${doneSentinelFile}.pid`, "42424245\n");

		try {
			const result = await pollRecords("surface:sentinel-priority", new AbortController().signal, {
				interval: 10,
				doneSentinelFile,
			});

			assert.deepEqual(result, { reason: "sentinel", exitCode: 7 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
