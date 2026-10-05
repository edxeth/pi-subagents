import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonObject } from "../session/session-json.ts";

// Trace details are write-only diagnostic payloads: they are only JSON.stringify'd, never read back.
// Callers serialize their own domain shapes into this JSON record at the call site, so the trace
// boundary itself never decodes or trusts the values.
export function traceSubagentLaunch(event: string, details: JsonObject): void {
	const logPath = process.env.PI_SUBAGENT_TRACE_LOG?.trim();

	if (!logPath) return;

	try {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`);
	} catch {
		// Tracing is best-effort and must never break subagent launch.
	}
}
