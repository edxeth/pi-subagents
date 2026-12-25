import { formatElapsed } from "../../text/elapsed-format.ts";
import type { MoveActor } from "../../child-state/foreground-bash-calls.ts";
import { terminalShownLine } from "../log/terminal-log-text.ts";
import { EXEC_COMMAND_TOOL_NAME } from "../../tools/tool-names.ts";
import { escapeHidden } from "../../text/job-title.ts";
import { DEFAULT_TAIL_LINES } from "./job-wording.ts";

const MS_PER_SECOND = 1000;

export const NOTE_BYTES = 500;

export interface MovedCallFacts {
	actor: MoveActor;
	ranMs: number;
	jobId: string;
	logPath: string;
	note: string | undefined;
	output: string;
	execCommand: boolean;
	timeoutSeconds: number | undefined;
}

function headUtf8(text: string, bytes: number) {
	let used = 0;
	let end = 0;

	for (const character of text) {
		const size = Buffer.byteLength(character, "utf8");

		if (used + size > bytes) break;
		used += size;
		end += character.length;
	}

	return text.slice(0, end);
}

// WARNING: the note is text from another agent: every character that could end the quote, start a line or turn the text's direction is escaped.
export function quotedNote(note: string) {
	const capped = Buffer.byteLength(note, "utf8") > NOTE_BYTES;
	const head = capped ? headUtf8(note, NOTE_BYTES) : note;
	const cut = capped ? ` (cut at ${NOTE_BYTES} bytes; the whole note follows as a message)` : "";

	return `"${escapeHidden(head.replace(/[\\"]/g, "\\$&"))}"${cut}`;
}

function outputTail(output: string) {
	const lines = output.split("\n").map(terminalShownLine);

	while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();

	return lines.slice(-DEFAULT_TAIL_LINES);
}

function stopLine(facts: MovedCallFacts) {
	if (facts.execCommand) {
		return `To look now: ${EXEC_COMMAND_TOOL_NAME}({ action: "status", id: "${facts.jobId}" }). To end it: action "stop".`;
	}

	const timeout = facts.timeoutSeconds === undefined ? "" : `, at its ${facts.timeoutSeconds} s timeout,`;

	return `It ends by itself${timeout} or with this session; you have no tool to stop it.`;
}

export function movedCallText(facts: MovedCallFacts) {
	const who = facts.actor.by === "operator" ? "the operator" : `your parent (${facts.actor.parent})`;
	const after = formatElapsed(facts.ranMs / MS_PER_SECOND);

	const lines = [
		`bash: ${who} moved this command to the background after ${after}.`,
		`It still runs as job ${facts.jobId} and has not finished. Do not rely on its result and do not start it again.`,
		"Its exit status and the end of its log arrive later as a message by themselves.",
		stopLine(facts),
		`Log: ${facts.logPath} (the latest output Pi keeps, replaced as it changes; not always the whole output)`,
	];

	if (facts.note !== undefined && facts.note.trim() !== "") {
		lines.push(
			`${facts.actor.by === "operator" ? "Operator's note" : "Your parent's note"}: ${quotedNote(facts.note)}`,
		);
	}

	const tail = outputTail(facts.output);

	if (tail.length === 0) lines.push("The log is empty.");
	else lines.push(`Last ${DEFAULT_TAIL_LINES} lines of the log so far:`, ...tail.map((line) => `  ${line}`));

	return lines.join("\n");
}
