import { visibleWidth } from "@earendil-works/pi-tui";
import type { DisplayJob } from "./subagent-status-display.ts";
import {
	codeLines,
	icon,
	MIN_HEADER_CALL_WIDTH,
	oneLine,
	type Paint,
	plainCode,
	ROW_CALL_WIDTH,
} from "./subagent-status-paint.ts";

export interface JobHeadOptions {
	name?: "job" | "id" | "none";
	inline?: boolean;
}

export function jobHeadParts(job: DisplayJob, paint: Paint, options: JobHeadOptions = {}) {
	const { theme } = paint;
	const command = job.call.code ?? "";
	const name = options.name ?? "job";
	const label = name === "none" ? "" : theme.fg("toolTitle", name === "id" ? job.id : `job ${job.id}`);
	const head = label === "" ? icon(job.state, theme) : `${icon(job.state, theme)} ${label}`;
	const gap = label === "" ? " " : "  ";
	const room = Math.min(ROW_CALL_WIDTH, paint.width - visibleWidth(head) - visibleWidth(job.note) - 4);
	const shown = options.inline === false || room < MIN_HEADER_CALL_WIDTH ? "" : oneLine(command, room);
	const inline = shown === "" ? "" : (codeLines(shown, job.call.language, paint)[0] ?? "");
	const lines = plainCode(command);

	return {
		row: `${head}${gap}${inline === "" ? "" : `${inline}  `}${theme.fg("dim", job.note)}`,
		whole: lines.length <= 1 && shown === (lines[0] ?? ""),
	};
}

export function jobHead(job: DisplayJob, paint: Paint) {
	return jobHeadParts(job, paint).row;
}

export function jobCommandRows(job: DisplayJob, paint: Paint) {
	const command = job.call.code ?? "";

	if (!paint.expanded || !command.trimEnd().includes("\n")) return [];

	return codeLines(command, job.call.language, paint).map((line) => `  ${line}`);
}
