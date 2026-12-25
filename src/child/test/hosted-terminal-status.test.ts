import { registerHostedTerminalStatus } from "../hosted-terminal-status.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { holdTestInterrupt } from "../../../test/support/pending-interrupt.ts";
import { assistantMessage } from "../../../test/support/agent-loop-messages.ts";
import {
	agentStartEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "../../../test/support/extension-events.ts";

const SESSION_NAME = "(worker) Background task";

function status(state: string, message?: string) {
	const msg = message === undefined ? "" : `:msg=${Buffer.from(message, "utf8").toString("base64")}`;

	return `\x1b]7501;state=${state}:app=pi${msg}\x1b\\`;
}

async function withTerminal(
	isTTY: boolean,
	terminal: string | undefined,
	run: (output: RecordingTerminal) => Promise<void>,
) {
	const savedTerminal = process.env.HC_TERMINAL_ID;

	if (terminal === undefined) delete process.env.HC_TERMINAL_ID;
	else process.env.HC_TERMINAL_ID = terminal;

	try {
		await run(new RecordingTerminal(isTTY));
	} finally {
		if (savedTerminal === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = savedTerminal;
	}
}

class RecordingTerminal {
	readonly written: string[] = [];

	readonly isTTY: boolean;

	private readonly waiters: Array<{ count: number; done: () => void }> = [];

	constructor(isTTY: boolean) {
		this.isTTY = isTTY;
	}

	write(text: string) {
		this.written.push(text);

		for (const waiter of this.waiters.filter(({ count }) => this.written.length >= count)) waiter.done();

		return true;
	}

	writes(count: number) {
		if (this.written.length >= count) return Promise.resolve();

		return new Promise<void>((done) => {
			this.waiters.push({ count, done });
		});
	}
}

function startedChild(
	mode: "print" | "tui",
	output: RecordingTerminal,
	handOff: (terminal: string) => Promise<void> = async () => {},
) {
	const pi = new ExtensionRecorder();
	pi.setSessionName(SESSION_NAME);
	registerHostedTerminalStatus(pi, output, handOff);
	const ctx = extensionContext({ mode });
	pi.emit(sessionStartEvent(), ctx);

	return { pi, ctx };
}

void describe("hosted background child status", () => {
	void it("names its terminal after the session and reports working, then done with the session name", async () => {
		await withTerminal(true, "t7", async (output) => {
			const { written } = output;
			const { pi, ctx } = startedChild("print", output);
			pi.emit(agentStartEvent(), ctx);
			pi.emit(messageEndEvent(assistantMessage("stop")), ctx);
			pi.emit({ type: "agent_settled", aborted: false }, ctx);
			await output.writes(3);

			assert.deepEqual(written, [
				`\x1b]0;${SESSION_NAME}\x07`,
				status("working", SESSION_NAME),
				status("done", SESSION_NAME),
			]);
		});
	});

	void it("reports a failed run with the first line of its error", async () => {
		await withTerminal(true, "t7", async (output) => {
			const { written } = output;
			const { pi, ctx } = startedChild("print", output);
			pi.emit(agentStartEvent(), ctx);
			pi.emit(messageEndEvent(assistantMessage("error", "No API key for provider zai\nsecond line")), ctx);
			pi.emit({ type: "agent_settled", aborted: false }, ctx);
			await output.writes(3);

			assert.equal(written.at(-1), status("error", "No API key for provider zai"));
		});
	});

	void it("reports an aborted run as idle", async () => {
		await withTerminal(true, "t7", async (output) => {
			const { written } = output;
			const { pi, ctx } = startedChild("print", output);
			pi.emit(agentStartEvent(), ctx);
			pi.emit({ type: "agent_settled", aborted: true }, ctx);
			await output.writes(3);

			assert.equal(written.at(-1), status("idle"));
		});
	});

	void it("reports no idle for a run its parent interrupted: the next run follows at once (plan section 4)", async () => {
		await withTerminal(true, "t7", async (output) => {
			const { written } = output;
			const { pi, ctx } = startedChild("print", output);
			pi.emit(agentStartEvent(), ctx);
			holdTestInterrupt();
			pi.emit({ type: "agent_settled", aborted: true }, ctx);
			pi.emit(agentStartEvent(), ctx);
			await output.writes(3);

			assert.deepEqual(written.slice(1), [status("working", SESSION_NAME), status("working", SESSION_NAME)]);
		});
	});

	void it("hands its terminal to the cleanup when its session ends, whatever the hand-off reports", async () => {
		await withTerminal(true, "t7", async (output) => {
			const handedOff: string[] = [];

			const { pi, ctx } = startedChild("print", output, async (terminal) => {
				handedOff.push(terminal);
				throw new Error("herdr-core is gone");
			});

			await pi.emitAndCollect(sessionShutdownEvent(), ctx);

			assert.deepEqual(handedOff, ["t7"]);
		});
	});

	void it("hands nothing off from a child that no herdr-core terminal hosts", async () => {
		await withTerminal(false, "t7", async (output) => {
			const handedOff: string[] = [];

			const { pi, ctx } = startedChild("print", output, async (terminal) => {
				handedOff.push(terminal);
			});

			await pi.emitAndCollect(sessionShutdownEvent(), ctx);

			assert.deepEqual(handedOff, []);
		});
	});

	for (const [name, isTTY, terminal, mode] of [
		["output is not a terminal (a plain spawned child)", false, "t7", "print"],
		["not in a herdr-core terminal", true, undefined, "print"],
		["interactive, where Pi reports by itself", true, "t7", "tui"],
	] as const) {
		void it(`reports nothing when ${name}`, async () => {
			await withTerminal(isTTY, terminal, async (output) => {
				const { written } = output;
				const { pi, ctx } = startedChild(mode, output);
				pi.emit(agentStartEvent(), ctx);
				await pi.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);

				assert.deepEqual(written, []);
			});
		});
	}
});
