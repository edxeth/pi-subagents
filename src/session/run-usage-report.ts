import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { atomicWriteFileSync } from "../vf/supervisor/atomic-write.ts";
import { type ModelUsage, runUsagePath, sumPiCountedUsage } from "./run-usage.ts";
import { parseJson } from "./session-json.ts";
import { isVerifierAttemptSession } from "./verifier-attempt-marker.ts";

interface ChildRunUsage {
	runId: string;
	sessionId: string;
	counted: number;
	sums: ModelUsage[];
	written: string;
}

declare global {
	var piSubagentsChildRunUsageV1: ChildRunUsage | undefined;
}

// WARNING: drop message text and tool details: the report holds numbers only, also for a no-session child.
function usageFieldsOf(entry: SessionEntry) {
	return parseJson(JSON.stringify(entry, (key, value) => (key === "content" || key === "details" ? undefined : value)));
}

function startCounting(sessionFile: string, ctx: ExtensionContext) {
	const earlier = globalThis.piSubagentsChildRunUsageV1;
	const sessionId = ctx.sessionManager.getSessionId();

	// WARNING: a /reload starts the same session again; restarting the count would report the run twice.
	if (earlier?.sessionId === sessionId) return;

	// WARNING: a report left by an earlier process of this session is not this run's; its parent would count it again.
	if (!earlier) rmSync(runUsagePath(sessionFile), { force: true });

	// WARNING: count from what Pi loaded, after it dropped torn lines and migrated the file: never from line offsets.
	globalThis.piSubagentsChildRunUsageV1 = {
		runId: earlier?.runId ?? randomUUID(),
		sessionId,
		counted: ctx.sessionManager.getEntries().length,
		sums: earlier?.sums ?? [],
		written: earlier?.written ?? "",
	};
}

function report(sessionFile: string, ctx: ExtensionContext) {
	const run = globalThis.piSubagentsChildRunUsageV1;

	if (!run || run.sessionId !== ctx.sessionManager.getSessionId()) return;
	const entries = ctx.sessionManager.getEntries();

	run.sums = sumPiCountedUsage(entries.slice(run.counted).map(usageFieldsOf), run.sums);
	run.counted = entries.length;
	// WARNING: all sums, unfiltered: the parent adds a wrap-up's sums to them and filters only the total (billedUsage).
	const text = JSON.stringify({ runId: run.runId, records: run.sums });

	if (text === run.written) return;
	atomicWriteFileSync(runUsagePath(sessionFile), text);
	run.written = text;
}

export function installRunUsageReport(pi: Pick<ExtensionAPI, "on">, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	// WARNING: the parent never collects a verifier candidate's report, so a candidate writes none.
	if (!sessionFile || isVerifierAttemptSession(sessionFile)) return;

	pi.on("session_start", (_event, ctx) => startCounting(sessionFile, ctx));
	// WARNING: Pi persists a message after its message_end handlers; turn_end sees it.
	pi.on("turn_end", (_event, ctx) => report(sessionFile, ctx));
	pi.on("agent_settled", (_event, ctx) => report(sessionFile, ctx));
	pi.on("session_shutdown", (_event, ctx) => report(sessionFile, ctx));
}

export function resetRunUsageReportForTest() {
	globalThis.piSubagentsChildRunUsageV1 = undefined;
}
