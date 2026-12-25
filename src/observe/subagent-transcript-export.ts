import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getTranscriptExportsRoot } from "../cache-paths.ts";
import { childLabel, type ObservedChild } from "./child-state-health.ts";
import {
	pruneTranscriptExports,
	removeObserverTranscriptExports,
	TRANSCRIPT_EXPORT_MAX_AGE_MS,
	TRANSCRIPT_EXPORTS_MAX_BYTES,
	transcriptExportPath,
} from "./transcript-export-lifetime.ts";
import { type ChildStateRead, readChildStateSidecar } from "../child-state/child-state-sidecar.ts";
import { SUBAGENT_STATUS_TOOL_NAME } from "../tools/tool-names.ts";

export interface TranscriptObserver {
	cwd: string;
	sessionId: string;
}

const HOUR_MS = 3_600_000;

const MIB = 1024 * 1024;

export const NO_TRANSCRIPT = "not available: this child runs with no-session and writes no transcript.";

export const NO_TRANSCRIPT_YET = "no transcript yet: Pi writes the session file after the child's first reply.";

export function writesNoTranscript(child: ObservedChild, read: ChildStateRead) {
	return child.noSession || (read.kind === "ok" && !read.state.transcript);
}

interface TranscriptView {
	body: string;
	fingerprint: string;
}

function formatSize(bytes: number) {
	return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function formatMiBUp(bytes: number) {
	return `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;
}

export async function transcriptView(
	child: ObservedChild,
	observer: TranscriptObserver,
	now: number,
	signal?: AbortSignal,
) {
	const label = childLabel(child);
	const read = readChildStateSidecar(child.sessionFile);

	if (writesNoTranscript(child, read)) {
		const body = `${label} transcript: ${NO_TRANSCRIPT} Use its summary, ${SUBAGENT_STATUS_TOOL_NAME}({ who }).`;

		return { body, fingerprint: "no-session" } satisfies TranscriptView;
	}

	const { TOOL_RESULT_CAP_BYTES, writeTranscriptExport } = await import("./transcript-export.ts");

	if (signal?.aborted)
		return {
			body: `${label} transcript: not exported: the call was cancelled.`,
			fingerprint: "cancelled",
		} satisfies TranscriptView;
	const path = transcriptExportPath(observer.cwd, observer.sessionId, child, now);

	const exported = writeTranscriptExport(
		{
			sessionFile: child.sessionFile,
			branchMove: read.kind === "ok" ? read.state.branchMove : undefined,
			child: { id: child.id, name: child.name, agent: child.agent },
		},
		path,
		now,
		TRANSCRIPT_EXPORTS_MAX_BYTES,
	);

	if (exported.kind === "missing") {
		const body = `${label} transcript: ${NO_TRANSCRIPT_YET}`;

		return { body, fingerprint: "missing" } satisfies TranscriptView;
	}

	if (exported.kind === "too-large") {
		const body =
			`${label} transcript: not exported: the export would take ${formatMiBUp(exported.bytes)}, ` +
			`over the ${exported.maxBytes / MIB} MiB limit on a project's transcript exports. Use steps, search or open instead.`;

		return { body, fingerprint: `too-large:${exported.bytes}` } satisfies TranscriptView;
	}

	pruneTranscriptExports(getTranscriptExportsRoot(observer.cwd), now, path);
	const cut = exported.cappedToolResults > 0 ? ` (${exported.cappedToolResults} cut)` : "";

	const body = [
		`${label} transcript exported to ${path}`,
		`${exported.records} records, ${formatSize(exported.bytes)}, JSON lines: a header line, then one record per step along the active branch. ` +
			`Thinking and system material are left out; tool results over ${TOOL_RESULT_CAP_BYTES / 1024} KiB keep their head and tail around a marker${cut}.`,
		`For a large export, give the path and one question to a reader subagent instead of reading it yourself.`,
		`The file is removed when this session ends, or after ${TRANSCRIPT_EXPORT_MAX_AGE_MS / HOUR_MS} hours.`,
	].join("\n");

	return { body, fingerprint: path } satisfies TranscriptView;
}

export function registerTranscriptExportCleanup(pi: ExtensionAPI) {
	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "reload") return;

		removeObserverTranscriptExports(ctx.cwd, ctx.sessionManager.getSessionId());
		pruneTranscriptExports(getTranscriptExportsRoot(ctx.cwd), Date.now());
	});
}
