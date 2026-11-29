import { getArtifactProjectName, getArtifactStorageRoot } from "../../artifact-storage.ts";
import { readFileSync } from "node:fs";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { buildParentEnvSnapshot } from "../../launch/child-env.ts";
import { buildBackgroundLaunchPlan } from "../../launch/background.ts";
import { join } from "node:path";
import type { SubagentLaunchContext } from "../../launch/prep.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import type { Checkout } from "../../worktree/paths.ts";
import { runningSubagents } from "../../runtime/state.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../../runtime/spawn-width.ts";
import { SPAWNING_TOOL_NAMES, SUBAGENT_MESSAGE_TOOL_NAME } from "../../tools/tool-names.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { trustedAgentProjectCwd } from "../../agents/project-agent-trust.ts";
import { resolveVerifiedFanOutLaunch } from "../criteria.ts";
import { resolveVerifierModel, VerifierProfileError } from "../verifier-profile.ts";
import { VerifierCriteriaError } from "../criteria.ts";
import { newRunId } from "../supervisor/run-id.ts";
import {
	type AttemptLaunchSnapshot,
	attemptWorktree,
	createAttemptWorktrees,
	describeAttemptSource,
	discardAttemptWorktrees,
	handOverAttemptClaims,
	type PlannedAttempt,
	planAttempts,
	resolveAttemptPaths,
	takeAttemptLaunchSnapshot,
} from "./attempt-provision.ts";
import { waitForVerifiedOutcome } from "./launch-delivery.ts";
import { startVerifiedRun, verifiedRunDirFor } from "./client.ts";
import type { VerifiedCandidateSpec, VerifiedRunRequest } from "./types.ts";

export class VerifiedLaunchError extends Error {
	readonly code: string;
	constructor(message: string, code: string) {
		super(message);
		this.name = "VerifiedLaunchError";
		this.code = code;
	}
}

const MOCK_VERIFIER_ENV = "PI_SUBAGENT_VF_MOCK_VERIFIER";

export function verifiedRunsBaseDir(cwd: string) {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd));
}

function denyCandidateSpawning(env: Record<string, string>) {
	env.PI_SUBAGENT_SPAWN_BUDGET = "0";
	env.PI_SUBAGENT_SPAWNABLE = "";
	const denied = new Set((env.PI_DENY_TOOLS ?? "").split(",").filter(Boolean));

	for (const tool of [...SPAWNING_TOOL_NAMES, SUBAGENT_MESSAGE_TOOL_NAME]) denied.add(tool);
	env.PI_DENY_TOOLS = [...denied].join(",");
}

interface VerifiedFanOutLaunch {
	running: RunningSubagent;
	runId: string;
	runDir: string;
}

const MAX_LINEAGE_DEPTH = 8;

function readSessionHeader(file: string) {
	try {
		const header = parseJson(readFileSync(file, "utf8").split("\n", 1)[0] ?? "");

		return isJsonObject(header) ? header : null;
	} catch {
		return null;
	}
}

function parseMockVerifierSetting(text: string) {
	const setting = parseJson(text);

	if (setting === null) return null;

	if (!isJsonObject(setting)) {
		throw new VerifiedLaunchError(`${MOCK_VERIFIER_ENV} must be a JSON object or null.`, "mock-verifier");
	}

	return setting;
}

export function resolveAuthorizedRecipients(
	originSessionFile: string | null | undefined,
	originSessionId: string | null,
) {
	if (!originSessionId) return [];
	const recipients = [originSessionId];

	if (originSessionFile && trustedOriginHeader(originSessionFile, originSessionId)) {
		walkSessionLineage(originSessionFile, recipients);
	}

	return recipients;
}

function trustedOriginHeader(originSessionFile: string, originSessionId: string) {
	const originHeader = readSessionHeader(originSessionFile);

	return originHeader?.type === "session" && originHeader.id === originSessionId;
}

function nextLineageParent(current: string) {
	const header = readSessionHeader(current);
	const parentSession = header ? readJsonString(header.parentSession) : undefined;

	if (!parentSession) return undefined;
	const parentHeader = readSessionHeader(parentSession);
	const parentId = parentHeader?.type === "session" ? readJsonString(parentHeader.id) : undefined;

	if (parentId === undefined) return undefined;

	return { parentSession, parentId } satisfies { parentSession: string; parentId: string } | undefined;
}

function walkSessionLineage(originSessionFile: string, recipients: string[]) {
	const visited = new Set<string>();
	let current: string | undefined = originSessionFile;

	for (let depth = 0; current && depth < MAX_LINEAGE_DEPTH; depth += 1) {
		if (visited.has(current)) break;
		visited.add(current);
		const step = nextLineageParent(current);

		if (!step) break;

		if (!recipients.includes(step.parentId)) recipients.push(step.parentId);
		current = step.parentSession;
	}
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

interface FrozenFanoutPlan {
	taskArg: string;
	baseEnv: Record<string, string>;
}

function requireFanoutPlan(taskArg: string | undefined, baseEnv: Record<string, string> | undefined) {
	if (taskArg === undefined || baseEnv === undefined) {
		throw new VerifiedLaunchError("verified fan-out planned no candidates", "no-candidates");
	}

	return { taskArg, baseEnv } satisfies FrozenFanoutPlan;
}

function isConfigurationFactError(
	error: unknown,
): error is VerifiedLaunchError | ChildWorktreeError | VerifierProfileError | VerifierCriteriaError {
	return (
		error instanceof VerifiedLaunchError ||
		error instanceof ChildWorktreeError ||
		error instanceof VerifierProfileError ||
		error instanceof VerifierCriteriaError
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
				"no-session-unsupported",
			);
		}

		const paths = resolveAttemptPaths(params, agentDefs, ctx.cwd, ctx.sessionManager.getSessionFile() ?? null);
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

interface SessionEndpoint {
	sessionFile: string | null;
	sessionId: string | null;
}

function sessionEndpoint(ctx: SubagentLaunchContext) {
	return {
		sessionFile: ctx.sessionManager.getSessionFile?.() ?? null,
		sessionId: ctx.sessionManager.getSessionId?.() ?? null,
	} satisfies SessionEndpoint;
}

function deriveInvocationPrefix(plan: Awaited<ReturnType<typeof buildBackgroundLaunchPlan>>) {
	const invocationArgs = plan.invocation.args;

	if (invocationArgs.slice(invocationArgs.length - plan.args.length).join("\u0000") !== plan.args.join("\u0000")) {
		throw new VerifiedLaunchError(
			"candidate invocation prefix could not be derived from the resolved pi command",
			"invocation",
		);
	}

	return invocationArgs.slice(0, invocationArgs.length - plan.args.length);
}

interface PlannedCandidates {
	frozen: FrozenFanoutPlan;
	specs: VerifiedCandidateSpec[];
	modelRef: string | undefined;
	fullTask: string;
	piCommand: string;
	piCommandArgs: string[];
}

interface AttemptSource {
	checkout: Checkout;
	snapshot: AttemptLaunchSnapshot;
}

async function planVerifiedCandidates(
	params: SubagentParamsInput,
	candidateCtx: SubagentLaunchContext,
	run: { runId: string; runDir: string },
	attempts: readonly PlannedAttempt[],
	source: AttemptSource,
) {
	const specs: VerifiedCandidateSpec[] = [];
	let frozenTaskArg: string | undefined;
	let frozenFullTask: string | undefined;
	let fullTask = "";
	let piCommand = "";
	let baseEnv: Record<string, string> | undefined;
	let modelRef: string | undefined;
	let piCommandArgs: string[] = [];

	for (const attempt of attempts) {
		const { index } = attempt;

		const candidateParams: SubagentParamsInput = {
			...params,
			background: true,
			forcedCwd: attempt.cwd,
			sessionFile: attempt.sessionFile,
		};

		// oxlint-disable-next-line no-await-in-loop -- sequential: each plan depends on candidate 1's frozen task.
		const plan = await buildBackgroundLaunchPlan(candidateParams, candidateCtx, {
			frozenTaskArg,
			frozenFullTask,
			spawningDenied: true,
			provisionedWorktree: attemptWorktree(attempt, source.snapshot.launchSnapshot, source.checkout.topLevel),
			verifierRun: { runId: run.runId, index },
		});

		if (plan.launch.prepared.subagentSessionFile !== attempt.sessionFile) {
			throw new VerifiedLaunchError(
				`candidate ${index} was planned with session file ${plan.launch.prepared.subagentSessionFile}, not its attempt's ${attempt.sessionFile}`,
				"session-file",
			);
		}

		if (index === 1) {
			frozenTaskArg = plan.taskArg;
			frozenFullTask = plan.fullTask;
			fullTask = plan.fullTask;
			piCommand = plan.invocation.command;
			piCommandArgs = deriveInvocationPrefix(plan);
			modelRef = plan.launch.prepared.effectiveModelRef;
			baseEnv = buildParentEnvSnapshot(process.env, plan.denyPatterns);
		} else if (plan.fullTask !== fullTask) {
			throw new VerifiedLaunchError(
				`candidate ${index} prompt diverged from candidate 1 (${plan.fullTask.length} vs ${fullTask.length} chars)`,
				"prompt-drift",
			);
		}

		denyCandidateSpawning(plan.launch.envVars);
		plan.launch.envVars.PI_SUBAGENT_VF_RUN_DIR = run.runDir;
		specs.push({
			index,
			sessionFile: attempt.sessionFile,
			worktree: attempt.worktreePath,
			internalBranch: attempt.branch,
			childId: attempt.childId,
			recordsFolder: attempt.recordsFolder,
			args: plan.args,
			env: plan.launch.envVars,
			launchEntryCount: plan.launch.launchEntryCount,
		});
	}

	return {
		frozen: requireFanoutPlan(frozenTaskArg, baseEnv),
		specs,
		modelRef,
		fullTask,
		piCommand,
		piCommandArgs,
	} satisfies PlannedCandidates;
}

function buildVerifiedRunRequest(
	params: SubagentParamsInput,
	fanout: ReturnType<typeof resolveVerifiedFanOutLaunch>,
	source: AttemptSource,
	planned: PlannedCandidates,
	frozenVerifier: VerifiedRunRequest["verifier"],
	endpoint: SessionEndpoint,
) {
	return {
		kind: "verified-fanout",
		name: params.name,
		title: params.title,
		piCommand: planned.piCommand,
		piCommandArgs: planned.piCommandArgs,
		taskArtifact: planned.frozen.taskArg.slice(1),
		taskPrompt: planned.fullTask,
		sourceRepo: source.checkout.topLevel,
		baseCommit: source.snapshot.head,
		launchSnapshot: source.snapshot.launchSnapshot,
		agent: params.agent,
		candidateCount: fanout.candidates,
		candidates: planned.specs,
		verifier: frozenVerifier,
		env: planned.frozen.baseEnv,
		parentSessionId: endpoint.sessionId,
		authorizedRecipients: resolveAuthorizedRecipients(endpoint.sessionFile, endpoint.sessionId),
		createdAt: new Date().toISOString(),
	} satisfies VerifiedRunRequest;
}

interface StartedRunningEntry {
	running: RunningSubagent;
	startTime: number;
}

function buildVerifiedRunningEntry(
	params: SubagentParamsInput,
	runId: string,
	runDir: string,
	firstSpec: VerifiedCandidateSpec,
	modelRef: string | undefined,
	options: { awaited?: boolean },
) {
	const startTime = Date.now();

	const running: RunningSubagent = {
		id: runId.slice(-8),
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		mode: "background",
		executionState: "running",
		deliveryState: options.awaited ? "awaited" : "detached",
		parentClosePolicy: "continue",
		blocking: params.blocking ?? false,
		async: params.async ?? !(params.blocking ?? false),
		autoExit: true,
		noSession: false,
		startTime,
		sessionFile: firstSpec.sessionFile,
		launchEntryCount: firstSpec.launchEntryCount,
		modelRef,
		verifiedRunDir: runDir,
		verifiedRunId: runId,
	};

	return { running, startTime } satisfies StartedRunningEntry;
}

export async function launchVerifiedFanOut(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	ctx: SubagentLaunchContext,
	options: { signal?: AbortSignal; awaited?: boolean; slotsPreReserved?: boolean } = {},
) {
	const { fanout, verifier, checkout, sessionDir } = await preflightVerifiedFanOut(params, agentDefs, ctx);

	const runId = newRunId();
	const runDir = verifiedRunDirFor(verifiedRunsBaseDir(ctx.cwd), runId);
	const runName = { id: runId, title: params.title };

	const limit = getSpawnWidthLimit();

	if (!options.slotsPreReserved && !tryAcquireSlots(fanout.candidates, limit)) {
		throw new VerifiedLaunchError(
			`llm-as-a-verifier needs ${fanout.candidates} subagent slots (limit ${limit}); running subagents hold them.`,
			"spawn_width",
		);
	}

	let reservedExtra = fanout.candidates - 1;

	const releaseReserved = () => {
		if (reservedExtra > 0) {
			releaseSlots(reservedExtra);
			reservedExtra = 0;
		}
	};

	try {
		const snapshot = await takeAttemptLaunchSnapshot(checkout);
		const attempts = await planAttempts(snapshot.launchSnapshot, runName, sessionDir, fanout.candidates);
		const candidateCtx: SubagentLaunchContext = { ...ctx, autoExit: true };
		const source = { checkout, snapshot };
		const planned = await planVerifiedCandidates(params, candidateCtx, { runId, runDir }, attempts, source);

		const mockVerifier = process.env[MOCK_VERIFIER_ENV];
		const frozenVerifier = resolveFrozenVerifier(verifier, fanout.criteria.path, mockVerifier);
		const endpoint = sessionEndpoint(ctx);
		const request = buildVerifiedRunRequest(params, fanout, source, planned, frozenVerifier, endpoint);

		const provisioned = await createAttemptWorktrees({
			checkout,
			snapshot: snapshot.launchSnapshot,
			attempts,
			agent: params.agent,
			owner: { runId, runDir },
			sessionId: ctx.sessionManager.getSessionId(),
		});

		let started: ReturnType<typeof startVerifiedRun>;

		try {
			started = startVerifiedRun({ baseDir: verifiedRunsBaseDir(ctx.cwd), runId, request });
		} catch (error) {
			return await discardAttemptWorktrees(provisioned, error instanceof Error ? error : new Error(String(error)));
		}

		await handOverAttemptClaims(provisioned, runId, started.supervisorPid);
		reservedExtra = 0;

		const { running, startTime } = buildVerifiedRunningEntry(
			params,
			runId,
			started.runDir,
			planned.specs[0],
			planned.modelRef,
			options,
		);

		const watcherAbort = new AbortController();
		running.abortController = watcherAbort;
		running.completionPromise = releaseSpawnWidthSlotOnCompletion(
			running,
			waitForVerifiedOutcome(started.runDir, runId, params, startTime, {
				signal: options.signal ?? watcherAbort.signal,
				reservedSlots: fanout.candidates - 1,
				origin: {
					sessionId: endpoint.sessionId,
					sessionFile: endpoint.sessionFile,
				},
			}),
		);
		claimSpawnWidthSlot(running);
		runningSubagents.set(running.id, running);

		return { running, runId, runDir: started.runDir } satisfies VerifiedFanOutLaunch;
	} catch (error) {
		releaseReserved();
		throw error;
	}
}
