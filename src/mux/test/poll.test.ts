import fs from "node:fs";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { join } from "node:path";
import { pollForExit, readDoneSentinel } from "../poll.ts";
import { consumeSubagentExitSignal } from "../../session/exit-sidecar.ts";
import type { JsonObject } from "../../session/session-json.ts";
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

		const probeProcess = mock.fn((candidatePid: number) => {
			assert.equal(candidatePid, pid);
			rmSync(processIdFile, { force: true });
			throw Object.assign(new Error("No such process"), { code: "ESRCH" });
		});

		try {
			const result = await pollRecords("surface:pid-exit-race", new AbortController().signal, {
				interval: 10,
				doneSentinelFile,
				probes: { probeProcess },
			});

			assert.equal(probeProcess.mock.callCount(), 1);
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
		const abortTimer = setTimeout(() => controller.abort(), 250);

		try {
			const result = await pollRecords("surface:dead-child", controller.signal, {
				interval: 10,
				doneSentinelFile,
			});

			assert.deepEqual(result, {
				reason: "error",
				exitCode: 1,
				errorMessage: "Interactive child process exited without a completion signal.",
			});
		} finally {
			clearTimeout(abortTimer);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	void it("keeps polling at the configured interval until the sentinel appears, then removes its abort listener", async () => {
		const dir = createTestDir();
		const doneSentinelFile = join(dir, "done.txt");
		configureFakeHerdrCore(dir, "clean pane output\n");
		const controller = new AbortController();
		const tickTimes: number[] = [];

		try {
			const result = await pollRecords("surface:long-wait", controller.signal, {
				interval: 60,
				doneSentinelFile,
				onTick: () => {
					tickTimes.push(Date.now());

					if (tickTimes.length === 3) writeFileSync(doneSentinelFile, "__SUBAGENT_DONE_5__\n");
				},
			});

			assert.deepEqual(result, { reason: "sentinel", exitCode: 5 });
			assert.ok(tickTimes.length >= 3, `expected several ticks, saw ${tickTimes.length}`);

			for (let i = 1; i < tickTimes.length; i++) {
				assert.ok(tickTimes[i] - tickTimes[i - 1] >= 55, `ticks ${i - 1}->${i} were closer than the interval`);
			}

			assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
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

	void it("aborts immediately during the interval wait and leaves no abort listener", async () => {
		const dir = createTestDir();
		configureFakeHerdrCore(dir, "");
		const controller = new AbortController();
		const abortTimer = setTimeout(() => controller.abort(), 50);
		const started = Date.now();

		try {
			await assert.rejects(pollRecords("surface:abort-wait", controller.signal, { interval: 30_000 }), /Aborted/);
			assert.ok(Date.now() - started < 5000, "abort must not wait out the 30s interval");
			assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		} finally {
			clearTimeout(abortTimer);
			rmSync(dir, { recursive: true, force: true });
		}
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

			const probeProcess = mock.fn((candidatePid: number) => {
				assert.equal(candidatePid, pid);
				throw probe.error();
			});

			try {
				const result = await pollRecords(`surface:probe-${probe.name}`, new AbortController().signal, {
					interval: 10,
					doneSentinelFile,
					probes: { probeProcess },
				});

				assert.equal(probeProcess.mock.callCount(), 1);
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

function consume(text: string) {
	const dir = createTestDir();

	try {
		const sessionFile = join(dir, "child.jsonl");
		const exitFile = `${sessionFile}.exit`;
		writeFileSync(exitFile, text);

		return { result: consumeSubagentExitSignal(sessionFile), consumed: !existsSync(exitFile) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function decode(payload: JsonObject) {
	const { result, consumed } = consume(JSON.stringify(payload));
	assert.equal(consumed, true);
	assert.ok(result, "expected a decoded exit signal");

	return result;
}

const ROOT_IGNORES_FOLDER_MODES = process.getuid?.() === 0 && "root ignores folder permissions";

void describe("consumeSubagentExitSignal cleanup", () => {
	void it(
		"returns a readable verdict and throws nothing when removing the record fails",
		{ skip: ROOT_IGNORES_FOLDER_MODES },
		(t) => {
			const dir = createTestDir();
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "recorded error" }));
			const reported = t.mock.method(console, "error");
			fs.chmodSync(dir, 0o500);

			try {
				assert.deepEqual(consumeSubagentExitSignal(sessionFile), {
					reason: "error",
					exitCode: 1,
					errorMessage: "recorded error",
				});
				assert.equal(reported.mock.callCount(), 1, "the failed removal is reported");
			} finally {
				fs.chmodSync(dir, 0o700);
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

void describe("consumeSubagentExitSignal decoding", () => {
	void it("carries the context-pressure completion reason to the parent", () => {
		assert.deepEqual(decode({ type: "done", completionReason: "context-pressure" }), {
			reason: "done",
			exitCode: 0,
			completionReason: "context-pressure",
		});
	});

	void it("does not invent a completion reason", () => {
		const decoded = decode({ type: "done", outputTokens: 4 });
		assert.equal("completionReason" in decoded, false);
		assert.equal(decode({ type: "done", completionReason: "bogus" }).completionReason, undefined);
	});

	void it("decodes ping payloads", () => {
		assert.deepEqual(
			decode({
				type: "ping",
				name: "Worker",
				message: "need help",
			}),
			{
				reason: "ping",
				exitCode: 0,
				ping: { name: "Worker", message: "need help" },
			},
		);
	});

	void it("decodes error payloads with non-zero exit code and errorMessage", () => {
		assert.deepEqual(
			decode({
				type: "error",
				errorMessage: "Anthropic 529 Overloaded after 3 retries",
				stopReason: "error",
			}),
			{
				reason: "error",
				exitCode: 1,
				errorMessage: "Anthropic 529 Overloaded after 3 retries",
			},
		);
	});

	void it("falls back when error payload has no errorMessage", () => {
		const result = decode({ type: "error" });
		assert.equal(result.reason, "error");
		assert.equal(result.exitCode, 1);
		assert.match(result.errorMessage ?? "", /no errorMessage/);
	});

	void it("treats unknown payload shapes as done", () => {
		assert.deepEqual(decode({}), { reason: "done", exitCode: 0 });
	});

	void it("threads outputTokens through done payloads", () => {
		assert.deepEqual(decode({ type: "done", outputTokens: 42 }), {
			reason: "done",
			exitCode: 0,
			outputTokens: 42,
		});
	});

	void it("threads outputTokens through error payloads", () => {
		const result = decode({
			type: "error",
			errorMessage: "timeout",
			outputTokens: 17,
		});

		assert.equal(result.outputTokens, 17);
	});

	void it("falls back to defaults for ping fields that are not strings", () => {
		assert.deepEqual(decode({ type: "ping", name: 7, message: { text: "x" } }).ping, {
			name: "subagent",
			message: "",
		});
		assert.deepEqual(decode({ type: "ping", name: "", message: "" }).ping, { name: "", message: "" });
	});

	void it("falls back when the error message is blank or not a string", () => {
		for (const errorMessage of ["   ", 5, null]) {
			assert.match(decode({ type: "error", errorMessage }).errorMessage ?? "", /no errorMessage/);
		}
	});

	void it("ignores token counts that are not numbers", () => {
		assert.deepEqual(decode({ type: "done", outputTokens: "9", contextTokens: 5, contextWindow: "10" }), {
			reason: "done",
			exitCode: 0,
		});
	});

	void it("threads final context usage through done payloads", () => {
		assert.deepEqual(
			decode({
				type: "done",
				contextTokens: 145_000,
				contextWindow: 200_000,
			}),
			{
				reason: "done",
				exitCode: 0,
				contextTokens: 145_000,
				contextWindow: 200_000,
			},
		);
	});
});

void describe("consumeSubagentExitSignal payload shapes", () => {
	void it("reads an array payload as a done signal and consumes it", () => {
		assert.deepEqual(consume('[{"type":"error"}]'), { result: { reason: "done", exitCode: 0 }, consumed: true });
	});

	void it("leaves scalar, null and unparsable payloads unconsumed", () => {
		for (const text of ["null", "0", '"done"', "true", "{"]) {
			assert.deepEqual(consume(text), { result: null, consumed: false }, text);
		}
	});
});
