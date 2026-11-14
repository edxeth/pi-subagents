import {
	assert,
	closeSurface,
	createSurface,
	createTestDir,
	describe,
	HERDR_CORE_APP_LABELS,
	herdrCoreCalls,
	isMuxAvailable,
	it,
	join,
	muxSetupHint,
	pollForExit,
	readScreen,
	readScreenAsync,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
	writeExecutable,
	writeFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";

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

/** A Herdr TUI CLI that reports a running server and a current pane, as the real one does. */
const ANSWERING_HERDR_TUI = `#!/bin/sh
if [ "$1" = "status" ]; then
  printf '%s\\n' '{"status":"running","running":true,"compatible":true,"protocol":22,"version":"0.9.5"}'
  exit 0
fi
printf '%s\\n' '{"id":"cli:pane:current","result":{"type":"pane_current","pane":{"pane_id":"wGY:p1","workspace_id":"wGY","tab_id":"wGY:t1","focused":true}}}'
`;

/** Run with one variable set, then restore it: nothing in src reads these, so test/support/env.ts does not track them. */
async function withEnv(key: string, value: string, run: () => Promise<void>): Promise<void> {
	const previous = process.env[key];
	process.env[key] = value;

	try {
		await run();
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
}

void describe("herdr-core mux backend", async () => {
	void describe("detection", async () => {
		void it("finds herdr-core in a herdr-core terminal with the herdr-core binary on PATH", async () => {
			useFakeHerdrCore();

			assert.equal(isMuxAvailable(), true);
		});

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

		// herdr-core is the only backend: other multiplexers' variables and binaries never route a child elsewhere.
		for (const [envKey, command] of [
			["TMUX", "tmux"],
			["ZELLIJ", "zellij"],
			["ZELLIJ_SESSION_NAME", "zellij"],
			["HERDR_PANE_ID", "herdr"],
			["CMUX_SOCKET_PATH", "cmux"],
			["WEZTERM_UNIX_SOCKET", "wezterm"],
		] as const) {
			void it(`ignores ${envKey} and a ${command} binary: the child starts in herdr-core`, async () => {
				const { dir, logFile } = useFakeHerdrCore({ labels: '{"where":"t1"}' });
				writeExecutable(dir, command, command === "herdr" ? ANSWERING_HERDR_TUI : "#!/bin/sh\nexit 0\n");
				// What a Herdr TUI pane sets for the programs it runs.
				process.env.TERM_PROGRAM = command;

				// A Herdr TUI pane also sets HERDR_ENV=1, and its pane id is the one the server reports as current.
				await withEnv("HERDR_ENV", command === "herdr" ? "1" : "", () =>
					withEnv(envKey, command === "herdr" ? "wGY:p1" : "fake-runtime", async () => {
						assert.equal(await createSurface("worker"), "t7");
					}),
				);
				assert.match(calls(logFile)[1], /^run --bg --json --no-notify --parent t1 /);
			});
		}

		// PI_SUBAGENT_MUX is removed: a value neither picks another backend nor stands in for a herdr-core terminal.
		void it("does not read PI_SUBAGENT_MUX", async () => {
			const { dir, logFile } = useFakeHerdrCore({ labels: '{"where":"t1"}' });
			writeExecutable(dir, "tmux", "#!/bin/sh\nexit 0\n");

			await withEnv("TMUX", "fake-tmux-socket", () =>
				withEnv("PI_SUBAGENT_MUX", "tmux", async () => {
					assert.equal(await createSurface("worker"), "t7");
				}),
			);
			assert.match(calls(logFile)[1], /^run --bg --json --no-notify --parent t1 /);

			delete process.env.HC_TERMINAL_ID;
			await withEnv("PI_SUBAGENT_MUX", "herdr-core", () => {
				assert.equal(isMuxAvailable(), false);

				return Promise.resolve();
			});
		});

		void it("names only herdr-core in the setup hint", async () => {
			useFakeHerdrCore();

			assert.match(muxSetupHint(), /herdr-core terminal/);
			assert.doesNotMatch(muxSetupHint(), /tmux|zellij|cmux|wezterm|`herdr`/i);
		});
	});

	void describe("surfaces", async () => {
		void it("starts a named child terminal of the caller in the caller's Herdr app tab", async () => {
			const { logFile } = useFakeHerdrCore();
			// Placement policies have their own suite (herdr-core-placement.test.ts); this one shares the parent's tab.
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "same-tab";

			const surface = await createSurface("worker");

			assert.equal(surface, "t7");
			const log = calls(logFile);
			assert.equal(log[0], "get t1 --json");
			assert.match(
				log[1],
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6} --label herdr\.space=spa1 --label herdr\.tab=tb1$/,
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
				/^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6} --outlive-parent$/,
			);
			assert.match(runs[1], /^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6}$/);
		});

		void it("starts a child without app labels when the caller is not shown in the Herdr app", async () => {
			const { logFile } = useFakeHerdrCore({ labels: '{"where":"t1"}' });

			assert.equal(await createSurface("worker"), "t7");
			assert.match(calls(logFile)[1], /^run --bg --json --no-notify --parent t1 --name pi-[a-z0-9-]+-[0-9a-f]{6}$/);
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
		void it("pastes a command with Enter, and sends a bare Enter for an empty command", async () => {
			const { logFile } = useFakeHerdrCore();

			sendCommand("t7", "echo hi");
			sendCommand("t7", "");

			assert.deepEqual(calls(logFile), ["send t7 echo hi", "keys t7 enter"]);
		});

		void it("stages long shell commands in a script", async () => {
			const { logFile } = useFakeHerdrCore();

			sendShellCommand("t7", "echo staged");

			assert.match(calls(logFile)[0], /^send t7 '[^']*pi-subagent-shell-[^']+'; rm -f '[^']*pi-subagent-shell-[^']+'$/);
		});

		void it("reads the last lines of the screen, so the done marker stays visible to polling", async () => {
			const { logFile, screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "old 1\nold 2\nold 3\nold 4\nold 5\nold 6\n__SUBAGENT_DONE_0__\n");

			const sync = readScreen("t7", 5);
			const async = await readScreenAsync("t7", 5);

			assert.equal(sync, async);
			assert.ok(sync.includes("__SUBAGENT_DONE_0__"));
			assert.ok(!sync.includes("old 1"));
			assert.deepEqual(calls(logFile), ["read t7 --lines 5", "read t7 --lines 5"]);
		});

		void it("keeps a done marker on the fifth line from the end of a newline-terminated screen", async () => {
			const { screenFile } = useFakeHerdrCore();
			// poll.ts reads 5 lines; a trailing newline must not count as one of them.
			writeFileSync(screenFile, "old\n__SUBAGENT_DONE_0__\nA\nB\nC\nD\n");

			for (const screen of [readScreen("t7", 5), await readScreenAsync("t7", 5)]) {
				assert.equal(screen.split("\n").length, 5, JSON.stringify(screen));
				assert.ok(screen.includes("__SUBAGENT_DONE_0__"), JSON.stringify(screen));
				assert.ok(!screen.includes("old"), JSON.stringify(screen));
			}
		});

		void it("counts a blank last line as a line, so an older done marker stays out of the window", async () => {
			const { screenFile } = useFakeHerdrCore();
			// Six lines: an old marker, four lines of output, and a blank line, each ended by its newline.
			writeFileSync(screenFile, "__SUBAGENT_DONE_0__\nA\nB\nC\nD\n\n");

			assert.equal(readScreen("t7", 5), "A\nB\nC\nD\n");
			assert.equal(await readScreenAsync("t7", 5), "A\nB\nC\nD\n");
		});

		void it("polls the screen until the done marker appears", async () => {
			const { screenFile } = useFakeHerdrCore();
			writeFileSync(screenFile, "working\n");
			setTimeout(() => writeFileSync(screenFile, "working\n__SUBAGENT_DONE_7__\n"), 100);

			const result = await pollForExit("t7", new AbortController().signal, { interval: 20 });

			assert.deepEqual(result, { reason: "sentinel", exitCode: 7 });
		});

		void it("stops polling the screen when the caller aborts", async () => {
			useFakeHerdrCore();
			const controller = new AbortController();
			const pending = pollForExit("t7", controller.signal, { interval: 200 });

			setTimeout(() => controller.abort(), 50);
			await assert.rejects(pending, /Aborted/);
		});

		void it("reports a failed screen read with the CLI's message", async () => {
			useFakeHerdrCore();
			process.env.FAKE_HC_READ_EXIT = "3";

			assert.throws(() => readScreen("t7", 5), /herdr-core read t7 failed: no terminal t7/);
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

		void it("closes a new surface whose launch command could not be sent, and reports the send error", async () => {
			const { logFile } = useFakeHerdrCore();
			process.env.FAKE_HC_SEND_EXIT = "9";

			assert.throws(
				() => sendShellCommandToNewSurface("t7", "pi --session x"),
				/herdr-core send t7 failed: send refused/,
			);
			assert.deepEqual(calls(logFile).slice(-2), ["kill t7", "rm t7"]);
		});

		void it("adds a failed close of the new surface to the send error", async () => {
			useFakeHerdrCore();
			process.env.FAKE_HC_SEND_EXIT = "9";
			process.env.FAKE_HC_KILL_EXIT = "1";
			process.env.FAKE_HC_KILL_KIND = "internal";

			assert.throws(
				() => sendShellCommandToNewSurface("t7", "pi --session x"),
				/herdr-core send t7 failed: send refused; closing the new surface t7 also failed: herdr-core kill t7 failed: kill refused/,
			);
		});

		void it("reports any other close failure", async () => {
			useFakeHerdrCore();
			process.env.FAKE_HC_KILL_EXIT = "1";
			process.env.FAKE_HC_KILL_KIND = "internal";

			assert.throws(() => closeSurface("t7"), /herdr-core kill t7 failed: kill refused/);
		});
	});
});
