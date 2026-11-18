import type { Writable } from "node:stream";

export function endChildInput(stdin: Writable | null, text?: string) {
	if (!stdin) return;

	stdin.on("error", (error) => {
		const code = "code" in error ? error.code : undefined;

		const childExitedBeforeReadingInput = code === "EPIPE" || code === "ERR_STREAM_DESTROYED";

		if (!childExitedBeforeReadingInput) throw error;
	});
	stdin.end(text);
}
