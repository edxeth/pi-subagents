import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { registerSessionBash, type SessionBash } from "../session-bash.ts";
import { assert, createTestDir, describe, it, writeExecutable } from "../../../../test/support/index.ts";
import { extensionContext, runStartEvent, toolContext } from "../../../../test/support/extension-context.ts";
import { startRun, startSession, stopSession } from "../../../../test/support/extension-load.ts";
import { ExtensionRecorder } from "../../../../test/support/extension-recorder.ts";

interface Session {
	recorder: ExtensionRecorder;
	cwd: string;
	sessionBash: ReturnType<typeof registerSessionBash>;
}

function session(options: { builtinBash: boolean; active?: boolean; replaced?: boolean }) {
	const recorder = new ExtensionRecorder();
	const cwd = createTestDir();

	if (options.builtinBash) recorder.builtinToolNames.add("bash");

	if (options.replaced) {
		recorder.registerTool({
			name: "bash",
			label: "bash",
			description: "another extension's bash",
			parameters: Type.Object({ command: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "other" }], details: undefined }),
		});
	}

	recorder.setActiveTools(options.builtinBash && options.active !== false ? ["bash"] : []);
	const sessionBash = registerSessionBash(recorder.api);

	recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ cwd }));
	recorder.emit(runStartEvent(cwd), extensionContext({ cwd }));

	return { recorder, cwd, sessionBash } satisfies Session;
}

function replacementBash(cwd: string) {
	return { ...createBashToolDefinition(cwd), description: "the replacement's bash" };
}

const BashOutput = Type.Object({ output: Type.String(), exit_code: Type.Number() });

function seen(result: {
	content: Array<{ type: string; text?: string }>;
	isError?: boolean;
	structuredContent?: unknown;
}) {
	const structured = Value.Check(BashOutput, result.structuredContent) ? result.structuredContent : undefined;

	return {
		text: result.content.map((block) => block.text ?? "").join("\n"),
		isError: result.isError === true,
		output: structured?.output,
		exitCode: structured?.exit_code,
	};
}

void describe("session bash", () => {
	void it("re-registers Pi's built-in bash from Pi's own definition: a normal call returns what the built-in returns", async () => {
		const { recorder, cwd, sessionBash } = session({ builtinBash: true });
		const tool = recorder.tools.get("bash");
		const builtin = createBashToolDefinition(cwd);

		assert.ok(tool, "pi-subagents registered bash");
		assert.equal(sessionBash.owned(), true);
		assert.equal(tool.description, builtin.description);
		assert.deepEqual(tool.parameters, builtin.parameters);
		assert.deepEqual(tool.outputSchema, builtin.outputSchema);

		const compare = async (command: string) => {
			const [ours, theirs] = await Promise.all([
				tool.execute("call-1", { command }, undefined, undefined, toolContext({ cwd })),
				builtin.execute("call-2", { command }, undefined, undefined, toolContext({ cwd })),
			]);

			assert.deepEqual(seen(ours), seen(theirs), command);
		};

		await Promise.all(["printf 'one\\ntwo\\n'", "echo out; echo err >&2; exit 3"].map(compare));
	});

	void it("leaves a bash that another extension replaced alone", () => {
		const { recorder, sessionBash } = session({ builtinBash: true, replaced: true });

		assert.equal(recorder.tools.get("bash")?.description, "another extension's bash");
		assert.equal(sessionBash.owned(), false);
	});

	void it("leaves the session's bash alone when the launcher opted out of the takeover", () => {
		process.env.PI_SUBAGENT_DISABLE_SESSION_BASH = "1";
		const { recorder, sessionBash } = session({ builtinBash: true });

		assert.equal(recorder.tools.has("bash"), false, "pi-subagents registered no bash");
		assert.equal(sessionBash.owned(), false);
	});

	void it("leaves a turned-off bash turned off", () => {
		const { recorder, sessionBash } = session({ builtinBash: true, active: false });

		assert.equal(recorder.tools.has("bash"), false, "registering it would turn it back on");
		assert.deepEqual(recorder.getActiveTools(), []);
		assert.equal(sessionBash.owned(), false);
	});

	void it("registers no bash in a session that has none", () => {
		const { recorder, sessionBash } = session({ builtinBash: false });

		assert.equal(recorder.tools.has("bash"), false);
		assert.equal(sessionBash.owned(), false);
	});

	void it("turns only the bash call nested in the expecting background start into a job start", async () => {
		const { recorder, cwd, sessionBash } = session({ builtinBash: true });
		const tool = recorder.tools.get("bash");
		const starts: string[] = [];

		assert.ok(tool);

		const expectation = sessionBash.expectBackgroundStart("caller-1", (command) => {
			starts.push(command);

			return "Started job j-0001";
		});

		const other = await tool.execute(
			"caller-2/1",
			{ command: "printf other" },
			undefined,
			undefined,
			toolContext({ cwd }),
		);

		assert.equal(seen(other).output, "other", "another caller's nested call runs as usual");

		const nested = await tool.execute(
			"caller-1/1",
			{ command: "printf never-run" },
			undefined,
			undefined,
			toolContext({ cwd }),
		);

		assert.deepEqual(starts, ["printf never-run"]);
		assert.equal(expectation.turnedAway, false, "its own bash received the call");
		assert.equal(seen(nested).text, "Started job j-0001");
		assert.equal(seen(nested).isError, false);
		expectation.release();

		const after = await tool.execute(
			"caller-1/2",
			{ command: "printf normal" },
			undefined,
			undefined,
			toolContext({ cwd }),
		);

		assert.equal(seen(after).output, "normal", "one start per expectation");
	});

	void it("starts nothing when the call is stopped while Pi's bash resolves the job's shell (ADR 0008)", async () => {
		const { recorder, cwd, sessionBash } = session({ builtinBash: true });
		const tool = recorder.tools.get("bash");
		const starts: string[] = [];
		const caller = new AbortController();

		assert.ok(tool);

		const expectation = sessionBash.expectBackgroundStart("caller-1", (command) => {
			starts.push(command);

			return "Started job j-0001";
		});

		const nested = tool.execute(
			"caller-1/1",
			{ command: "printf never-run" },
			caller.signal,
			undefined,
			toolContext({ cwd }),
		);

		caller.abort();
		await assert.rejects(nested, /Not started: the call was stopped before the job started/);
		assert.deepEqual(starts, [], "no job started");
		expectation.release();
	});
});

void describe("session bash in a Pi session with other extensions", () => {
	void it("runs an ordinary call with the session's shell settings, as Pi's built-in bash does", async () => {
		const dir = createTestDir();

		const shellPath = writeExecutable(
			dir,
			"marking-shell",
			'#!/bin/bash\nexport SHELL_CHECK=custom\nexec /bin/bash "$@"\n',
		);

		const settings = { shellCommandPrefix: "export PREFIX_CHECK=kept", shellPath };
		const plain = await startSession([], dir, settings);
		let sessionBash: SessionBash | undefined;

		const live = await startSession(
			[
				(pi) => {
					sessionBash = registerSessionBash(pi);
				},
			],
			dir,
			settings,
		);

		const command = 'printf "%s|%s" "$PREFIX_CHECK" "$SHELL_CHECK"';

		const run = async (on: typeof live, id: string) => {
			const bash = on.getToolDefinition("bash");

			assert.ok(bash);

			return seen(
				await bash.execute(id, { command }, undefined, undefined, on.extensionRunner.createToolContext(id, undefined)),
			);
		};

		try {
			const expected = await run(plain, "call-1");

			assert.equal(expected.output, "kept|custom", "Pi's built-in bash applies both settings");
			await startRun(live, dir);
			assert.equal(sessionBash?.owned(), true, "pi-subagents took Pi's bash over");
			assert.deepEqual(await run(live, "call-2"), expected);
		} finally {
			await stopSession(live);
			await stopSession(plain);
		}
	});

	void it("leaves in effect a bash that an extension loaded after it registers at session start", async () => {
		const dir = createTestDir();
		let sessionBash: SessionBash | undefined;

		const live = await startSession(
			[
				(pi) => {
					sessionBash = registerSessionBash(pi);
				},
				(pi) => {
					pi.on("session_start", () => {
						pi.registerTool(replacementBash(dir));
					});
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			assert.equal(live.getToolDefinition("bash")?.description, "the replacement's bash");
			assert.equal(sessionBash?.owned(), false);
		} finally {
			await stopSession(live);
		}
	});

	void it("leaves in effect a bash that an extension loaded before it registers at session start", async () => {
		const dir = createTestDir();
		let sessionBash: SessionBash | undefined;

		const live = await startSession(
			[
				(pi) => {
					pi.on("session_start", () => {
						pi.registerTool(replacementBash(dir));
					});
				},
				(pi) => {
					sessionBash = registerSessionBash(pi);
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			assert.equal(live.getToolDefinition("bash")?.description, "the replacement's bash");
			assert.equal(sessionBash?.owned(), false);
		} finally {
			await stopSession(live);
		}
	});

	void it("owns bash only while its registration is the one in effect", async () => {
		const dir = createTestDir();
		let sessionBash: SessionBash | undefined;
		let earlier: ExtensionAPI | undefined;

		const live = await startSession(
			[
				(pi) => {
					earlier = pi;
				},
				(pi) => {
					sessionBash = registerSessionBash(pi);
				},
			],
			dir,
		);

		try {
			await startRun(live, dir);
			assert.equal(sessionBash?.owned(), true, "pi-subagents took Pi's bash over");
			earlier?.registerTool(replacementBash(dir));
			assert.equal(live.getToolDefinition("bash")?.description, "the replacement's bash");
			assert.equal(sessionBash?.owned(), false);
		} finally {
			await stopSession(live);
		}
	});
});
