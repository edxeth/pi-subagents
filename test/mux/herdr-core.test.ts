import {
	assert,
	closeSurface,
	createSurface,
	createSurfaceSplit,
	createTestDir,
	describe,
	HERDR_CORE_APP_LABELS,
	herdrCoreCalls,
	getMuxBackend,
	isMuxAvailable,
	it,
	join,
	muxSetupHint,
	readScreen,
	readScreenAsync,
	renameCurrentTab,
	renameWorkspace,
	sendCommand,
	sendShellCommand,
	sendShellCommandToNewSurface,
	titlesOwnTerminal,
	writeExecutable,
	writeFakeHerdrApp,
	writeFakeHerdrCore,
	writeFileSync,
} from "../support/index.ts";
import { hostsBackgroundChildren } from "../../src/mux/core.ts";

function clearMuxRuntimeEnv(): void {
	for (const key of [
		"CMUX_SOCKET_PATH",
		"CMUX_SURFACE_ID",
		"TMUX",
		"TMUX_PANE",
		"WEZTERM_PANE",
		"WEZTERM_UNIX_SOCKET",
		"ZELLIJ",
		"ZELLIJ_SESSION_NAME",
		"HERDR_ENV",
		"HERDR_PANE_ID",
		"HERDR_TAB_ID",
		"HERDR_WORKSPACE_ID",
		"HC_TERMINAL_ID",
		"PI_SUBAGENT_MUX",
		"TERM_PROGRAM",
	]) {
		delete process.env[key];
	}
}

/** Fake Herdr TUI CLI that reports a running server and a current pane, as the real one does outside any Herdr pane. */
function writeFakeHerdrTui(dir: string): void {
	writeExecutable(
		dir,
		"herdr",
		`#!/bin/sh
if [ "$1" = "status" ]; then
  printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":22,"version":"0.9.5"}'
  exit 0
fi
printf '%s\n' '{"id":"cli:pane:current","result":{"type":"pane_current","pane":{"pane_id":"wGY:p1","workspace_id":"wGY","tab_id":"wGY:t1","focused":true}}}'
`,
	);
}

function useFakeHerdrCore(options: { labels?: string } = {}) {
	const dir = createTestDir();
	const logFile = writeFakeHerdrCore(dir);
	const screenFile = join(dir, "screen.txt");
	writeFileSync(screenFile, "line 1\nline 2\n");
	clearMuxRuntimeEnv();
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
	void describe("backend selection", async () => {
		void it("selects herdr-core in a herdr-core terminal even when the Herdr TUI server answers", async () => {
			const { dir } = useFakeHerdrCore();
			// Outside a Herdr pane the TUI CLI still returns its focused pane; that must not route subagents there.
			writeFakeHerdrTui(dir);

			assert.equal(getMuxBackend(), "herdr-core");
			assert.equal(isMuxAvailable(), true);
		});

		void it("keeps Herdr TUI when Pi runs in a Herdr pane inside a herdr-core terminal", async () => {
			const { dir } = useFakeHerdrCore();
			writeFakeHerdrTui(dir);
			// What a Herdr TUI pane sets for the programs it runs.
			process.env.HERDR_ENV = "1";
			process.env.HERDR_PANE_ID = "wGY:p1";
			process.env.TERM_PROGRAM = "herdr";

			assert.equal(getMuxBackend(), "herdr");
		});

		void it("ignores Herdr pane variables the herdr-core server passed down from where it started", async () => {
			const { dir } = useFakeHerdrCore();
			writeFakeHerdrTui(dir);
			// A server started from a Herdr TUI pane hands that pane's variables to every terminal, which names itself.
			process.env.HERDR_ENV = "1";
			process.env.HERDR_PANE_ID = "wGY:p1";
			process.env.TERM_PROGRAM = "ghostty";

			assert.equal(getMuxBackend(), "herdr-core");
		});

		for (const { backend, command, envKey } of [
			{ backend: "cmux", command: "cmux", envKey: "CMUX_SOCKET_PATH" },
			{ backend: "tmux", command: "tmux", envKey: "TMUX" },
			{ backend: "zellij", command: "zellij", envKey: "ZELLIJ" },
			{ backend: "zellij", command: "zellij", envKey: "ZELLIJ_SESSION_NAME" },
			{ backend: "wezterm", command: "wezterm", envKey: "WEZTERM_UNIX_SOCKET" },
		] as const) {
			void it(`keeps ${backend} (${envKey}) inside a herdr-core terminal while a Herdr TUI server answers`, async () => {
				const { dir } = useFakeHerdrCore();
				// The TUI CLI answers from anywhere, so it must not outrank the multiplexer Pi actually runs in.
				writeFakeHerdrTui(dir);
				writeExecutable(dir, command, "#!/bin/sh\nexit 0\n");
				process.env[envKey] = "fake-runtime";

				assert.equal(getMuxBackend(), backend);
			});
		}

		void it("falls back to herdr-core when the other multiplexer is not reachable", async () => {
			useFakeHerdrCore();
			process.env.HERDR_ENV = "1";
			process.env.HERDR_PANE_ID = "wGY:p1";
			process.env.TERM_PROGRAM = "herdr";

			assert.equal(getMuxBackend(), "herdr-core");
		});

		void it("hosts background children exactly where it picks herdr-core, also beside a stale Herdr pane variable", async () => {
			const { dir } = useFakeHerdrCore();
			// A Herdr pane variable without HERDR_ENV and without a reachable Herdr TUI: herdr-core stays the backend.
			process.env.HERDR_PANE_ID = "wGY:p1";
			process.env.TERM_PROGRAM = "herdr";

			assert.equal(getMuxBackend(), "herdr-core");
			assert.equal(hostsBackgroundChildren(), true);

			writeFakeHerdrTui(dir);
			process.env.HERDR_ENV = "1";

			assert.equal(getMuxBackend(), "herdr");
			assert.equal(hostsBackgroundChildren(), false);
		});

		void it("needs the herdr-core binary and a terminal id", async () => {
			const { dir } = useFakeHerdrCore();
			delete process.env.HC_TERMINAL_ID;
			assert.equal(getMuxBackend(), null);

			process.env.HC_TERMINAL_ID = "t1";
			process.env.PATH = "/usr/bin:/bin";
			assert.equal(getMuxBackend(), null);
			process.env.PATH = `${dir}:/usr/bin:/bin`;
			assert.equal(getMuxBackend(), "herdr-core");
		});

		void it("honors PI_SUBAGENT_MUX=herdr-core and names it in the setup hint", async () => {
			const { dir } = useFakeHerdrCore();
			writeExecutable(dir, "tmux", "#!/bin/sh\nexit 0\n");
			process.env.TMUX = "fake-tmux-socket";
			process.env.PI_SUBAGENT_MUX = "herdr-core";

			assert.equal(getMuxBackend(), "herdr-core");
			assert.match(muxSetupHint(), /herdr-core/);

			delete process.env.HC_TERMINAL_ID;
			assert.equal(getMuxBackend(), null);
		});
	});

	void describe("surfaces", async () => {
		void it("starts a named child terminal of the caller in the caller's Herdr app tab", async () => {
			const { logFile } = useFakeHerdrCore();
			// Placement policies have their own suite (herdr-core-placement.test.ts); this one shares the parent's tab.
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "right";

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

			await createSurface("kept", { herdrCore: { parentClosePolicy: "continue" } });
			await createSurface("ended", { herdrCore: { parentClosePolicy: "terminate" } });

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
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "right";
			process.env.FAKE_HC_RUN_NAME_TAKEN = "1";

			assert.equal(await createSurface("worker"), "t7");

			const names = calls(logFile)
				.filter((line) => line.startsWith("run "))
				.map((line) => /--name (\S+)/.exec(line)?.[1]);

			assert.equal(names.length, 2);
			assert.notEqual(names[0], names[1]);
		});

		void it("routes splits to herdr-core, not to Herdr TUI", async () => {
			const { dir, logFile } = useFakeHerdrCore();
			writeFakeHerdrTui(dir);

			assert.equal(createSurfaceSplit("worker", "right"), "t7");
			assert.match(calls(logFile)[1], /^run --bg --json --no-notify --parent t1/);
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

		void it("stages long shell commands in a script, as for Herdr TUI", async () => {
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

	void describe("titles", async () => {
		void it("renames the caller's Herdr app tab and space", async () => {
			const { dir } = useFakeHerdrCore();
			const appLog = writeFakeHerdrApp(dir);

			renameCurrentTab("fix login");
			renameWorkspace("fix login");

			assert.deepEqual(calls(appLog), [
				"do tab.rename --id tb1 --name fix login",
				"do space.rename --id spa1 --name fix login",
			]);
		});

		void it("leaves the shared tab and space alone in a child, which shares its parent's tab", async () => {
			const { dir } = useFakeHerdrCore();
			const appLog = writeFakeHerdrApp(dir);
			process.env.PI_SUBAGENT_NAME = "worker";

			renameCurrentTab("child phase");
			renameWorkspace("child phase");

			assert.throws(() => calls(appLog), /ENOENT/, "no herdr-app call");
			assert.equal(titlesOwnTerminal(), true);
		});

		void it("refuses to rename when the caller is not shown in the Herdr app", async () => {
			const { dir } = useFakeHerdrCore({ labels: '{"where":"t1"}' });
			writeFakeHerdrApp(dir);

			assert.throws(() => renameCurrentTab("x"), /herdr-core terminal t1 is not shown in a Herdr app tab/);
		});
	});
});
