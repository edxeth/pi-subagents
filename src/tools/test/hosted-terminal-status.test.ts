import { registerHostedTerminalStatus } from "../hosted-terminal-status.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { assistantMessage } from "../../../test/tools/agent-loop-messages.ts";
import {
	agentStartEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "../../../test/tools/extension-events.ts";

// OSC 7501 program status (https://www.superlogical.com/rex/docs/build/program-status), as Pi's interactive mode
// reports it: ESC ] 7501 ; state=<s>:app=pi[:msg=<base64 of one line>] ESC \. Titles are OSC 0: ESC ] 0 ; <t> BEL.

const SESSION_NAME = "[worker] Background task";

function status(state: string, message?: string): string {
	const msg = message === undefined ? "" : `:msg=${Buffer.from(message, "utf8").toString("base64")}`;

	return `\x1b]7501;state=${state}:app=pi${msg}\x1b\\`;
}

/** A terminal that records what the reporter writes to it, with HC_TERMINAL_ID set as the test asks. */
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

	constructor(isTTY: boolean) {
		this.isTTY = isTTY;
	}

	write(text: string): boolean {
		this.written.push(text);

		return true;
	}
}

/** Reports are written in order once the status encoder has loaded. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 50));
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
			await settle();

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
			await settle();

			assert.equal(written.at(-1), status("error", "No API key for provider zai"));
		});
	});

	void it("reports an aborted run as idle", async () => {
		await withTerminal(true, "t7", async (output) => {
			const { written } = output;
			const { pi, ctx } = startedChild("print", output);
			pi.emit(agentStartEvent(), ctx);
			pi.emit({ type: "agent_settled", aborted: true }, ctx);
			await settle();

			assert.equal(written.at(-1), status("idle"));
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
				pi.emit({ type: "agent_settled", aborted: false }, ctx);
				await settle();

				assert.deepEqual(written, []);
			});
		});
	}
});
