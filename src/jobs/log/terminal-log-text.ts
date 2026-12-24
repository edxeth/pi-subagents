import { TAB } from "../../observe/subagent-status-paint.ts";
import { untrustedText } from "../../observe/subagent-status-safe-display.ts";

// WARNING: the last alternative drops a stray escape or C1 introducer, so a second cleaning (the TUI's, of text the model read cleaned) finds no sequence.
const ESCAPE_SEQUENCES = new RegExp(
	[
		"(?:\u001b\\[|\u009b)[0-?]*[ -/]*[@-~]",
		"(?:\u001b[\\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\\\|\u009c)?",
		"\u001b[ -/]*[0-~]",
		"[\u001b\u0090\u0098\u009b\u009d-\u009f]",
	].join("|"),
	"g",
);

export function terminalShownLine(line: string) {
	const visible = line.replace(ESCAPE_SEQUENCES, "").replace(/\r+$/, "");

	return visible.slice(visible.lastIndexOf("\r") + 1);
}

export function terminalLogLine(line: string) {
	return untrustedText(terminalShownLine(line).replace(/\t/g, TAB)).replace(/\n/g, "\\n");
}
