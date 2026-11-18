import type { Writable } from "node:stream";

/**
 * Writes the whole standard input of a child process and closes it.
 *
 * A child that exits before it reads its input breaks the pipe. That says nothing about how the child ran: its
 * exit carries the outcome. A stream error without a listener would end this process, so the listener drops that
 * one failure and lets every other one through.
 */
export function endChildInput(stdin: Writable | null, text?: string): void {
	if (!stdin) return;

	stdin.on("error", (error) => {
		const code = "code" in error ? error.code : undefined;

		if (code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED") throw error;
	});
	stdin.end(text);
}
