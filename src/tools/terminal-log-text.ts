import { TAB } from "./subagent-status-paint.ts";
import { untrustedText } from "./subagent-status-safe-display.ts";

const ESCAPE_SEQUENCES = new RegExp(
	[
		"(?:\u001b\\[|\u009b)[0-?]*[ -/]*[@-~]",
		"(?:\u001b[\\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\\\|\u009c)?",
		"\u001b[ -/]*[0-~]",
	].join("|"),
	"g",
);

export function terminalLogLine(line: string) {
	const visible = line.replace(ESCAPE_SEQUENCES, "").replace(/\r+$/, "");
	const shown = visible.slice(visible.lastIndexOf("\r") + 1);

	return untrustedText(shown.replace(/\t/g, TAB)).replace(/\n/g, "\\n");
}
