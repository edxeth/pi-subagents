import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonObject } from "../../session/session-json.ts";

const TRACE_LOG_ENV = "PI_SUBAGENT_TRACE_LOG";

export function traceSubagentLaunch(event: string, details: JsonObject) {
	const logPath = process.env[TRACE_LOG_ENV]?.trim();

	if (!logPath) return;

	try {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`);
	} catch {}
}
