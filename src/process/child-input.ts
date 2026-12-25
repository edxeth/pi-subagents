import type { Writable } from "node:stream";
import { hasErrorCode } from "../error-code.ts";

export function endChildInput(stdin: Writable | null, text?: string) {
	if (!stdin) return;

	stdin.on("error", (error) => {
		const childExitedBeforeReadingInput = hasErrorCode(error, "EPIPE", "ERR_STREAM_DESTROYED");

		if (!childExitedBeforeReadingInput) throw error;
	});
	stdin.end(text);
}
