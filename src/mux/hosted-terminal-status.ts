import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { settledByInterrupt } from "../messaging/run-interrupt.ts";

const APP_NAME = "pi";

type HostedStatus = { state: "working" | "done" | "error" | "idle"; message?: string };

type FormatProgramStatus = (status: HostedStatus & { app: string }) => string;

export interface TerminalOutput {
	readonly isTTY: boolean;
	write(text: string): boolean;
}

function isHostedTerminalChild(mode: string, output: TerminalOutput = process.stdout) {
	return mode === "print" && output.isTTY && !!process.env.HC_TERMINAL_ID?.trim();
}

function writeHostedTerminalTitle(title: string, output: TerminalOutput = process.stdout) {
	// oxlint-disable-next-line no-control-regex -- the control characters are what this removes.
	output.write(`\x1b]0;${title.replace(/[\u0000-\u001f\u007f]/g, " ")}\x07`);
}

function firstLine(text: string | undefined) {
	return text?.split(/\r?\n/, 1)[0]?.trim() || "Error";
}

async function handOffWhenOwnerGone(terminal: string) {
	const { handOffHostedTerminal } = await import("./herdr-core-cleanup.ts");

	await handOffHostedTerminal(terminal);
}

export function registerHostedTerminalStatus(
	pi: ExtensionAPI,
	output: TerminalOutput = process.stdout,
	handOff: (terminal: string) => Promise<void> = handOffWhenOwnerGone,
) {
	let hosted = false;
	let runResult: HostedStatus = { state: "done" };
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
		runResult =
			event.message.stopReason === "error"
				? { state: "error", message: firstLine(event.message.errorMessage) }
				: { state: "done" };
	});

	pi.on("agent_settled", (event) => {
		if (!hosted || settledByInterrupt(event)) return;

		if (event.aborted) report({ state: "idle" });
		else report(runResult.state === "done" ? { state: "done", message: pi.getSessionName() } : runResult);
	});

	pi.on("session_shutdown", async () => {
		const terminal = process.env.HC_TERMINAL_ID?.trim();

		if (!hosted || !terminal) return;

		try {
			await handOff(terminal);
		} catch (error) {
			traceSubagentLaunch("herdr-core.handoff-failed", {
				terminal,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}
