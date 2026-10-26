import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { getTranscriptExportsRoot } from "../artifact-storage.ts";
import type { ObservedChild } from "../runtime/child-observation.ts";
import {
	pruneTranscriptExports,
	removeObserverTranscriptExports,
	TRANSCRIPT_EXPORT_MAX_AGE_MS,
	TRANSCRIPT_EXPORTS_MAX_BYTES,
	transcriptExportPath,
} from "../runtime/transcript-export-lifetime.ts";
import { readChildStateSidecar } from "../session/child-state-sidecar.ts";

/**
 * The reading guide: a skill file shipped in the package (`pi.skills` in
 * package.json). Its frontmatter sets `disable-model-invocation: true`, so Pi
 * lists it in no system prompt; the transcript view hands out its path.
 */
export const TRANSCRIPT_READING_GUIDE = fileURLToPath(
	new URL("../../skills/pi-subagents-transcript-reading/SKILL.md", import.meta.url),
);

/** The session that asks for the export: exports are filed under its id and removed when it ends. */
export interface TranscriptObserver {
	cwd: string;
	sessionId: string;
}

const HOUR_MS = 3_600_000;

const MIB = 1024 * 1024;

/** What the status tool shows for the transcript level, and what it depends on. */
interface TranscriptView {
	body: string;
	fingerprint: string;
}

function formatSize(bytes: number): string {
	return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** MiB rounded up to a tenth, so a size just over a limit never reads as equal to it. */
function formatMiBUp(bytes: number): string {
	return `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;
}

/**
 * The transcript level of `subagent_status`: write a filtered export of the
 * child's session and return its path and the reading guide's path. A
 * `no-session` child writes no transcript, so it has none to export. An
 * export over the project's size bound is refused and leaves no file. The
 * fingerprint is the new file's path, so an export never reads as unchanged.
 * The export writer loads on first use: this module is on the startup path.
 */
export async function transcriptView(
	child: ObservedChild,
	observer: TranscriptObserver,
	now: number,
): Promise<TranscriptView> {
	const label = `${child.name} [${child.id}]`;
	const read = readChildStateSidecar(child.sessionFile);
	const state = read.kind === "ok" ? read.state : undefined;

	if (child.noSession || state?.transcript === false) {
		const body = `${label} transcript: not available: this child runs with no-session and writes no transcript. Use detail "status".`;

		return { body, fingerprint: "no-session" };
	}

	const { TOOL_RESULT_CAP_BYTES, writeTranscriptExport } = await import("../session/transcript-export.ts");
	const path = transcriptExportPath(observer.cwd, observer.sessionId, child, now);

	const exported = writeTranscriptExport(
		{
			sessionFile: child.sessionFile,
			branchMove: state?.branchMove,
			child: { id: child.id, name: child.name, agent: child.agent },
		},
		path,
		now,
		TRANSCRIPT_EXPORTS_MAX_BYTES,
	);

	if (exported.kind === "missing") {
		const body = `${label} transcript: no transcript yet: Pi writes the session file after the child's first reply.`;

		return { body, fingerprint: "missing" };
	}

	if (exported.kind === "too-large") {
		const body =
			`${label} transcript: not exported: the export would take ${formatMiBUp(exported.bytes)}, ` +
			`over the ${exported.maxBytes / MIB} MiB limit on a project's transcript exports. Use detail "steps" instead.`;

		return { body, fingerprint: `too-large:${exported.bytes}` };
	}

	pruneTranscriptExports(getTranscriptExportsRoot(observer.cwd), now, { keep: path });
	const cut = exported.cappedToolResults > 0 ? ` (${exported.cappedToolResults} cut)` : "";

	const body = [
		`${label} transcript exported to ${path}`,
		`${exported.records} records, ${formatSize(exported.bytes)}, JSON lines: a header line, then one record per step along the active branch. ` +
			`Thinking and system material are left out; tool results over ${TOOL_RESULT_CAP_BYTES / 1024} KiB keep their head and tail around a marker${cut}.`,
		`Reading guide: ${TRANSCRIPT_READING_GUIDE}. Read it before the export. For a large export, give the path and one question to a reader subagent instead of reading it yourself.`,
		`The file is removed when this session ends, or after ${TRANSCRIPT_EXPORT_MAX_AGE_MS / HOUR_MS} hours.`,
	].join("\n");

	return { body, fingerprint: path };
}

/**
 * Remove this session's exports when it ends, and bound the rest of the
 * project's. A reload keeps them: the session goes on.
 */
export function registerTranscriptExportCleanup(pi: ExtensionAPI): void {
	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "reload") return;

		removeObserverTranscriptExports(ctx.cwd, ctx.sessionManager.getSessionId());
		pruneTranscriptExports(getTranscriptExportsRoot(ctx.cwd), Date.now());
	});
}
