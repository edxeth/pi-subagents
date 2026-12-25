import { cutChars } from "../text/cut-text.ts";
import { untrustedText } from "../text/plain-text.ts";

const COMMAND_LINES = 3;

const LINE_CHARS = 200;

const OUTPUT_LINES = 5;

function filledLines(text: string) {
	return text.split("\n").filter((line) => line.trim() !== "");
}

export function cutLine(line: string) {
	return cutChars(line, LINE_CHARS);
}

export function oneLine(text: string) {
	return cutLine(untrustedText(text));
}

export function commandExcerpt(label: string, command: string) {
	const lines = filledLines(command);

	const shown = lines
		.slice(0, COMMAND_LINES)
		.map((line, index) => `  ${index === 0 ? `${label}  ` : "    "}${oneLine(line)}`);

	return lines.length > COMMAND_LINES ? [...shown, `    … ${lines.length - COMMAND_LINES} more lines`] : shown;
}

export function outputExcerpt(output: string) {
	return filledLines(output)
		.slice(-OUTPUT_LINES)
		.map((line) => `  | ${oneLine(line)}`);
}
