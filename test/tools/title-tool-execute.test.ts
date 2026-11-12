import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { registerSetTabTitleTool, shouldRegisterSetTabTitleTool } from "../../src/tools/set-tab-title.ts";
import { SET_TAB_TITLE_TOOL_NAME } from "../../src/tools/tool-names.ts";
import {
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	it,
	rmSync,
	toolContext,
	useOnlyFakeHerdrCore,
	writeExecutable,
	writeFakeHerdrApp,
} from "../support/index.ts";

const executeContext = toolContext({ hasUI: false, cwd: process.cwd() });

/** The opt-in key is not tracked by the shared env hooks, so this suite restores it itself. */
function withOptIn<T>(value: string | undefined, run: () => T): T {
	const saved = process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;

	if (value === undefined) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
	else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = value;

	try {
		return run();
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE;
		else process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = saved;
	}
}

/** Clears every runtime signal the mux probe trusts, so only the fake tmux can answer. */
function clearMuxRuntimeEnv(): void {
	delete process.env.TMUX;
	delete process.env.TMUX_PANE;
	delete process.env.ZELLIJ;
	delete process.env.ZELLIJ_SESSION_NAME;
	delete process.env.CMUX_SOCKET_PATH;
	delete process.env.CMUX_SURFACE_ID;
	delete process.env.WEZTERM_UNIX_SOCKET;
	delete process.env.WEZTERM_PANE;
	delete process.env.HERDR_PANE_ID;
	delete process.env.HERDR_TAB_ID;
	delete process.env.HERDR_WORKSPACE_ID;
}

interface FakeTmux {
	dir: string;
	logFile: string;
}

/** A fake tmux that records every invocation and answers the id lookups rename needs. */
function installFakeTmux(mode: "ok" | "rename-session-fails"): FakeTmux {
	const dir = createTestDir();
	const logFile = join(dir, "tmux.log");
	writeFileSync(logFile, "");
	writeExecutable(
		dir,
		"tmux",
		`#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_TMUX_LOG"
if [ "$1" = "display-message" ]; then
  if [ "$5" = '#{window_id}' ]; then printf '@1\\n';
  elif [ "$5" = '#{session_id}' ]; then printf '$1\\n';
  fi
  exit 0
fi
if [ "$1" = "rename-session" ] && [ "$FAKE_TMUX_MODE" = "rename-session-fails" ]; then
  echo "tmux: cannot rename session" >&2
  exit 1
fi
exit 0
`,
	);
	process.env.FAKE_TMUX_MODE = mode === "rename-session-fails" ? "rename-session-fails" : "";
	process.env.PATH = `${dir}:${process.env.PATH}`;
	process.env.PI_SUBAGENT_MUX = "tmux";
	process.env.TMUX = "fake-tmux-socket";
	process.env.TMUX_PANE = "%1";
	process.env.FAKE_TMUX_LOG = logFile;

	return { dir, logFile };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const part = result.content[0];
	assert.ok(part && part.type === "text", "the result must carry one text block");

	return part.text ?? "";
}

void describe("set_tab_title tool registration and identity results", () => {
	void it("does not register the tool when the opt-in is unset", () => {
		withOptIn(undefined, () => {
			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			assert.equal(recorder.tools.size, 0);
			assert.equal(shouldRegisterSetTabTitleTool(new Set()), false);
		});
	});

	void it("registers the tool when opted in, unless the tool is denied", () => {
		withOptIn("1", () => {
			assert.equal(shouldRegisterSetTabTitleTool(new Set()), true);
			assert.equal(shouldRegisterSetTabTitleTool(new Set([SET_TAB_TITLE_TOOL_NAME])), false);

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			assert.equal(recorder.tools.has(SET_TAB_TITLE_TOOL_NAME), true);
		});
	});

	void it("answers with the mux setup hint when no multiplexer is available", async () => {
		await withOptIn("1", async () => {
			clearMuxRuntimeEnv();
			process.env.PI_SUBAGENT_MUX = "tmux";

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
			assert.ok(tool);

			const result = await tool.execute("title-1", { title: "Unreachable" }, undefined, undefined, executeContext);

			assert.match(textOf(result), /Terminal multiplexer not available/);
			assert.deepEqual(result.details, { error: "mux not available" });
		});
	});

	void it("renames the tmux window and session and reports the identity result", async () => {
		await withOptIn("1", async () => {
			process.env.PI_SUBAGENT_RENAME_TMUX_WINDOW = "1";
			process.env.PI_SUBAGENT_RENAME_TMUX_SESSION = "1";
			const { dir, logFile } = installFakeTmux("ok");

			try {
				const recorder = new ExtensionRecorder();
				registerSetTabTitleTool(recorder.api);
				const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
				assert.ok(tool);

				const result = await tool.execute("title-2", { title: "Phase 2" }, undefined, undefined, executeContext);

				assert.equal(textOf(result), "Title set to: Phase 2");
				assert.deepEqual(result.details, { title: "Phase 2" });

				const log = readFileSync(logFile, "utf8");
				assert.match(log, /rename-window/);
				assert.match(log, /rename-session/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	void it("sets only the terminal title of a herdr-core child, never its parent's shared app tab or space", async () => {
		await withOptIn("1", async () => {
			const dir = createTestDir();
			useOnlyFakeHerdrCore(dir);
			const appLog = writeFakeHerdrApp(dir);
			process.env.FAKE_HC_LABELS = '{"herdr.space":"spa1","herdr.tab":"tb1"}';
			process.env.PI_SUBAGENT_NAME = "worker";
			const context = toolContext({ hasUI: true, cwd: dir });

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
			assert.ok(tool);

			const result = await tool.execute("title-core", { title: "Phase 2" }, undefined, undefined, context);

			assert.equal(textOf(result), "Title set to: Phase 2");
			assert.deepEqual(context.ui.titles, ["Phase 2"]);
			assert.throws(() => readFileSync(appLog, "utf8"), /ENOENT/, "no herdr-app call renames the shared tab");
		});
	});

	void it("writes the terminal title itself in a herdr-core background child, which has no UI in print mode", async () => {
		await withOptIn("1", async () => {
			const dir = createTestDir();
			useOnlyFakeHerdrCore(dir);
			const appLog = writeFakeHerdrApp(dir);
			process.env.PI_SUBAGENT_NAME = "worker";
			const written: string[] = [];

			// The child's standard output is the terminal of its hosted herdr-core terminal.
			const terminal = {
				isTTY: true,
				write: (text: string) => {
					written.push(text);

					return true;
				},
			};

			const context = toolContext({ hasUI: false, mode: "print", cwd: dir });

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api, terminal);
			const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
			assert.ok(tool);

			const result = await tool.execute("title-hosted", { title: "Phase 3" }, undefined, undefined, context);

			assert.equal(textOf(result), "Title set to: Phase 3");
			// OSC 0: ESC ] 0 ; <title> BEL.
			assert.deepEqual(written, ["\x1b]0;Phase 3\x07"]);
			assert.throws(() => readFileSync(appLog, "utf8"), /ENOENT/, "no herdr-app call renames the shared tab");
		});
	});

	void it("reports the mux error instead of throwing when the workspace rename fails", async () => {
		await withOptIn("1", async () => {
			process.env.PI_SUBAGENT_RENAME_TMUX_WINDOW = "1";
			process.env.PI_SUBAGENT_RENAME_TMUX_SESSION = "1";
			const { dir, logFile } = installFakeTmux("rename-session-fails");

			try {
				const recorder = new ExtensionRecorder();
				registerSetTabTitleTool(recorder.api);
				const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
				assert.ok(tool);

				const result = await tool.execute("title-3", { title: "Broken" }, undefined, undefined, executeContext);

				assert.match(textOf(result), /^Failed to set title: /);
				assert.ok(Value.Check(Type.Object({ error: Type.String() }), result.details));

				// The tab rename ran before the failing workspace rename, and its effect is not rolled back.
				assert.match(readFileSync(logFile, "utf8"), /rename-window/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	void it("reports a failure that is not an Error object instead of throwing", async () => {
		await withOptIn("1", async () => {
			const { dir, logFile } = installFakeTmux("ok");

			try {
				const recorder = new ExtensionRecorder();
				registerSetTabTitleTool(recorder.api);
				const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
				assert.ok(tool);

				// The title reads fine while the tool narrows its params (synchronously,
				// before its first await) and fails with a bare string once the rename starts.
				let renameStarted = false;

				const params = {
					get title(): string {
						if (renameStarted) throw "title source vanished";

						return "Anything";
					},
				};

				const pending = tool.execute("title-3b", params, undefined, undefined, executeContext);
				renameStarted = true;
				const result = await pending;

				assert.equal(textOf(result), "Failed to set title: title source vanished");
				assert.deepEqual(result.details, { error: "title source vanished" });
				assert.doesNotMatch(readFileSync(logFile, "utf8"), /rename-/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	void it("refuses a non-string title before touching the multiplexer", async () => {
		await withOptIn("1", async () => {
			clearMuxRuntimeEnv();
			process.env.PI_SUBAGENT_MUX = "tmux";

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
			assert.ok(tool);

			await assert.rejects(
				tool.execute("title-4", { title: 7 }, undefined, undefined, executeContext),
				/requires a string title/,
			);
		});
	});

	void it("accepts any params object the registered schema accepts, prototype included", async () => {
		await withOptIn("1", async () => {
			clearMuxRuntimeEnv();
			process.env.PI_SUBAGENT_MUX = "tmux";

			const recorder = new ExtensionRecorder();
			registerSetTabTitleTool(recorder.api);
			const tool = recorder.tools.get(SET_TAB_TITLE_TOOL_NAME);
			assert.ok(tool);

			// The schema narrowing must track the registered schema, not a
			// prototype-sensitive copy of it: a null-prototype params object with a
			// string title reaches the mux layer instead of the narrowing error.
			const params = Object.assign(Object.create(null), { title: "Null proto" });
			const result = await tool.execute("title-5", params, undefined, undefined, executeContext);

			assert.match(textOf(result), /Terminal multiplexer not available/);
		});
	});
});
