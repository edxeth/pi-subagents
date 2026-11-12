import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { traceSubagentLaunch } from "../launch/trace.ts";

/**
 * Program status for a background child that a herdr-core terminal hosts (README "herdr-core children"). Pi reports
 * its status to the terminal (OSC 7501) only in interactive mode; a hosted `pi -p` child reports the same states here,
 * so the Herdr app and the phone app show it working, done or failed under its parent, and it names its terminal after
 * its session. Messages carry the session name or an error's first line, never prompts or output.
 */

/** The program name Pi's own interactive reports use. */
const APP_NAME = "pi";

type HostedStatus = { state: "working" | "done" | "error" | "idle"; message?: string };

type FormatProgramStatus = (status: HostedStatus & { app: string }) => string;

/** Where the reports go: the child's standard output, which a hosted child's terminal displays. */
export interface TerminalOutput {
	readonly isTTY: boolean;
	write(text: string): boolean;
}

/** Whether this Pi is a hosted background child: print mode, its output on a terminal, in a herdr-core terminal. */
function isHostedTerminalChild(mode: string, output: TerminalOutput = process.stdout): boolean {
	return mode === "print" && output.isTTY && !!process.env.HC_TERMINAL_ID?.trim();
}

/** Set the terminal's title (OSC 0); terminals drop a title with control characters, so they become spaces. */
function writeHostedTerminalTitle(title: string, output: TerminalOutput = process.stdout): void {
	// oxlint-disable-next-line no-control-regex -- the control characters are what this removes.
	output.write(`\x1b]0;${title.replace(/[\u0000-\u001f\u007f]/g, " ")}\x07`);
}

function firstLine(text: string | undefined): string {
	return text?.split(/\r?\n/, 1)[0]?.trim() || "Error";
}

/** Loaded only in a hosted child whose session ends, so the child's startup import graph does not grow. */
async function handOffWhenOwnerGone(terminal: string): Promise<void> {
	const { handOffHostedTerminal } = await import("../mux/herdr-core-cleanup.ts");

	await handOffHostedTerminal(terminal);
}

/**
 * `handOff`: at the session's end, starts the removal of the child's terminal when the Pi process that would collect
 * its output is gone (`src/mux/herdr-core-cleanup.ts`).
 */
export function registerHostedTerminalStatus(
	pi: ExtensionAPI,
	output: TerminalOutput = process.stdout,
	handOff: (terminal: string) => Promise<void> = handOffWhenOwnerGone,
): void {
	let hosted = false;
	let runResult: HostedStatus = { state: "done" };
	// Loaded on first use, only in a hosted child; reports wait for it in order.
	let reports: Promise<FormatProgramStatus> | undefined;

	const report = (status: HostedStatus) => {
		if (!reports) return;
		reports = reports.then((format) => {
			output.write(format({ ...status, app: APP_NAME }));

			return format;
		});
	};

	pi.on("session_start", (_event, ctx) => {
		hosted = isHostedTerminalChild(ctx.mode, output);

		if (!hosted) return;
		reports = import("@earendil-works/pi-tui").then((tui) => tui.formatProgramStatus);
		const name = pi.getSessionName();

		if (name) writeHostedTerminalTitle(name, output);
	});

	pi.on("agent_start", () => {
		if (!hosted) return;
		runResult = { state: "done" };
		report({ state: "working", message: pi.getSessionName() });
	});

	pi.on("message_end", (event) => {
		if (!hosted || event.message.role !== "assistant") return;
		// The latest response decides the outcome, so a retried error is replaced by its successful retry.
		runResult =
			event.message.stopReason === "error"
				? { state: "error", message: firstLine(event.message.errorMessage) }
				: { state: "done" };
	});

	pi.on("agent_settled", (event) => {
		if (!hosted) return;

		if (event.aborted) report({ state: "idle" });
		else report(runResult.state === "done" ? { state: "done", message: pi.getSessionName() } : runResult);
	});

	pi.on("session_shutdown", async () => {
		const terminal = process.env.HC_TERMINAL_ID?.trim();

		if (!hosted || !terminal) return;

		try {
			await handOff(terminal);
		} catch (error) {
			// The terminal stays until a sweep finds its owner gone.
			traceSubagentLaunch("herdr-core.handoff-failed", {
				terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}
