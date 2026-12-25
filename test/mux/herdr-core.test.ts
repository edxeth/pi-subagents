import {
	assert,
	createTestDir,
	describe,
	HERDR_CORE_APP_LABELS,
	herdrCoreCalls,
	it,
	join,
	writeExecutable,
	writeFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";
import {
	closeSurface,
	createSurface,
	isMuxAvailable,
	pollForExit,
	readScreenAsync,
	sendShellCommand,
} from "../support/project.ts";

function useFakeHerdrCore(options: { labels?: string } = {}) {
	const dir = createTestDir();
	const logFile = writeFakeHerdrCore(dir);
	const screenFile = join(dir, "screen.txt");
	writeFileSync(screenFile, "line 1\nline 2\n");
	delete process.env.TERM_PROGRAM;
	process.env.PATH = `${dir}:/usr/bin:/bin`;
	process.env.HC_TERMINAL_ID = "t1";
	process.env.FAKE_HC_LOG = logFile;
	process.env.FAKE_HC_SCREEN = screenFile;
	process.env.FAKE_HC_LABELS = options.labels ?? HERDR_CORE_APP_LABELS;
	delete process.env.FAKE_HC_KILL_EXIT;
	delete process.env.FAKE_HC_KILL_KIND;
	delete process.env.FAKE_HC_READ_EXIT;

	return { dir, logFile, screenFile };
}

const calls = herdrCoreCalls;

void describe("herdr-core mux backend", async () => {
	void describe("detection", async () => {
		void it("needs the herdr-core binary and a terminal id", async () => {
			const { dir } = useFakeHerdrCore();
			delete process.env.HC_TERMINAL_ID;
			assert.equal(isMuxAvailable(), false);

			process.env.HC_TERMINAL_ID = " ";
			assert.equal(isMuxAvailable(), false);

			process.env.HC_TERMINAL_ID = "t1";
			process.env.PATH = "/usr/bin:/bin";
			assert.equal(isMuxAvailable(), false);
			process.env.PATH = `${dir}:/usr/bin:/bin`;
			assert.equal(isMuxAvailable(), true);
		});
	});

	void describe("surfaces", async () => {
		void it("starts a named child terminal of the caller in the caller's Herdr app tab", async () => {
			const { logFile } = useFakeHerdrCore();
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";

			const surface = await createSurface("worker");

			assert.equal(surface, "t7");
			const log = calls(logFile);
			assert.equal(log[0], "get t1 --json");
			assert.match(
				log[1],
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6} --label pi-subagents\.child\.v1=1 --label herdr\.space=spa1 --label herdr\.tab=tb1$/,
			);
		});

		void it("lets a child outlive its parent only for parent-close-policy continue", async () => {
			const { logFile } = useFakeHerdrCore({ labels: '{"where":"t1"}' });

			await createSurface("kept", { parentClosePolicy: "continue" });
			await createSurface("ended", { parentClosePolicy: "terminate" });

			const runs = calls(logFile).filter((line) => line.startsWith("run "));
			assert.equal(runs.length, 2);
			assert.match(
				runs[0],
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6} --outlive-parent --label pi-subagents\.child\.v1=1$/,
			);
			assert.match(
				runs[1],
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6} --label pi-subagents\.child\.v1=1$/,
			);
		});

		void it("draws a new name when another live terminal holds the one it asked for", async () => {
			const { logFile } = useFakeHerdrCore();
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";
			process.env.FAKE_HC_RUN_NAME_TAKEN = "1";

			assert.equal(await createSurface("worker"), "t7");

			const names = calls(logFile)
				.filter((line) => line.startsWith("run "))
				.map((line) => /--name (\S+)/.exec(line)?.[1]);

			assert.equal(names.length, 2);
			assert.notEqual(names[0], names[1]);
		});

		void it("reports a failed start with the CLI's message", async () => {
			const { dir } = useFakeHerdrCore();
			writeExecutable(
				dir,
				"herdr-core",
				'#!/bin/sh\nprintf \'%s\\n\' \'{"error":{"kind":"not_found","message":"no terminal \\"t1\\"","hint":"x"}}\' >&2\nexit 3\n',
			);

			await assert.rejects(createSurface("worker"), /herdr-core get t1 failed: no terminal "t1"/);
		});
	});

	void describe("io", async () => {
		void it("stages long shell commands in a script", async () => {
			const { logFile } = useFakeHerdrCore();

			sendShellCommand("t7", "echo staged");

			assert.match(calls(logFile)[0], /^send t7 '[^']*pi-subagent-shell-[^']+'; rm -f '[^']*pi-subagent-shell-[^']+'$/);
		});

		void it("reads the last lines of the screen only, so polling sees the done marker without scrolling a full-screen child", async () => {
			const { logFile, screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "old 1\nold 2\nold 3\nold 4\nold 5\nold 6\n__SUBAGENT_DONE_0__\n");

			const screen = await readScreenAsync("t7", 5);

			assert.ok(screen.includes("__SUBAGENT_DONE_0__"));
			assert.ok(!screen.includes("old 1"));
			assert.deepEqual(calls(logFile), ["read t7 --lines 0"]);
		});

		void it("keeps a done marker on the fifth line from the end of a newline-terminated screen", async () => {
			const { screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "old\n__SUBAGENT_DONE_0__\nA\nB\nC\nD\n");

			const screen = await readScreenAsync("t7", 5);

			assert.equal(screen.split("\n").length, 5, JSON.stringify(screen));
			assert.ok(screen.includes("__SUBAGENT_DONE_0__"), JSON.stringify(screen));
			assert.ok(!screen.includes("old"), JSON.stringify(screen));
		});

		void it("counts a blank last line as a line, so an older done marker stays out of the window", async () => {
			const { screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "__SUBAGENT_DONE_0__\nA\nB\nC\nD\n\n");

			assert.equal(await readScreenAsync("t7", 5), "A\nB\nC\nD\n");
		});

		void it("polls the screen until the done marker appears", async () => {
			const { screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "working\n");

			const result = await pollForExit("t7", new AbortController().signal, {
				interval: 20,
				readOutcome: () => null,
				onTick: () => writeFileSync(screenFile, "working\n__SUBAGENT_DONE_7__\n"),
			});

			assert.deepEqual(result, { reason: "sentinel", exitCode: 7 });
		});

		void it("reports a failed screen read with the CLI's message", async () => {
			useFakeHerdrCore();
			process.env.FAKE_HC_READ_EXIT = "3";

			await assert.rejects(readScreenAsync("t7", 5), /herdr-core read t7 failed: no terminal t7/);
		});

		void it("closes a terminal by ending it, then removing it", async () => {
			const { logFile } = useFakeHerdrCore();

			closeSurface("t7");

			assert.deepEqual(calls(logFile), ["kill t7", "rm t7"]);
		});

		for (const [kind, exit] of [
			["finished", "11"],
			["not_found", "3"],
		] as const) {
			void it(`treats a ${kind} terminal as already closed`, async () => {
				const { logFile } = useFakeHerdrCore();
				process.env.FAKE_HC_KILL_EXIT = exit;
				process.env.FAKE_HC_KILL_KIND = kind;

				closeSurface("t7");

				assert.deepEqual(calls(logFile), ["kill t7", "rm t7"]);
			});
		}

		void it("reports any other close failure", async () => {
			useFakeHerdrCore();
			process.env.FAKE_HC_KILL_EXIT = "1";
			process.env.FAKE_HC_KILL_KIND = "internal";

			assert.throws(() => closeSurface("t7"), /herdr-core kill t7 failed: kill refused/);
		});
	});
});
