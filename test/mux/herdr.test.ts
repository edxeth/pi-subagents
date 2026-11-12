import {
	getHerdrCurrentPane,
	getHerdrServerStatus,
	getHerdrTab,
	getHerdrPaneLayout,
	getHerdrWorkspace,
	createHerdrTabSurface,
	listHerdrTabs,
	readHerdrPaneScreen,
	runHerdrJsonAsync,
	sendHerdrPaneEnter,
	readHerdrPaneScreenAsync,
	splitHerdrPane,
	isHerdrRuntimeAvailable,
} from "../../src/mux/herdr.ts";
import {
	assert,
	closeSurface,
	createSurface,
	createSurfaceSplit,
	createTestDir,
	describe,
	getMuxBackend,
	isHerdrAvailable,
	isMuxAvailable,
	it,
	join,
	muxSetupHint,
	readFileSync,
	readScreen,
	readScreenAsync,
	renameCurrentTab,
	renameWorkspace,
	sendCommand,
	sendShellCommand,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

function clearMuxRuntimeEnv(): void {
	delete process.env.CMUX_SOCKET_PATH;
	delete process.env.CMUX_SURFACE_ID;
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;
	delete process.env.WEZTERM_PANE;
	delete process.env.WEZTERM_UNIX_SOCKET;
	delete process.env.ZELLIJ;
	delete process.env.ZELLIJ_SESSION_NAME;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	delete process.env.HERDR_TAB_ID;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.PI_SUBAGENT_MUX;
	delete process.env.PI_SUBAGENT_HERDR_PLACEMENT;
	delete process.env.PI_SUBAGENT_HERDR_MIN_COLUMNS;
	delete process.env.PI_SUBAGENT_HERDR_MIN_ROWS;
	delete process.env.PI_SUBAGENT_NAME;
	delete process.env.PI_SUBAGENT_SESSION;
	delete process.env.PI_SUBAGENT_SURFACE;
}

function writeFakeHerdr(dir: string): string {
	const logFile = join(dir, "herdr.log");
	writeFileSync(logFile, "");
	writeExecutable(
		dir,
		"herdr",
		`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_HERDR_LOG"
cmd="$*"
mode="\${FAKE_HERDR_MODE:-available}"

if [ "$cmd" = "status server --json" ]; then
  case "$mode" in
    empty-status)
      ;;
    status-nonobject)
      printf '%s\n' '[]'
      ;;
    status-exit-after-json)
      printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":14,"version":"0.7.0"}'
      exit 3
      ;;
    status-exit-1-after-json)
      printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":14,"version":"0.7.0"}'
      exit 1
      ;;
    status-scalar)
      printf '%s\n' '5'
      ;;
    status-signal-death)
      printf '%s\n' 'not-json'
      kill -9 "$$"
      ;;
    status-signal-valid)
      printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":14,"version":"0.7.0"}'
      kill -9 "$$"
      ;;
    stopped)
      printf '%s\n' '{"status":"stopped","running":false,"compatible":true,"protocol":14,"version":"0.7.0"}'
      ;;
    incompatible)
      printf '%s\n' '{"status":"running","running":true,"compatible":false,"protocol":13,"version":"0.6.0"}'
      ;;
    malformed-status)
      printf '%s\n' 'not-json'
      ;;
    *)
      printf '%s\n' '{"status":"running","running":true,"compatible":true,"protocol":14,"version":"0.7.0","capabilities":{"live_handoff":true}}'
      ;;
  esac
  exit 0
fi

if [ "$cmd" = "pane current --current" ]; then
  case "$mode" in
    envelope-array)
      printf '%s\n' '[]'
      exit 0
      ;;
    envelope-no-result)
      printf '%s\n' '{"id":"cli:pane:current"}'
      exit 0
      ;;
    no-current)
      printf '%s\n' '{"error":{"code":"current_pane_not_found","message":"no current Herdr pane"},"id":"cli:pane:current"}'
      exit 1
      ;;
    api-error)
      printf '%s\n' '{"error":{"code":"boom","message":"fake current failed"},"id":"cli:pane:current"}'
      exit 1
      ;;
    api-error-message-only)
      printf '%s\n' '{"error":{"message":"just message"},"id":"cli:pane:current"}'
      exit 1
      ;;
    api-error-code-only)
      printf '%s\n' '{"error":{"code":"only_code"},"id":"cli:pane:current"}'
      exit 1
      ;;
    api-error-empty)
      printf '%s\n' '{"error":{},"id":"cli:pane:current"}'
      exit 1
      ;;
    api-error-scalar)
      printf '%s\n' '{"error":"scalar","id":"cli:pane:current"}'
      exit 1
      ;;
    api-error-null)
      printf '%s\n' '{"error":null,"id":"cli:pane:current"}'
      exit 1
      ;;
    malformed-current)
      printf '%s\n' 'this is not json'
      exit 0
      ;;
    *)
      printf '%s\n' '{"id":"cli:pane:current","result":{"type":"pane_current","pane":{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1","terminal_id":"term_fake","cwd":"/workspace","foreground_cwd":"/workspace/app","focused":true}}}'
      exit 0
      ;;
  esac
fi

if [ "$1" = "pane" ] && [ "$2" = "layout" ]; then
  printf '%s\n' '{"id":"cli:pane:layout","result":{"type":"pane_layout","layout":{"area":{"height":52,"width":120,"x":0,"y":0},"focused_pane_id":"w1:p1","panes":[{"focused":true,"pane_id":"w1:p1","rect":{"height":52,"width":120,"x":0,"y":0}}],"splits":[],"tab_id":"w1:t1","workspace_id":"w1","zoomed":false}}}'
  exit 0
fi

if [ "$cmd" = "tab get w1:t1" ]; then
  printf '%s\n' '{"id":"cli:tab:get","result":{"type":"tab_info","tab":{"tab_id":"w1:t1","workspace_id":"w1","label":"One","focused":true,"pane_count":1}}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "list" ]; then
  if [ "$mode" = "tab-list-no-tabs" ]; then
    printf '%s\n' '{"id":"cli:tab:list","result":{"type":"tab_list"}}'
  else
    printf '%s\n' '{"id":"cli:tab:list","result":{"type":"tab_list","tabs":[{"tab_id":"w1:t1","workspace_id":"w1","label":"One","focused":true,"pane_count":1},{"tab_id":"w1:t2","workspace_id":"w1","label":"Child","focused":false,"pane_count":1}]}}'
  fi
  exit 0
fi

if [ "$cmd" = "workspace get w1" ]; then
  printf '%s\n' '{"id":"cli:workspace:get","result":{"type":"workspace_info","workspace":{"workspace_id":"w1","active_tab_id":"w1:t1","label":"Main","focused":true,"tab_count":1,"pane_count":1}}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "create" ]; then
  case "$mode" in
    tab-created-without-pane)
      printf '%s\n' '{"id":"cli:tab:create","result":{"type":"tab_created","tab":{"tab_id":"w1:t2","workspace_id":"w1","label":"Child","focused":false,"pane_count":1}}}'
      ;;
    *)
      printf '%s\n' '{"id":"cli:tab:create","result":{"type":"tab_created","tab":{"tab_id":"w1:t2","workspace_id":"w1","label":"Child","focused":false,"pane_count":1},"root_pane":{"pane_id":"w1:p2","tab_id":"w1:t2","workspace_id":"w1","cwd":"/workspace/app","focused":false}}}'
      ;;
  esac
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "split" ]; then
  direction=""
  previous=""
  for arg in "$@"; do
    if [ "$previous" = "--direction" ]; then direction="$arg"; fi
    previous="$arg"
  done
  printf '%s\n' '{"id":"cli:pane:split","result":{"type":"pane_split","pane":{"pane_id":"w1:p-split-'"$direction"'","tab_id":"w1:t1","workspace_id":"w1","cwd":"/workspace/app","focused":false}}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "rename" ]; then
  printf '%s\n' '{"id":"cli:pane:rename","result":{"type":"pane_renamed"}}'
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "run" ]; then
  case "$mode" in
    run-api-error)
      printf '%s\n' '{"error":{"code":"permission_denied","message":"fake run refused"},"id":"cli:pane:run"}'
      exit 1
      ;;
    run-malformed-output)
      printf '%s\n' 'not-json'
      exit 0
      ;;
    run-malformed-failure)
      printf '%s\n' 'not-json'
      exit 1
      ;;
    run-empty-failure)
      exit 1
      ;;
    *)
      exit 0
      ;;
  esac
fi

if [ "$1" = "pane" ] && [ "$2" = "send-text" ]; then
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "send-keys" ]; then
  if [ "$mode" = "void-signal-death" ]; then
    kill -9 "$$"
  fi
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "read" ]; then
  if [ "$mode" = "read-failure" ]; then
    printf 'boom stderr' >&2
    exit 1
  fi
  if [ "$mode" = "read-signal-death" ]; then
    kill -9 "$$"
  fi
  if [ "$mode" = "read-fail-300" ] || [ "$mode" = "read-fail-301" ]; then
    i=0
    while [ "$i" -lt 300 ]; do printf 'a'; i=$((i+1)); done
    if [ "$mode" = "read-fail-301" ]; then printf 'a'; fi
    printf '\\n' >&2
    exit 1
  fi
  while IFS= read -r line; do
    printf '%s\n' "$line"
  done < "$FAKE_HERDR_SCREEN"
  exit 0
fi

if [ "$1" = "pane" ] && [ "$2" = "close" ]; then
  if [ "$3" = "w1:closed" ]; then
    printf '%s\n' '{"error":{"code":"pane_not_found","message":"pane already closed"},"id":"cli:pane:close"}'
    exit 1
  fi
  if [ "$3" = "w1:bad" ]; then
    printf '%s\n' '{"error":{"code":"permission_denied","message":"fake close refused"},"id":"cli:pane:close"}'
    exit 1
  fi
  printf '%s\n' '{"id":"cli:pane:close","result":{"type":"pane_closed"}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "close" ]; then
  printf '%s\n' '{"id":"cli:tab:close","result":{"type":"ok"}}'
  exit 0
fi

if [ "$1" = "tab" ] && [ "$2" = "rename" ]; then
  printf '%s\n' '{"id":"cli:tab:rename","result":{"type":"tab_renamed"}}'
  exit 0
fi

if [ "$1" = "workspace" ] && [ "$2" = "rename" ]; then
  printf '%s\n' '{"id":"cli:workspace:rename","result":{"type":"workspace_renamed"}}'
  exit 0
fi

printf '%s\n' '{"error":{"code":"unknown_command","message":"unsupported fake herdr command"}}'
exit 1
`,
	);

	return logFile;
}

function useFakeHerdr(mode = "available") {
	const dir = createTestDir();
	const logFile = writeFakeHerdr(dir);
	const screenFile = join(dir, "herdr-screen.txt");
	writeFileSync(screenFile, "herdr line 1\nherdr line 2\n");
	clearMuxRuntimeEnv();
	// Pi runs in the pane the fake server reports as current.
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "w1:p1";
	process.env.PATH = dir;
	process.env.FAKE_HERDR_LOG = logFile;
	process.env.FAKE_HERDR_MODE = mode;
	process.env.FAKE_HERDR_SCREEN = screenFile;

	return { dir, logFile, screenFile };
}

function writeFakeCommand(dir: string, command: string): void {
	writeExecutable(dir, command, "#!/bin/sh\nexit 0\n");
}

void describe("Herdr mux backend", async () => {
	void describe("backend selection", async () => {
		void it("selects Herdr when a compatible server and current pane are available", async () => {
			useFakeHerdr();

			assert.equal(isHerdrAvailable(), true);
			assert.equal(isMuxAvailable(), true);
			assert.equal(getMuxBackend(), "herdr");
		});

		void it("does not select Herdr outside a Herdr pane, though the server answers with its focused pane", async () => {
			useFakeHerdr();
			delete process.env.HERDR_ENV;

			assert.equal(isHerdrAvailable(), false, "no HERDR_ENV");

			process.env.HERDR_ENV = "1";
			delete process.env.HERDR_PANE_ID;

			assert.equal(isHerdrAvailable(), false, "no HERDR_PANE_ID");
			assert.equal(getMuxBackend(), null);
		});

		void it("does not select Herdr when the server's current pane is not the pane Pi runs in", async () => {
			useFakeHerdr();
			process.env.HERDR_PANE_ID = "w1:p9";

			assert.equal(isHerdrAvailable(), false);
		});

		void it("does not select Herdr when the herdr command is missing", async () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			process.env.PATH = dir;

			assert.equal(isHerdrAvailable(), false);
			assert.equal(getMuxBackend(), null);
		});

		for (const [mode, expected] of [
			["no-current", "current pane"],
			["stopped", "stopped server"],
			["incompatible", "incompatible protocol"],
		] as const) {
			void it(`does not select Herdr with ${expected}`, async () => {
				useFakeHerdr(mode);

				assert.equal(isHerdrAvailable(), false);
				assert.equal(getMuxBackend(), null);
			});
		}

		void it("prefers Herdr over an outer tmux when no forced preference is set", async () => {
			const { dir } = useFakeHerdr();
			writeFakeCommand(dir, "tmux");
			process.env.TMUX = "fake-tmux-socket";
			process.env.TMUX_PANE = "%1";

			assert.equal(getMuxBackend(), "herdr");
		});

		void it("uses forced Herdr only when Herdr is actually available", async () => {
			useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";
			assert.equal(getMuxBackend(), "herdr");

			useFakeHerdr("no-current");
			process.env.PI_SUBAGENT_MUX = "herdr";
			assert.equal(getMuxBackend(), null);
		});

		for (const { backend, command, envKey, envValue } of [
			{
				backend: "cmux",
				command: "cmux",
				envKey: "CMUX_SOCKET_PATH",
				envValue: "/tmp/fake-cmux.sock",
			},
			{
				backend: "tmux",
				command: "tmux",
				envKey: "TMUX",
				envValue: "fake-tmux-socket",
			},
			{
				backend: "zellij",
				command: "zellij",
				envKey: "ZELLIJ_SESSION_NAME",
				envValue: "fake-zellij",
			},
			{
				backend: "wezterm",
				command: "wezterm",
				envKey: "WEZTERM_UNIX_SOCKET",
				envValue: "fake-wezterm-socket",
			},
		] as const) {
			void it(`respects forced ${backend} preference over available Herdr`, async () => {
				const { dir } = useFakeHerdr();
				writeFakeCommand(dir, command);
				process.env.PI_SUBAGENT_MUX = backend;
				process.env[envKey] = envValue;

				assert.equal(getMuxBackend(), backend);
			});
		}

		void it("returns a Herdr-specific setup hint", async () => {
			process.env.PI_SUBAGENT_MUX = "herdr";

			assert.match(muxSetupHint(), /Herdr/);
		});
	});

	void describe("surface creation", async () => {
		void it("creates normal surfaces as safe named Herdr panes", async () => {
			const { logFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";

			assert.equal(await createSurface("Herdr Child"), "w1:p-split-right");

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /pane layout --pane w1:p1/);
			assert.match(log, /pane split w1:p1 --direction right --ratio 0\.5 --cwd .* --no-focus/);
			assert.match(log, /pane rename w1:p-split-right Herdr Child/);
			assert.doesNotMatch(log, /tab create/);
		});

		void it("uses the child session title as the Herdr pane label", async () => {
			const { logFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";

			assert.equal(await createSurface("[scout] Explore auth implementation"), "w1:p-split-right");

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /pane rename w1:p-split-right \[scout\] Explore auth implementation/);
			assert.doesNotMatch(log, /tab create|tab rename/);
		});

		void it("closes the created Herdr tab when tab creation returns no root pane", async () => {
			const { logFile } = useFakeHerdr("tab-created-without-pane");
			process.env.PI_SUBAGENT_MUX = "herdr";
			process.env.PI_SUBAGENT_HERDR_PLACEMENT = "tab";

			await assert.rejects(() => createSurface("Herdr Child"), /Herdr tab create returned malformed pane record/);

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /tab create --workspace w1 --cwd .* --label Herdr Child --no-focus/);
			assert.match(log, /tab close w1:t2/);
		});

		for (const direction of ["right", "down"] as const) {
			void it(`creates explicit ${direction} Herdr splits with cwd and no-focus`, async () => {
				const { logFile } = useFakeHerdr();
				process.env.PI_SUBAGENT_MUX = "herdr";

				assert.equal(createSurfaceSplit("Herdr Split", direction, "w1:p1"), `w1:p-split-${direction}`);

				const log = readFileSync(logFile, "utf8");
				assert.match(log, new RegExp(`pane split w1:p1 --direction ${direction} --cwd .* --no-focus`));
				assert.match(log, new RegExp(`pane rename w1:p-split-${direction} Herdr Split`));
				assert.doesNotMatch(log, /tab create/);
			});
		}

		for (const direction of ["left", "up"] as const) {
			void it(`rejects unsupported ${direction} Herdr splits honestly`, async () => {
				const { logFile } = useFakeHerdr();
				process.env.PI_SUBAGENT_MUX = "herdr";

				assert.throws(
					() => createSurfaceSplit("Herdr Split", direction, "w1:p1"),
					new RegExp(`Herdr split direction "${direction}" is unsupported; .*right and down`),
				);

				const log = readFileSync(logFile, "utf8");
				assert.doesNotMatch(log, /pane split/);
			});
		}
	});

	void describe("I/O, titles, and cleanup", async () => {
		void it("sends commands, empty Enter, shell commands, reads recent output, and closes panes", async () => {
			const { logFile, screenFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";
			writeFileSync(screenFile, "herdr line 1\nherdr line 2\n__SUBAGENT_DONE_0__\n");

			sendCommand("w1:p2", "echo herdr");
			sendCommand("w1:p2", "");
			sendShellCommand("w1:p2", "printf shell");

			assert.match(readScreen("w1:p2", 10), /__SUBAGENT_DONE_0__/);
			assert.match(await readScreenAsync("w1:p2", 10), /herdr line 2/);
			closeSurface("w1:p2");

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /pane run w1:p2 echo herdr/);
			const stagedScriptPath = log.match(/pane run w1:p2 '([^']+)'/)?.[1];
			assert.ok(stagedScriptPath, "expected sendShellCommand to stage Herdr shell command");
			assert.match(readFileSync(stagedScriptPath, "utf8"), /printf shell/);
			assert.equal((log.match(/pane send-keys w1:p2 Enter/g) ?? []).length, 1);
			assert.match(log, /pane read w1:p2 --source recent --lines 10 --format text/);
			assert.match(log, /pane close w1:p2/);
		});

		for (const [mode, expected] of [
			["run-api-error", /Herdr pane run failed: permission_denied: fake run refused/],
			["run-malformed-output", /Herdr pane run returned malformed JSON/],
			["run-empty-failure", /Herdr pane run failed with exit code 1: \(empty\)/],
		] as const) {
			void it(`reports ${mode} Herdr command failures`, async () => {
				const { logFile } = useFakeHerdr(mode);
				process.env.PI_SUBAGENT_MUX = "herdr";

				assert.throws(() => sendCommand("w1:p2", "echo herdr"), expected);

				const log = readFileSync(logFile, "utf8");
				assert.match(log, /pane run w1:p2 echo herdr/);
				assert.doesNotMatch(log, /pane send-keys w1:p2 Enter/);
			});
		}

		void it("renames Herdr tab and workspace labels from environment or current pane metadata", async () => {
			const { logFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";
			process.env.HERDR_TAB_ID = "w1:t-env";
			process.env.HERDR_WORKSPACE_ID = "w1-env";

			renameCurrentTab("Env Tab");
			renameWorkspace("Env Workspace");
			delete process.env.HERDR_TAB_ID;
			delete process.env.HERDR_WORKSPACE_ID;
			renameCurrentTab("Current Tab");
			renameWorkspace("Current Workspace");

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /tab rename w1:t-env Env Tab/);
			assert.match(log, /workspace rename w1-env Env Workspace/);
			assert.match(log, /tab rename w1:t1 Current Tab/);
			assert.match(log, /workspace rename w1 Current Workspace/);
		});

		void it("does not prefix Herdr child agent tab labels with the positional tab index", async () => {
			const { logFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";
			process.env.PI_SUBAGENT_NAME = "scout-child";

			renameCurrentTab("[scout] Exploring auth implementation");
			delete process.env.PI_SUBAGENT_NAME;

			const log = readFileSync(logFile, "utf8");
			assert.doesNotMatch(log, /tab list --workspace w1/);
			assert.match(log, /tab rename w1:t1 \[scout\] Exploring auth implementation/);
		});

		void it("ignores already-closed Herdr panes but propagates cleanup failures", async () => {
			const { logFile } = useFakeHerdr();
			process.env.PI_SUBAGENT_MUX = "herdr";

			assert.doesNotThrow(() => closeSurface("w1:closed"));
			assert.throws(() => closeSurface("w1:bad"), /Herdr pane close failed: permission_denied: fake close refused/);

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /pane close w1:closed/);
			assert.match(log, /pane close w1:bad/);
		});
	});

	void describe("structured CLI adapter", async () => {
		void it("extracts typed status, pane, tab, and workspace records", async () => {
			const { logFile } = useFakeHerdr();

			assert.deepEqual(getHerdrServerStatus(), {
				status: "running",
				running: true,
				compatible: true,
				protocol: 14,
				version: "0.7.0",
				capabilities: { live_handoff: true },
			});
			assert.deepEqual(getHerdrCurrentPane(), {
				paneId: "w1:p1",
				tabId: "w1:t1",
				workspaceId: "w1",
				terminalId: "term_fake",
				cwd: "/workspace",
				foregroundCwd: "/workspace/app",
				focused: true,
			});
			assert.deepEqual(getHerdrTab("w1:t1"), {
				tabId: "w1:t1",
				workspaceId: "w1",
				label: "One",
				focused: true,
				paneCount: 1,
			});
			assert.deepEqual(getHerdrWorkspace("w1"), {
				workspaceId: "w1",
				activeTabId: "w1:t1",
				label: "Main",
				focused: true,
				tabCount: 1,
				paneCount: 1,
			});

			const log = readFileSync(logFile, "utf8");
			assert.match(log, /status server --json/);
			assert.match(log, /pane current --current/);
			assert.match(log, /tab get w1:t1/);
			assert.match(log, /workspace get w1/);
		});

		void it("reports Herdr API errors with the failing operation name", async () => {
			useFakeHerdr("api-error");

			assert.throws(() => getHerdrCurrentPane(), /Herdr pane current failed: boom: fake current failed/);
		});

		for (const [mode, expected, expectedCode] of [
			["api-error-message-only", /Herdr pane current failed: just message$/, undefined],
			["api-error-code-only", /Herdr pane current failed: only_code$/, "only_code"],
			["api-error-empty", /Herdr pane current failed: \{"error":\{\}/, undefined],
			["api-error-scalar", /Herdr pane current failed: \{"error":"scalar"/, undefined],
		] as const) {
			void it(`reports ${mode} Herdr API errors with the fallback detail`, async () => {
				useFakeHerdr(mode);

				try {
					getHerdrCurrentPane();
					assert.fail("expected getHerdrCurrentPane to throw");
				} catch (error) {
					assert.ok(error instanceof Error);
					assert.match(error.message, expected);
					// SAFETY: Herdr API errors are HerdrCommandError, which carries the optional code tag.
					assert.equal((error as Error & { code?: string }).code, expectedCode);
				}
			});
		}

		void it("wraps malformed void-command output with the exit code and keeps the parse error as cause", async () => {
			const { logFile } = useFakeHerdr("run-malformed-failure");
			process.env.PI_SUBAGENT_MUX = "herdr";

			try {
				sendCommand("w1:p2", "echo herdr");
				assert.fail("expected sendCommand to throw");
			} catch (error) {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Herdr pane run failed with exit code 1: not-json$/);
				// SAFETY: the exit-code wrapper always carries the parse error as cause.
				assert.ok((error as Error & { cause?: unknown }).cause instanceof Error);
			}

			assert.match(readFileSync(logFile, "utf8"), /pane run w1:p2 echo herdr/);
		});

		void it("reports async pane-read failures with the stderr diagnostics", async () => {
			useFakeHerdr("read-failure");

			await assert.rejects(readHerdrPaneScreenAsync("w1:p1", 5), /Herdr pane read failed: boom stderr$/);
		});

		void it("reports an async pane read as failed to start when herdr is missing", async () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			process.env.PATH = dir;

			await assert.rejects(readHerdrPaneScreenAsync("w1:p1", 5), /Herdr pane read failed to start: /);
		});

		void it("reports malformed JSON with the failing operation name", async () => {
			useFakeHerdr("malformed-current");

			assert.throws(() => getHerdrCurrentPane(), /Herdr pane current returned malformed JSON: (?!Error: )/);
		});

		void it("reports malformed server status JSON with the status operation name", async () => {
			useFakeHerdr("malformed-status");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server returned malformed JSON/);
		});

		void it("reports a sync pane-read exit failure with the stderr diagnostics", () => {
			useFakeHerdr("read-failure");

			assert.throws(() => readHerdrPaneScreen("w1:p1", 5), /Herdr pane read failed with exit code 1: boom stderr/);
		});

		void it("reports a sync spawn failure as failed to start on the JSON path", () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			process.env.PATH = dir;
			// A non-executable herdr on PATH makes spawnSync fail before any output exists.
			writeFileSync(join(dir, "herdr"), "#!/bin/sh\nexit 0\n");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server failed to start: /);
		});

		void it("reports a sync spawn failure as failed to start on the text path", () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			process.env.PATH = dir;
			writeFileSync(join(dir, "herdr"), "#!/bin/sh\nexit 0\n");

			assert.throws(() => readHerdrPaneScreen("w1:p1", 5), /Herdr pane read failed to start: /);
		});

		void it("reports an empty successful JSON reply as no output", () => {
			useFakeHerdr("empty-status");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server returned no JSON output/);
		});

		void it("reports a nonzero exit after a valid JSON reply", () => {
			useFakeHerdr("status-exit-after-json");

			// Exit-code-only failures carry no error cause; only parse failures do
			// (see the malformed-output test that pins the cause arm).
			try {
				getHerdrServerStatus();
				assert.fail("expected getHerdrServerStatus to throw");
			} catch (error) {
				assert.ok(error instanceof Error);
				assert.match(error.message, /Herdr status server failed with exit code 3: /);
				assert.equal("cause" in error, false);
			}
		});

		void it("reports a parse failure on a successful exit-0 reply as malformed JSON", () => {
			useFakeHerdr("malformed-status");

			// A successful command with unparseable output must report the parse
			// problem (the parse error message, not String(error) and not an exit
			// code): the operation-named error convention pinned by the tests above.
			try {
				getHerdrServerStatus();
				assert.fail("expected getHerdrServerStatus to throw");
			} catch (error) {
				assert.ok(error instanceof Error);
				assert.match(error.message, /^Herdr status server returned malformed JSON: /);
				assert.equal(error.message.includes("Error:"), false);
				assert.equal(error.message.includes("exit code"), false);
			}
		});

		void it("reports a non-object status payload as a malformed status record", () => {
			useFakeHerdr("status-nonobject");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server returned malformed status record/);
		});

		void it("reports a non-object reply as a malformed API envelope", () => {
			useFakeHerdr("envelope-array");

			assert.throws(() => getHerdrCurrentPane(), /Herdr pane current returned malformed API envelope$/);
		});

		void it("reports an API envelope without a result record", () => {
			useFakeHerdr("envelope-no-result");

			assert.throws(() => getHerdrCurrentPane(), /Herdr pane current returned malformed API envelope: missing result/);
		});

		void it("wraps a signal-killed async pane read as a generic failure, not a structured one", async () => {
			useFakeHerdr("read-signal-death");

			// The generic wrap (not the exit-code or failed-to-start arm) is the observable
			// distinction: a signal death has no exit code and no structured exec failure.
			await assert.rejects(readHerdrPaneScreenAsync("w1:p1", 5), /Herdr pane read failed: Error: /);
		});

		void it("lists tabs and forwards the workspace filter to the CLI", () => {
			const { logFile } = useFakeHerdr();

			assert.deepEqual(listHerdrTabs(), [
				{ tabId: "w1:t1", workspaceId: "w1", label: "One", focused: true, paneCount: 1 },
				{ tabId: "w1:t2", workspaceId: "w1", label: "Child", focused: false, paneCount: 1 },
			]);
			assert.deepEqual(listHerdrTabs("w9"), [
				{ tabId: "w1:t1", workspaceId: "w1", label: "One", focused: true, paneCount: 1 },
				{ tabId: "w1:t2", workspaceId: "w1", label: "Child", focused: false, paneCount: 1 },
			]);
			assert.match(readFileSync(logFile, "utf8"), /tab list --workspace w9/);
		});

		void it("returns no tabs when the list envelope carries no tabs array", () => {
			useFakeHerdr("tab-list-no-tabs");

			assert.deepEqual(listHerdrTabs(), []);
		});

		void it("splits from the current pane when no pane id is given", () => {
			const { logFile } = useFakeHerdr();

			const pane = splitHerdrPane({ direction: "right", cwd: "/workspace/app" });

			assert.equal(pane.paneId, "w1:p-split-right");
			assert.match(readFileSync(logFile, "utf8"), /pane split --current --direction right/);
		});

		void it("keeps a 300-character error detail untruncated", () => {
			useFakeHerdr("read-fail-300");

			try {
				readHerdrPaneScreen("w1:p1", 5);
				assert.fail("expected readHerdrPaneScreen to throw");
			} catch (error) {
				assert.ok(error instanceof Error);
				assert.ok(error.message.includes("aaa"), "error should carry the stderr detail");
				assert.equal(error.message.includes("…"), false);
			}
		});

		void it("truncates a 301-character error detail to 300 plus an ellipsis", () => {
			useFakeHerdr("read-fail-301");

			try {
				readHerdrPaneScreen("w1:p1", 5);
				assert.fail("expected readHerdrPaneScreen to throw");
			} catch (error) {
				assert.ok(error instanceof Error);
				assert.ok(error.message.includes("…"), "over-limit detail must be truncated with an ellipsis");
			}
		});

		void it("rethrows the parse error when a signal death leaves malformed output", () => {
			useFakeHerdr("status-signal-death");

			// No exit code exists after a signal death, so the original parse error must surface.
			assert.throws(() => getHerdrServerStatus(), /Herdr status server returned malformed JSON/);
		});

		void it("accepts a valid JSON reply that dies by signal with no exit code", () => {
			useFakeHerdr("status-signal-valid");

			assert.deepEqual(getHerdrServerStatus(), {
				status: "running",
				running: true,
				compatible: true,
				protocol: 14,
				version: "0.7.0",
				capabilities: undefined,
			});
		});

		void it("reports exit code 1 after a valid JSON reply", () => {
			useFakeHerdr("status-exit-1-after-json");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server failed with exit code 1: /);
		});

		void it("reports a scalar status payload as a malformed status record", () => {
			useFakeHerdr("status-scalar");

			assert.throws(() => getHerdrServerStatus(), /Herdr status server returned malformed status record/);
		});

		void it("reports a null API error object with the fallback detail", () => {
			useFakeHerdr("api-error-null");

			assert.throws(() => getHerdrCurrentPane(), /Herdr pane current failed: \{"error":null/);
		});

		void it("returns a partial screen when a sync pane read dies by signal", () => {
			useFakeHerdr("read-signal-death");

			// Signal deaths carry no exit code; whatever was printed must come back.
			assert.equal(readHerdrPaneScreen("w1:p1", 5), "");
		});

		void it("returns normally when a void command dies by signal", () => {
			useFakeHerdr("void-signal-death");

			assert.doesNotThrow(() => sendHerdrPaneEnter("w1:p1"));
		});

		void it("clamps a zero line limit to one line", async () => {
			const { logFile } = useFakeHerdr();

			readHerdrPaneScreen("w1:p1", 0);
			await readHerdrPaneScreenAsync("w1:p1", 0);
			const log = readFileSync(logFile, "utf8");
			assert.equal((log.match(/--lines 1 /g) ?? []).length, 2);
			assert.doesNotMatch(log, /--lines 0/);
		});

		void it("labels async metadata parse errors with the full operation name", async () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			writeExecutable(dir, "herdr-meta", "#!/bin/sh\nprintf 'nope\\n'\n");
			process.env.HERDR_BIN_PATH = join(dir, "herdr-meta");

			await assert.rejects(
				runHerdrJsonAsync(["status", "server", "--json"], process.env),
				/Herdr status server returned malformed JSON/,
			);
		});

		void it("rejects a non-object async metadata reply", async () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			writeExecutable(dir, "herdr-meta", "#!/bin/sh\nprintf '[]\\n'\n");
			process.env.HERDR_BIN_PATH = join(dir, "herdr-meta");

			await assert.rejects(runHerdrJsonAsync(["status", "server", "--json"], process.env), /Malformed Herdr response/);
		});

		void it("returns a valid async metadata reply unchanged", async () => {
			const dir = createTestDir();
			clearMuxRuntimeEnv();
			writeExecutable(dir, "herdr-meta", "#!/bin/sh\nprintf '{\"ok\":true}\\n'\n");
			process.env.HERDR_BIN_PATH = join(dir, "herdr-meta");

			assert.deepEqual(await runHerdrJsonAsync(["status", "server", "--json"], process.env), { ok: true });
		});

		void it("queries the current pane layout when no pane id is given", () => {
			const { logFile } = useFakeHerdr();

			const layout = getHerdrPaneLayout();

			assert.equal(layout.panes.length, 1);
			assert.match(readFileSync(logFile, "utf8"), /(?:^|\n)pane layout --current$/m);
		});

		void it("lists tabs without a workspace filter when none is given", () => {
			const { logFile } = useFakeHerdr();

			listHerdrTabs();

			assert.match(readFileSync(logFile, "utf8"), /(?:^|\n)tab list$/m);
		});

		void it("creates a tab surface without a workspace flag when none is given", () => {
			const { logFile } = useFakeHerdr();

			const surface = createHerdrTabSurface({ label: "child", cwd: "/workspace/app" });

			assert.equal(surface.tab.tabId, "w1:t2");
			assert.match(readFileSync(logFile, "utf8"), /(?:^|\n)tab create --cwd/m);
		});

		void it("reports Herdr unavailable when the injected command probe says it is missing", () => {
			useFakeHerdr();

			assert.equal(
				isHerdrRuntimeAvailable(() => false),
				false,
			);
		});
	});
});
