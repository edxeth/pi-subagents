import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { childSessionFile, launchedRunUsageFile } from "../launch-contract/child-launch-env.ts";
import { type ModelUsage, sumPiCountedUsage } from "./run-usage.ts";
import { parseJson } from "./session-json.ts";
import { replaceSidecar } from "./session-sidecars.ts";
import { isVerifierAttemptSession } from "./verifier-attempt-marker.ts";

interface ChildRunUsage {
	sessionId: string;
	counted: number;
	sums: ModelUsage[];
	written: string;
}

type RunSession = Pick<ExtensionContext["sessionManager"], "getEntries" | "getSessionId">;

declare global {
	var piSubagentsChildRunUsageV2: ChildRunUsage | undefined;
}

// WARNING: drop message text and tool details: the report holds numbers only, also for a no-session child.
function usageFieldsOf(entry: SessionEntry) {
	return parseJson(JSON.stringify(entry, (key, value) => (key === "content" || key === "details" ? undefined : value)));
}

function startCounting(session: RunSession) {
	const earlier = globalThis.piSubagentsChildRunUsageV2;
	const sessionId = session.getSessionId();

	// WARNING: a new session in the same process keeps the sums: the parent collects one report per launched process (ADR 0010).
	// WARNING: a /reload starts the same session again; restarting the count would report the run twice.
	if (earlier?.sessionId === sessionId) return;

	// WARNING: count from what Pi loaded, after it dropped torn lines and migrated the file: never from line offsets.
	globalThis.piSubagentsChildRunUsageV2 = {
		sessionId,
		counted: session.getEntries().length,
		sums: earlier?.sums ?? [],
		written: earlier?.written ?? "",
	};
}

function report(reportFile: string, session: RunSession) {
	const run = globalThis.piSubagentsChildRunUsageV2;

	if (!run || run.sessionId !== session.getSessionId()) return;
	const entries = session.getEntries();

	run.sums = sumPiCountedUsage(entries.slice(run.counted).map(usageFieldsOf), run.sums);
	run.counted = entries.length;
	// WARNING: all sums, unfiltered: the parent adds a wrap-up's sums to them and filters only the total (billedUsage).
	const text = JSON.stringify({ records: run.sums });

	if (text === run.written) return;
	replaceSidecar(reportFile, text);
	run.written = text;
}

export function installRunUsageReport(pi: Pick<ExtensionAPI, "on">, env: NodeJS.ProcessEnv = process.env) {
	const reportFile = launchedRunUsageFile(env);
	const sessionFile = childSessionFile(env);

	// WARNING: no file named means a parent that collects none (an older parent, a verifier candidate): write nothing.
	if (!reportFile || (sessionFile && isVerifierAttemptSession(sessionFile))) return { flush() {} };

	// WARNING: the session manager, never the context: a context goes stale after session replacement and throws.
	let session: RunSession | undefined;

	const take = (ctx: ExtensionContext) => {
		session = ctx.sessionManager;
		report(reportFile, session);
	};

	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager;
		startCounting(session);
	});
	// WARNING: Pi persists a message after its message_end handlers; turn_end sees it.
	pi.on("turn_end", (_event, ctx) => take(ctx));
	pi.on("agent_settled", (_event, ctx) => take(ctx));
	pi.on("session_shutdown", (_event, ctx) => take(ctx));

	return {
		// WARNING: Pi appends an assistant message at its message_end, before the tools of that message run: a tool that publishes an outcome sees it.
		flush() {
			if (session) report(reportFile, session);
		},
	};
}
