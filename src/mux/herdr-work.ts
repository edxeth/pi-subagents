import { createHash } from "node:crypto";
import { createRenewingWorkReporter } from "../runtime/renewing-work-reporter.ts";
import type { WorkReporter } from "../runtime/work-reporting.ts";
import { type CliJsonObject, isCliJsonObject, numberField, stringField } from "./cli-json.ts";
import { runHerdrJsonAsync } from "./herdr.ts";

const TOKEN = "pi_subagents_work_v1";

const SOURCE = "pi-subagents:work-v1";

const TTL_MS = 30_000;

export type SessionContext = { mode: string; sessionManager: { getSessionFile(): string | undefined } };

type HerdrCall = (args: string[], env: NodeJS.ProcessEnv) => Promise<CliJsonObject>;

/**
 * Open an optional reporter only inside the owning TUI pane. No socket paths or native dependencies.
 * Returns undefined only for environments that can never report (the guards above);
 * reachability failures reject so work-reporting can retry instead of silently
 * disabling delegated-work reporting for the rest of the session.
 */
/** Work reporting needs a TUI child running inside a herdr pane. */
function paneContextBlocksWorkReporting(ctx: SessionContext, environment: NodeJS.ProcessEnv): boolean {
	return ctx.mode !== "tui" || environment.HERDR_ENV !== "1" || !environment.HERDR_PANE_ID;
}

/** A non-herdr mux preference disables herdr work reporting outright. */
function muxPreferenceBlocksWorkReporting(environment: NodeJS.ProcessEnv): boolean {
	const preference = environment.PI_SUBAGENT_MUX?.trim().toLowerCase();

	if (preference && preference !== "herdr") return true;

	// An interactive child must name its own surface; headless children cannot
	// borrow their parent's inherited pane context, even under custom flags.
	if (environment.PI_SUBAGENT_NAME && environment.PI_SUBAGENT_SURFACE !== environment.HERDR_PANE_ID) return true;

	return false;
}

/** Protocol 22 is the verified source-scoped TTL contract. Older servers remain usable for launches, just without optional work metadata. */
function assertServerAcceptsWorkMetadata(status: Awaited<ReturnType<HerdrCall>>): void {
	const protocol = numberField(status, "protocol");

	if (status.running !== true || status.compatible !== true || protocol === undefined || protocol < 22) {
		throw new Error(
			`herdr server not accepting work metadata (running=${JSON.stringify(status.running)} compatible=${JSON.stringify(status.compatible)} protocol=${JSON.stringify(status.protocol)})`,
		);
	}
}

export async function createHerdrWorkReporter(
	ctx: SessionContext,
	environment: NodeJS.ProcessEnv = process.env,
	run: HerdrCall = runHerdrJsonAsync,
): Promise<WorkReporter | undefined> {
	const session = ctx.sessionManager.getSessionFile();

	if (!session || paneContextBlocksWorkReporting(ctx, environment)) return undefined;

	if (muxPreferenceBlocksWorkReporting(environment)) return undefined;

	const env = { ...environment };
	// Everything from here on is transient: the server may be restarting, busy
	// past the CLI timeout, or one update away from protocol 22. Rejecting lets
	// work-reporting retry on a later flush; its catch keeps Pi unbroken.
	const status = await run(["status", "server", "--json"], env);

	assertServerAcceptsWorkMetadata(status);

	const current = await run(["pane", "current", "--current"], env);
	const pane = isCliJsonObject(current.result) ? currentPaneId(current.result) : undefined;

	if (!pane) throw new Error("herdr current-pane lookup returned no pane");

	return makeReporter(pane, session, (args) => run(args, env));
}

function currentPaneId(result: CliJsonObject): string | undefined {
	return isCliJsonObject(result.pane) ? stringField(result.pane, "pane_id") : undefined;
}

function makeReporter(pane: string, session: string, call: (args: string[]) => Promise<CliJsonObject>): WorkReporter {
	// Herdr normalizes token values to 80 characters. A full SHA-256 digest
	// keeps session ownership without transporting an unbounded path.
	const sessionHash = createHash("sha256").update(session, "utf8").digest("base64url");
	const prefix = ["pane", "report-metadata", pane, "--source", SOURCE, "--ttl-ms", String(TTL_MS)];

	return createRenewingWorkReporter(
		async (count) => {
			await call([...prefix, "--token", `${TOKEN}=${sessionHash}:${count}:${Date.now() + TTL_MS}`]);
		},
		async () => {
			await call([...prefix, "--clear-token", TOKEN]);
		},
	);
}
