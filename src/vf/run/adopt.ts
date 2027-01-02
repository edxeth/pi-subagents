import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveProjectRoot } from "../../cache-paths.ts";
import { operatorStopText, SUBAGENT_RESULT_MESSAGE_TYPE } from "../../child-run/outcome-report.ts";
import { moduleEvaluation, runningSubagents, widgetManager } from "../../child-run/state.ts";
import { traceSubagentLaunch } from "../../trace.ts";
import { noteQuietStop } from "../../operator-stop/quiet-stop.ts";
import { tryAcquireSlots } from "../../child-run/spawn-width.ts";
import { parentMessageSink } from "../../messaging/parent-delivery.ts";
import { showSessionNotice, type Warn, warnOperator } from "../../session/session-notice.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import {
	acceptedOperatorStop,
	isVerifiedRunOrphaned,
	LegacyVerifiedRunError,
	listVerifiedRuns,
	respawnVerifiedSupervisor,
	verifiedRunsBaseDir,
	waitForVerifiedRunResult,
} from "./client.ts";
import { ADOPTED_REPORT_WINDOW, claimVerifiedRunDelivery, type DeliveryRecipient } from "./result-delivery.ts";
import { readVerifiedRunDeliveryReceipt } from "./run-leases.ts";
import { authorizedRecipientIds } from "./run-recipients.ts";
import { provenanceNoticeText, verifiedRunToSubagentResult } from "./run-report.ts";
import { trackVerifiedRun, verifiedRunChildId, verifiedRunRecord } from "./run-tracking.ts";
import { isTerminalRunState, readVerifiedRunManifest, type VerifiedRunManifest } from "./types.ts";

const noticedRunDirs = new Set<string>();

declare global {
	var piSubagentsShownLegacyRefusalsV1: Set<string> | undefined;
}

const shownLegacyRefusals = (globalThis.piSubagentsShownLegacyRefusalsV1 ??= new Set());

type AdoptionAction =
	| "delivered"
	| "watching"
	| "respawned"
	| "already-delivered"
	| "already-tracked"
	| "awaiting-origin"
	| "lease-held"
	| "rotated"
	| "unconfirmed"
	| "foreign"
	| "legacy-refused";

interface AdoptedRunOutcome {
	runDir: string;
	runId: string;
	action: AdoptionAction;
}

interface AdoptVerifiedRunsOptions extends Pick<DeliveryRecipient, "sessionId"> {
	sessionFile?: string;
	triggerTurn?: boolean;
	updateWidget?: () => void;
	notify?: (message: string) => boolean;
}

interface Adoption {
	pi: Pick<ExtensionAPI, "sendMessage">;
	options: AdoptVerifiedRunsOptions;
	runDir: string;
	authorized: boolean;
}

const UNCLAIMED_ACTIONS = {
	delivered: "already-delivered",
	rotated: "rotated",
	"live-lease": "lease-held",
} as const satisfies Record<string, AdoptionAction>;

export async function adoptVerifiedRuns(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cwd: string,
	options: AdoptVerifiedRunsOptions,
) {
	const outcomes: AdoptedRunOutcome[] = [];

	for (const runDir of listVerifiedRuns(verifiedRunsBaseDir(cwd))) {
		let manifest: VerifiedRunManifest;

		try {
			manifest = readVerifiedRunManifest(runDir);
		} catch (error) {
			traceSubagentLaunch("verified-run.unreadable", { runDir, error: String(error) });
			continue;
		}

		const { runId } = manifest;

		if (resolveProjectRoot(manifest.request.sourceRepo) !== resolveProjectRoot(cwd)) {
			outcomes.push({ runDir, runId, action: "foreign" });
			continue;
		}

		const authorized = authorizedRecipientIds(manifest).includes(options.sessionId);
		const adoption = { pi, options, runDir, authorized };

		const action = isTerminalRunState(manifest.state)
			? // oxlint-disable-next-line no-await-in-loop -- sequential: one run's delivery handshake completes before the next run's lease is taken.
				await adoptEndedRun(adoption, manifest)
			: adoptLiveRun(adoption, manifest);

		outcomes.push({ runDir, runId, action });
	}

	return outcomes;
}

async function adoptEndedRun(adoption: Adoption, manifest: VerifiedRunManifest) {
	const { options, runDir } = adoption;

	if (isVerifiedRunOrphaned(manifest)) replaceSupervisor(runDir);

	if (readVerifiedRunDeliveryReceipt(runDir)?.sessionId === options.sessionId) return "already-delivered";

	if (adoption.authorized) return deliverReport(adoption, manifest);
	noticeOnce(adoption, manifest);

	return "awaiting-origin";
}

function adoptLiveRun(adoption: Adoption, manifest: VerifiedRunManifest) {
	const { options, runDir } = adoption;

	if ([...runningSubagents.values()].some((running) => running.verifiedRunDir === runDir)) return "already-tracked";

	const replacement = isVerifiedRunOrphaned(manifest) ? replaceSupervisor(runDir) : undefined;

	if (replacement?.refusal) {
		const key = `${options.sessionId}\0${runDir}`;

		if (!shownLegacyRefusals.has(key) && options.notify?.(replacement.refusal)) shownLegacyRefusals.add(key);

		return "legacy-refused";
	}

	watchAdoptedRun(adoption, manifest);

	return replacement?.respawned ? "respawned" : "watching";
}

function replaceSupervisor(runDir: string) {
	try {
		respawnVerifiedSupervisor(runDir);

		return { respawned: true, refusal: undefined };
	} catch (error) {
		if (error instanceof LegacyVerifiedRunError) return { respawned: false, refusal: error.message };

		// WARNING: another session may have replaced the supervisor meanwhile, so the run is watched whatever this error says.
		traceSubagentLaunch("verified-run.supervisor-not-replaced", { runDir, error: String(error) });

		return { respawned: false, refusal: undefined };
	}
}

function startTimeOf(manifest: VerifiedRunManifest) {
	return Date.parse(manifest.createdAt) || Date.now();
}

function watchAdoptedRun(adoption: Adoption, manifest: VerifiedRunManifest) {
	const { options, runDir, authorized } = adoption;
	const { request, runId } = manifest;

	const running = verifiedRunRecord(runId, runDir, {
		name: request.name,
		task: request.taskPrompt,
		title: request.title,
		agent: request.agent,
		deliveryState: "detached",
		blocking: false,
		async: true,
		startTime: startTimeOf(manifest),
		sessionFile: request.candidates[0]?.sessionFile ?? "",
		verifiedRunCancelDenied: !authorized,
	});

	const heldSlots = authorized ? request.candidateCount : 0;
	// WARNING: running candidates are a fact, not a request: they take their slots even above a limit lowered since their launch.
	tryAcquireSlots(heldSlots, null);

	const watch = awaitAdoptedRun(adoption, manifest, running).finally(() => {
		runningSubagents.delete(running.id);
		options.updateWidget?.();
	});

	trackVerifiedRun(running, watch, heldSlots);
	options.updateWidget?.();
}

async function awaitAdoptedRun(adoption: Adoption, manifest: VerifiedRunManifest, running: RunningSubagent) {
	const { runDir } = adoption;
	const { request, runId } = manifest;
	const { signal } = moduleEvaluation.polls;
	const launched = { name: request.name, task: request.taskPrompt };
	let final: VerifiedRunManifest;

	try {
		final = await waitForVerifiedRunResult(runDir, { signal });
	} catch (error) {
		// WARNING: this catch is load-bearing: an unhandled rejection from the shutdown-aborted watch kills live `-p` sessions at exit.
		if (!signal.aborted) traceSubagentLaunch("verified-run.watch-failed", { runDir, error: String(error) });

		return {
			...launched,
			summary:
				`[llm-as-a-verifier ${runId}: this session stopped watching; ` +
				`the detached run continues and its report stays with the run (${runDir})]`,
			exitCode: 0,
			elapsed: (Date.now() - running.startTime) / 1000,
			sessionFile: request.candidates[0]?.sessionFile,
		} satisfies SubagentResult;
	}

	const result: SubagentResult = verifiedRunToSubagentResult(final, runDir, launched, running.startTime);

	// WARNING: a subagent_wait on this run builds its own answer from these two, and must name the same end as the report.
	if (final.state === "cancelled") result.verifiedRunCancelled = true;
	running.operatorStop = acceptedOperatorStop(runDir, running.operatorStop);

	if (adoption.authorized) await deliverReport(adoption, final);
	else noticeOnce(adoption, final);

	return result;
}

async function deliverReport(adoption: Adoption, manifest: VerifiedRunManifest) {
	const { options, runDir } = adoption;
	const recipient = { sessionId: options.sessionId, sessionFile: options.sessionFile };
	const delivery = claimVerifiedRunDelivery(runDir, manifest, recipient, ADOPTED_REPORT_WINDOW);

	if (!delivery.claimed) return UNCLAIMED_ACTIONS[delivery.reason];
	sendReport(adoption, manifest, delivery.deliveryId);

	return (await delivery.settle()) ? "delivered" : "unconfirmed";
}

function sendReport({ pi, options, runDir }: Adoption, manifest: VerifiedRunManifest, deliveryId: string) {
	const { request, runId } = manifest;
	const launched = { name: request.name, task: request.taskPrompt };
	const result: SubagentResult = verifiedRunToSubagentResult(manifest, runDir, launched, startTimeOf(manifest));
	const id = verifiedRunChildId(runId);
	const operatorStop = acceptedOperatorStop(runDir);
	const stopped = operatorStop !== undefined && manifest.state === "cancelled";

	if (operatorStop?.wake === false) noteQuietStop();

	pi.sendMessage(
		{
			customType: SUBAGENT_RESULT_MESSAGE_TYPE,
			content: result.summary + operatorStopText(operatorStop, stopped ? "stopped" : "as-it-ended"),
			display: true,
			details: {
				...launched,
				id,
				agent: request.agent,
				mode: "background",
				status: manifest.state === "completed" ? "completed" : stopped ? "cancelled" : "failed",
				stoppedByOperator: stopped || undefined,
				deliveryState: "detached",
				parentClosePolicy: "continue",
				async: true,
				exitCode: result.exitCode,
				elapsed: result.elapsed,
				sessionFile: manifest.result?.selection?.winnerSessionFile ?? request.candidates[0]?.sessionFile,
				verifiedRunId: runId,
				deliveryId,
				errorMessage: result.errorMessage,
			},
		},
		{ triggerTurn: (options.triggerTurn ?? true) && operatorStop?.wake !== false, deliverAs: "steer" },
	);
}

function noticeOnce({ pi, options, runDir }: Adoption, manifest: VerifiedRunManifest) {
	const content = provenanceNoticeText(manifest, runDir);

	if (content === null || noticedRunDirs.has(runDir)) return;

	pi.sendMessage(
		{
			customType: SUBAGENT_RESULT_MESSAGE_TYPE,
			content,
			display: true,
			details: {
				provenance: true,
				id: verifiedRunChildId(manifest.runId),
				verifiedRunId: manifest.runId,
				sessionId: options.sessionId,
			},
		},
		{ triggerTurn: false, deliverAs: "steer" },
	);
	noticedRunDirs.add(runDir);
}

const NOTICE_SOURCE = "verified-run";

export function adoptVerifiedRunsAtSessionStart(pi: ExtensionAPI, ctx: ExtensionContext, warn: Warn) {
	const { cwd, sessionManager } = ctx;

	adoptVerifiedRuns(parentMessageSink(pi), cwd, {
		sessionId: sessionManager.getSessionId(),
		// WARNING: a `pi -p` process has its own prompt; a second turn at its start crashes extensions that hold stale contexts.
		triggerTurn: ctx.mode !== "print",
		sessionFile: sessionManager.getSessionFile(),
		updateWidget: () => widgetManager.update(),
		notify: (message) => showSessionNotice(ctx, message, "warning", NOTICE_SOURCE),
	}).catch((error: Error) => {
		warnOperator(ctx, warn, `Could not adopt verified runs in ${cwd}: ${error.message}`, NOTICE_SOURCE);
	});
}
