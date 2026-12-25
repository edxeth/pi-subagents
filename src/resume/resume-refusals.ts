import { agentTag } from "../agents/agent-tag.ts";
import { readSubagentTimeoutSidecar } from "../child-run/timeout/timeout-sidecar.ts";
import { verifiedRunDirectory } from "../launch-contract/child-launch-env.ts";
import { herdrAppRequiredMessage, muxSetupHint } from "../mux.ts";
import { endedUnderContextPressure } from "../session/completion-reason.ts";
import type { ResumeMode } from "../session/session-files.ts";
import type { RunningSubagent } from "../types.ts";
import { assertNotVerifierAttemptSession } from "../vf/run/attempt-session.ts";
import { matchSessionFile, type SessionMatch } from "./resume-starts.ts";

export type ResumeRequester = "model" | "operator";

function assertModelMayResume(sessionFile: string) {
	if (endedUnderContextPressure(sessionFile)) {
		throw new Error(
			"This sub-agent stopped early as instructed by its context-warning policy, and its context window is spent. " +
				"Resuming gives it no room to work. Launch a fresh sub-agent with the remaining work instead.",
		);
	}

	const timedOut = readSubagentTimeoutSidecar(sessionFile);

	if (!timedOut?.blocksResume) return;
	const limitDescription = timedOut.kind === "idle-timeout" ? "limit for time without output" : "time limit";
	throw new Error(
		`The system stopped this sub-agent because it went past its ${limitDescription}. ` +
			"Its agent file does not allow a resume after that. Start a new sub-agent with a smaller task instead.",
	);
}

export function assertResumeAllowed(request: { sessionFile: string; requestedBy: ResumeRequester }) {
	// WARNING: README lets the operator resume a spent or resume-blocked session; only the model is refused.
	if (request.requestedBy === "model") assertModelMayResume(request.sessionFile);

	assertNotVerifierAttemptSession(request.sessionFile, process.cwd());
	const verifiedRunDir = verifiedRunDirectory();

	if (verifiedRunDir) {
		throw new Error(
			`Session ${request.sessionFile} cannot be resumed from an attempt of the llm-as-a-verifier run in ${verifiedRunDir}; ` +
				"attempts do not resume sessions. Start a new launch of the agent for follow-up work.",
		);
	}
}

export interface PaneAvailability {
	isMuxAvailable(): boolean;
	isHerdrAppSetup(): boolean;
}

export function assertResumePaneAvailable(
	mode: ResumeMode,
	hasUI: boolean,
	agentName: string,
	availability: PaneAvailability,
) {
	if (mode !== "interactive") return;

	if (hasUI) {
		if (!availability.isHerdrAppSetup()) throw new Error(herdrAppRequiredMessage([agentName]));

		return;
	}

	if (!availability.isMuxAvailable()) {
		throw new Error(`Interactive subagents need a herdr-core terminal. ${muxSetupHint()}`);
	}
}

export type RequestedSession = Parameters<typeof matchSessionFile>[0];

function unknownMatchRefusal(requested: RequestedSession, other: string, owner: string, match: SessionMatch) {
	if (match.kind !== "unknown") return undefined;

	return (
		`Cannot resume session ${requested.path}: whether it is the session file ${other} of ${owner} is unknown, because that file cannot be checked (${match.reason}). ` +
		"Resuming it could start a second child on one session, so nothing was started."
	);
}

export function assertResumeSessionNotRunning(
	runningSubagents: ReadonlyMap<string, RunningSubagent>,
	requested: RequestedSession,
) {
	for (const existing of runningSubagents.values()) {
		if (!existing.sessionFile) continue;
		const match = matchSessionFile(requested, existing.sessionFile);
		const owner = `the running child "${existing.name}" with id ${existing.id}`;
		const unknown = unknownMatchRefusal(requested, existing.sessionFile, owner, match);

		if (unknown) throw new Error(`${unknown} Use subagent_kill first or wait for it to complete.`);

		if (match.kind === "same") {
			throw new Error(
				`Session "${existing.name}" ${agentTag(existing.agent ?? "subagent")} is already running with id ${existing.id}. ` +
					"Use subagent_kill first or wait for it to complete.",
			);
		}
	}
}

export function assertResumeTargetsEndedSession(callerSessionFile: string | undefined, requested: RequestedSession) {
	if (!callerSessionFile) return;
	const match = matchSessionFile(requested, callerSessionFile);
	const unknown = unknownMatchRefusal(requested, callerSessionFile, "this session itself", match);

	if (unknown) throw new Error(unknown);

	if (match.kind === "same") {
		throw new Error(
			`Session ${requested.path} is this session itself, and its process is still running. Launch a subagent for the work instead.`,
		);
	}
}
