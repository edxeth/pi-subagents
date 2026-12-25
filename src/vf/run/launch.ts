import { confineToVerifiedRun } from "../../launch-contract/child-launch-env.ts";
import { isJsonObject, parseJson } from "../../session/session-json.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { buildParentEnvSnapshot } from "../../launch/process/child-env.ts";
import { buildBackgroundLaunchPlan } from "../../launch/process/background.ts";
import type { ChildTask } from "../../launch/process/child-pi-args.ts";
import type { SubagentLaunchContext } from "../../launch/prep.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import type { Checkout } from "../../worktree/paths.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../../tools/tool-names.ts";
import type { SubagentParamsInput, WatchedSubagent } from "../../types.ts";
import { trustedAgentProjectCwd } from "../../agents/project-agent-trust.ts";
import { VerifierCandidatesError } from "../../agents/verifier-candidates.ts";
import { resolveVerifiedFanOutLaunch, VerifierCriteriaError } from "../criteria.ts";
import { resolveVerifierModel, VerifierProfileError } from "../verifier-profile.ts";
import { handOverAttemptClaims } from "./attempt-claims.ts";
import { newRunId } from "./run-id.ts";
import {
	type AttemptLaunchSnapshot,
	attemptWorktree,
	createAttemptWorktrees,
	describeAttemptSource,
	discardAttemptsAndThrow,
	type PlannedAttempt,
	planAttempts,
	resolveAttemptPaths,
	takeAttemptLaunchSnapshot,
} from "./attempt-provision.ts";
import { startVerifiedRun, verifiedRunDirFor, verifiedRunsBaseDir } from "./client.ts";
import { awaitLaunchedRun } from "./launched-run-watch.ts";
import type { DeliveryRecipient } from "./result-delivery.ts";
import { resolveAuthorizedRecipients } from "./run-recipients.ts";
import { trackVerifiedRun, verifiedRunRecord } from "./run-tracking.ts";
import { writeVerifierAttemptSidecar } from "../../session/verifier-attempt-sidecar.ts";
import type { VerifiedCandidateSpec, VerifiedRunRequest } from "./types.ts";

class VerifiedLaunchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifiedLaunchError";
	}
}

const MOCK_VERIFIER_ENV = "PI_SUBAGENT_VF_MOCK_VERIFIER";

interface VerifiedFanOutLaunch {
	running: WatchedSubagent;
	runId: string;
	runDir: string;
}

function parseMockVerifierSetting(text: string) {
	const setting = parseJson(text);

	if (setting === null) return null;

	if (!isJsonObject(setting)) {
		throw new VerifiedLaunchError(`${MOCK_VERIFIER_ENV} must be a JSON object or null.`);
	}

	return setting;
}

function resolveFrozenVerifier(
	verifier: Pick<VerifiedRunRequest["verifier"], "model" | "thinking" | "env">,
	criteriaPath: string,
	mockVerifier: string | undefined,
) {
	const frozen: VerifiedRunRequest["verifier"] = {
		model: verifier.model,
		thinking: verifier.thinking,
		env: verifier.env,
		criteriaPath,
	};

	if (mockVerifier !== undefined) frozen.mockVerifier = parseMockVerifierSetting(mockVerifier);

	return frozen;
}

function isConfigurationFactError(
	error: unknown,
): error is
	| VerifiedLaunchError
	| ChildWorktreeError
	| VerifierProfileError
	| VerifierCriteriaError
	| VerifierCandidatesError {
	return (
		error instanceof VerifiedLaunchError ||
		error instanceof ChildWorktreeError ||
		error instanceof VerifierProfileError ||
		error instanceof VerifierCriteriaError ||
		error instanceof VerifierCandidatesError
	);
}

const NO_SPEND_ADVICE =
	"No attempt was launched and nothing was paid. Relaunching will fail the same way. Ask the user how to proceed; do not commit, stash, or edit agent or config files on your own.";

interface VerifiedFanOutPreflight {
	fanout: ReturnType<typeof resolveVerifiedFanOutLaunch>;
	verifier: ReturnType<typeof resolveVerifierModel>;
	checkout: Checkout;
	sessionDir: string;
}

async function preflightVerifiedFanOut(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	ctx: SubagentLaunchContext,
	parentSessionFile: string | undefined,
) {
	const trustedProjectCwd = trustedAgentProjectCwd(ctx);

	try {
		const fanout = resolveVerifiedFanOutLaunch(
			{
				llmAsVerifierCandidates: agentDefs.llmAsVerifierCandidates,
				llmAsVerifierModel: agentDefs.llmAsVerifierModel ?? undefined,
				llmAsVerifierCriteria: agentDefs.llmAsVerifierCriteria,
			},
			ctx.cwd,
			trustedProjectCwd,
		);

		const verifier = resolveVerifierModel({
			override: fanout.modelOverride ?? undefined,
			baseCwd: ctx.cwd,
			trustedProjectCwd,
		});

		if (agentDefs.noSession) {
			throw new VerifiedLaunchError(
				`Agent ${params.agent} sets no-session: true; llm-as-a-verifier needs saved session files to rank each attempt.`,
			);
		}

		const paths = resolveAttemptPaths(params, agentDefs, ctx.cwd, parentSessionFile ?? null);
		const checkout = await describeAttemptSource(paths.targetCwdForSession);

		return { fanout, verifier, checkout, sessionDir: paths.sessionDir } satisfies VerifiedFanOutPreflight;
	} catch (error) {
		if (isConfigurationFactError(error)) {
			const where =
				error instanceof ChildWorktreeError
					? " llm-as-a-verifier runs its attempts in child worktrees of the launch folder's Git repository."
					: "";

			error.message += `${where} ${NO_SPEND_ADVICE}`;
		}

		throw error;
	}
}

function deriveInvocationPrefix(plan: Awaited<ReturnType<typeof buildBackgroundLaunchPlan>>) {
	const invocationArgs = plan.invocation.args;

	if (invocationArgs.slice(invocationArgs.length - plan.args.length).join("\u0000") !== plan.args.join("\u0000")) {
		throw new VerifiedLaunchError("candidate invocation prefix could not be derived from the resolved pi command");
	}

	return invocationArgs.slice(0, invocationArgs.length - plan.args.length);
}

interface PlannedCandidates {
	task: ChildTask;
	specs: VerifiedCandidateSpec[];
	modelRef: string | undefined;
	piCommand: string;
	piCommandArgs: string[];
	baseEnv: Record<string, string>;
}

interface AttemptSource {
	checkout: Checkout;
	snapshot: AttemptLaunchSnapshot;
}

async function planCandidate(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	run: { runId: string; runDir: string },
	attempt: PlannedAttempt,
	source: AttemptSource,
	frozenTask?: ChildTask,
) {
	const { index, sessionFile } = attempt;

	const plan = await buildBackgroundLaunchPlan(
		{ ...params, background: true, forcedCwd: attempt.cwd, sessionFile },
		ctx,
		{
			frozenTask,
			provisionedWorktree: attemptWorktree(attempt, source.snapshot.launchSnapshot, source.checkout.topLevel),
			verifierRun: { runId: run.runId, index },
		},
	);

	const plannedFile = plan.launch.prepared.subagentSessionFile;

	if (plannedFile !== sessionFile) {
		throw new VerifiedLaunchError(
			`candidate ${index} was planned with session file ${plannedFile}, not its attempt's ${sessionFile}`,
		);
	}

	writeVerifierAttemptSidecar(sessionFile, { runId: run.runId, index });
	confineToVerifiedRun(plan.launch.envVars, run.runDir, [SUBAGENT_MESSAGE_TOOL_NAME]);

	const spec: VerifiedCandidateSpec = {
		index,
		sessionFile,
		worktree: attempt.worktreePath,
		internalBranch: attempt.branch,
		childId: attempt.childId,
		recordsFolder: attempt.recordsFolder,
		args: plan.args,
		env: plan.launch.envVars,
		launchEntryCount: plan.launch.launchEntryCount,
	};

	return { plan, spec };
}

async function planVerifiedCandidates(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	run: { runId: string; runDir: string },
	attempts: readonly PlannedAttempt[],
	source: AttemptSource,
) {
	const [firstAttempt, ...otherAttempts] = attempts;
	const { plan, spec } = await planCandidate(params, ctx, run, firstAttempt, source);
	const task: ChildTask = { fullTask: plan.fullTask, taskArg: plan.taskArg };
	const piCommandArgs = deriveInvocationPrefix(plan);
	const specs = [spec];

	for (const attempt of otherAttempts) {
		// oxlint-disable-next-line no-await-in-loop -- in attempt order: a failed plan stops the ones after it.
		specs.push((await planCandidate(params, ctx, run, attempt, source, task)).spec);
	}

	return {
		task,
		specs,
		modelRef: plan.launch.prepared.effectiveModelRef,
		piCommand: plan.invocation.command,
		piCommandArgs,
		baseEnv: buildParentEnvSnapshot(process.env, plan.denyPatterns),
	} satisfies PlannedCandidates;
}

function buildVerifiedRunRequest(
	params: SubagentParamsInput,
	fanout: ReturnType<typeof resolveVerifiedFanOutLaunch>,
	source: AttemptSource,
	planned: PlannedCandidates,
	frozenVerifier: VerifiedRunRequest["verifier"],
	origin: DeliveryRecipient,
) {
	return {
		kind: "verified-fanout",
		name: params.name,
		title: params.title,
		piCommand: planned.piCommand,
		piCommandArgs: planned.piCommandArgs,
		taskArtifact: planned.task.taskArg.slice(1),
		taskPrompt: planned.task.fullTask,
		sourceRepo: source.checkout.topLevel,
		baseCommit: source.snapshot.head,
		launchSnapshot: source.snapshot.launchSnapshot,
		agent: params.agent,
		candidateCount: fanout.candidates,
		candidates: planned.specs,
		verifier: frozenVerifier,
		env: planned.baseEnv,
		parentSessionId: origin.sessionId,
		authorizedRecipients: resolveAuthorizedRecipients(origin.sessionFile, origin.sessionId),
		createdAt: new Date().toISOString(),
	} satisfies VerifiedRunRequest;
}

// WARNING: the caller holds one spawn slot per candidate; they pass to the run when this returns and stay with the caller when it throws.
export async function launchVerifiedFanOut(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	ctx: SubagentLaunchContext,
) {
	const origin: DeliveryRecipient = {
		sessionId: ctx.sessionManager.getSessionId(),
		sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
	};

	const { fanout, verifier, checkout, sessionDir } = await preflightVerifiedFanOut(
		params,
		agentDefs,
		ctx,
		origin.sessionFile,
	);

	const runId = newRunId();
	const baseDir = verifiedRunsBaseDir(ctx.cwd);
	const runDir = verifiedRunDirFor(baseDir, runId);
	const snapshot = await takeAttemptLaunchSnapshot(checkout);

	const attempts = await planAttempts(
		snapshot.launchSnapshot,
		{ id: runId, title: params.title },
		sessionDir,
		fanout.candidates,
	);

	const source = { checkout, snapshot };
	const planned = await planVerifiedCandidates(params, ctx, { runId, runDir }, attempts, source);
	const frozenVerifier = resolveFrozenVerifier(verifier, fanout.criteriaPath, process.env[MOCK_VERIFIER_ENV]);
	const request = buildVerifiedRunRequest(params, fanout, source, planned, frozenVerifier, origin);

	const provisioned = await createAttemptWorktrees({
		checkout,
		snapshot: snapshot.launchSnapshot,
		attempts,
		agent: params.agent,
		owner: { runId, runDir },
		sessionId: origin.sessionId,
	});

	let supervisorPid: number;

	try {
		({ supervisorPid } = startVerifiedRun({ baseDir, runId, request }));
	} catch (error) {
		return await discardAttemptsAndThrow(provisioned, error instanceof Error ? error : new Error(String(error)));
	}

	await handOverAttemptClaims(
		provisioned.map(({ claim }) => claim),
		runId,
		supervisorPid,
	);

	const [firstSpec] = planned.specs;
	const blocking = params.blocking ?? false;
	const watcherAbort = new AbortController();

	const running = verifiedRunRecord(runId, runDir, {
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		deliveryState: "detached",
		blocking,
		async: params.async ?? !blocking,
		startTime: Date.now(),
		sessionFile: firstSpec.sessionFile,
		launchEntryCount: firstSpec.launchEntryCount,
		modelRef: planned.modelRef,
		abortController: watcherAbort,
	});

	const watched = trackVerifiedRun(
		running,
		awaitLaunchedRun(running, runDir, origin, watcherAbort.signal),
		fanout.candidates,
	);

	return { running: watched, runId, runDir } satisfies VerifiedFanOutLaunch;
}
