import { getArtifactProjectName, getArtifactStorageRoot } from "../../artifact-storage.ts";
import { readFileSync } from "node:fs";
import { isJsonObject, parseJson, readJsonString, type JsonObject } from "../../session/session-json.ts";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { buildParentEnvSnapshot } from "../../launch/child-env.ts";
import { buildBackgroundLaunchPlan } from "../../launch/background.ts";
import { dirname, join } from "node:path";
import type { SubagentLaunchContext } from "../../launch/prep.ts";
import { runningSubagents } from "../../runtime/state.ts";
import {
	claimSpawnWidthSlot,
	getSpawnWidthLimit,
	releaseSlots,
	releaseSpawnWidthSlotOnCompletion,
	tryAcquireSlots,
} from "../../runtime/spawn-width.ts";
import { SPAWNING_TOOL_NAMES } from "../../tools/tool-names.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { resolveVerifiedFanOutLaunch } from "../criteria.ts";
import { resolveVerifierModel, VerifierProfileError } from "../verifier-profile.ts";
import { VerifierCriteriaError } from "../criteria.ts";
import type { MockVerifierConfig } from "../verifier/bridge-contract.ts";
import { WorktreeError } from "../worktrees.ts";
import { candidateWorktreeBranchName, candidateWorktreeDirName, preflightWorktreeSource } from "../worktrees.ts";
import { newRunId } from "../supervisor/run-client.ts";
import { waitForVerifiedOutcome } from "./launch-delivery.ts";
import { startVerifiedRun, verifiedRunDirFor } from "./client.ts";
import type { VerifiedCandidateSpec, VerifiedRunRequest } from "./types.ts";

/**
 * Parent-side launch of a verified fan-out (ticket 07).
 *
 * A launch of an agent marked `llm-as-a-verifier: true` becomes ONE logical
 * child: N candidates are planned here from one resolved launch plan
 * (byte-identical prompt), spawned in isolated git worktrees by a detached
 * supervisor, ranked when they settle, and routed back as a single outcome.
 * Per-candidate steer/result routes never exist in the parent.
 */

export class VerifiedLaunchError extends Error {
	/** Machine-readable failure code (spawn_width, no-session-unsupported, ...). */
	readonly code: string;
	constructor(message: string, code: string) {
		super(message);
		this.name = "VerifiedLaunchError";
		this.code = code;
	}
}

/** Test seam mirroring the ticket-05 bridge mock; never set by production paths. */
const MOCK_VERIFIER_ENV = "PI_SUBAGENT_VF_MOCK_VERIFIER";

export function verifiedRunsBaseDir(cwd: string): string {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd));
}

/** Force `spawning: false` normalization on a candidate env overlay. */
function denyCandidateSpawning(env: Record<string, string>): void {
	env.PI_SUBAGENT_SPAWN_BUDGET = "0";
	env.PI_SUBAGENT_SPAWNABLE = "";
	const denied = new Set((env.PI_DENY_TOOLS ?? "").split(",").filter(Boolean));

	for (const tool of SPAWNING_TOOL_NAMES) denied.add(tool);
	env.PI_DENY_TOOLS = [...denied].join(",");
}

export interface VerifiedFanOutLaunch {
	running: RunningSubagent;
	runId: string;
	runDir: string;
}

const MAX_LINEAGE_DEPTH = 8;

function readSessionHeader(file: string): JsonObject | null {
	try {
		const header = parseJson(readFileSync(file, "utf8").split("\n", 1)[0] ?? "");

		return isJsonObject(header) ? header : null;
	} catch {
		return null;
	}
}

/** The mock verifier test seam from its env var: a JSON object or null, the runner's own contract. */
function parseMockVerifierSetting(text: string): MockVerifierConfig | null {
	const setting = parseJson(text);

	if (setting === null) return null;

	if (!isJsonObject(setting)) {
		throw new VerifiedLaunchError(`${MOCK_VERIFIER_ENV} must be a JSON object or null.`, "mock-verifier");
	}

	return setting;
}

/**
 * Freeze the recipient set at launch: the origin session plus every ancestor
 * reachable through session-file `parentSession` links. The walk fails
 * closed — an unreadable or missing link stops it with what it has — and a
 * visited set plus depth cap bound it. Delivery-time lineage discovery (with
 * its stale paths and full-file reads) is exactly what this avoids.
 */
export function resolveAuthorizedRecipients(
	originSessionFile: string | null | undefined,
	originSessionId: string | null,
): string[] {
	if (!originSessionId) return [];
	const recipients = [originSessionId];

	// Trust the origin file only when it is a session header naming this very
	// origin; anything else is untrusted lineage and fails closed.
	if (originSessionFile && trustedOriginHeader(originSessionFile, originSessionId)) {
		walkSessionLineage(originSessionFile, recipients);
	}

	return recipients;
}

function trustedOriginHeader(originSessionFile: string, originSessionId: string): boolean {
	const originHeader = readSessionHeader(originSessionFile);

	return originHeader?.type === "session" && originHeader.id === originSessionId;
}

/** One lineage step from `current`: the parent session file and its id, or undefined at a dead end. */
function nextLineageParent(current: string): { parentSession: string; parentId: string } | undefined {
	const header = readSessionHeader(current);
	const parentSession = header ? readJsonString(header.parentSession) : undefined;

	if (!parentSession) return undefined;
	const parentHeader = readSessionHeader(parentSession);
	const parentId = parentHeader?.type === "session" ? readJsonString(parentHeader.id) : undefined;

	if (parentId === undefined) return undefined;

	return { parentSession, parentId };
}

/** Bounded, fail-closed walk of `parentSession` links, appending every ancestor id once. */
function walkSessionLineage(originSessionFile: string, recipients: string[]): void {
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

/**
 * Freeze the verifier settings every candidate's run shares. The mock override
 * is applied after the literal so the stored request keeps the real-verifier
 * fields in the same order the writer always used.
 */
function resolveFrozenVerifier(
	verifier: Pick<VerifiedRunRequest["verifier"], "model" | "thinking" | "env">,
	criteriaPath: string,
	mockVerifier: string | undefined,
): VerifiedRunRequest["verifier"] {
	const frozen: VerifiedRunRequest["verifier"] = {
		model: verifier.model,
		thinking: verifier.thinking,
		env: verifier.env,
		criteriaPath,
	};

	if (mockVerifier !== undefined) frozen.mockVerifier = parseMockVerifierSetting(mockVerifier);

	return frozen;
}

/**
 * The frozen candidate-1 plan every later candidate must reproduce byte-for-byte.
 */
interface FrozenFanoutPlan {
	taskArg: string;
	baseEnv: Record<string, string>;
}

/**
 * Candidate 1 always freezes the task arg and env snapshot every later
 * candidate must reproduce; missing freeze state means the loop planned
 * nothing. Returns the frozen plan narrowed for direct use.
 */
function requireFanoutPlan(taskArg: string | undefined, baseEnv: Record<string, string> | undefined): FrozenFanoutPlan {
	if (taskArg === undefined || baseEnv === undefined) {
		throw new VerifiedLaunchError("verified fan-out planned no candidates", "no-candidates");
	}

	return { taskArg, baseEnv };
}

/**
 * Pre-flight rejections are configuration facts, not transient failures:
 * relaunching without a change cannot succeed, and fixing them usually means
 * committing/stashing the parent's own work or a user decision.
 */
function isConfigurationFactError(
	error: unknown,
): error is VerifiedLaunchError | WorktreeError | VerifierProfileError | VerifierCriteriaError {
	return (
		error instanceof VerifiedLaunchError ||
		error instanceof WorktreeError ||
		error instanceof VerifierProfileError ||
		error instanceof VerifierCriteriaError
	);
}

/** Everything the candidate loop and request need from the pre-flight gate. */
interface VerifiedFanOutPreflight {
	fanout: ReturnType<typeof resolveVerifiedFanOutLaunch>;
	verifier: ReturnType<typeof resolveVerifierModel>;
	preflight: ReturnType<typeof preflightWorktreeSource>;
}

function preflightVerifiedFanOut(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	ctx: SubagentLaunchContext,
): VerifiedFanOutPreflight {
	try {
		const fanout = resolveVerifiedFanOutLaunch(
			{
				llmAsVerifierCandidates: agentDefs.llmAsVerifierCandidates,
				llmAsVerifierModel: agentDefs.llmAsVerifierModel ?? undefined,
				llmAsVerifierCriteria: agentDefs.llmAsVerifierCriteria,
			},
			ctx.cwd,
		);

		const verifier = resolveVerifierModel({ override: fanout.modelOverride ?? undefined, baseCwd: ctx.cwd });

		if (agentDefs.noSession) {
			throw new VerifiedLaunchError(
				`Agent ${params.agent} sets no-session: true; llm-as-a-verifier needs saved session files to rank each attempt.`,
				"no-session-unsupported",
			);
		}

		return { fanout, verifier, preflight: preflightWorktreeSource(ctx.cwd) };
	} catch (error) {
		if (isConfigurationFactError(error)) {
			error.message +=
				" No attempt was launched and nothing was paid. Relaunching will fail the same way. Ask the user how to proceed; do not commit, stash, or edit agent or config files on your own.";
		}

		throw error;
	}
}

/** The origin session pair candidate delivery is authorized against. */
interface SessionEndpoint {
	sessionFile: string | null;
	sessionId: string | null;
}

function sessionEndpoint(ctx: SubagentLaunchContext): SessionEndpoint {
	return {
		sessionFile: ctx.sessionManager.getSessionFile?.() ?? null,
		sessionId: ctx.sessionManager.getSessionId?.() ?? null,
	};
}

/** getPiInvocation builds [...prefixWords, ...args]; recover the prefix so the supervisor can reconstruct the full candidate command line (wrapper scripts, script-path invocations). */
function deriveInvocationPrefix(plan: Awaited<ReturnType<typeof buildBackgroundLaunchPlan>>): string[] {
	const invocationArgs = plan.invocation.args;

	if (invocationArgs.slice(invocationArgs.length - plan.args.length).join("\u0000") !== plan.args.join("\u0000")) {
		throw new VerifiedLaunchError(
			"candidate invocation prefix could not be derived from the resolved pi command",
			"invocation",
		);
	}

	return invocationArgs.slice(0, invocationArgs.length - plan.args.length);
}

/** The frozen candidate-1 state plus the per-candidate specs the supervisor runs. */
interface PlannedCandidates {
	frozen: FrozenFanoutPlan;
	specs: VerifiedCandidateSpec[];
	modelRef: string | undefined;
	fullTask: string;
	piCommand: string;
	piCommandArgs: string[];
}

/**
 * Plan every candidate worktree launch. Candidate 1 freezes the task and env
 * snapshot every later candidate must reproduce byte-for-byte (the frozen-plan
 * contract); divergence in any later candidate aborts the launch.
 */
async function planVerifiedCandidates(
	params: SubagentParamsInput,
	candidateCtx: SubagentLaunchContext,
	repoParent: string,
	runId: string,
	runDir: string,
	repoRoot: string,
	candidateCount: number,
): Promise<PlannedCandidates> {
	const specs: VerifiedCandidateSpec[] = [];
	let frozenTaskArg: string | undefined;
	let frozenFullTask: string | undefined;
	let fullTask = "";
	let piCommand = "";
	let baseEnv: Record<string, string> | undefined;
	let modelRef: string | undefined;
	let piCommandArgs: string[] = [];

	for (let index = 1; index <= candidateCount; index++) {
		const worktree = join(repoParent, candidateWorktreeDirName(repoRoot, runId, index));

		const candidateParams: SubagentParamsInput = {
			...params,
			background: true,
			forcedCwd: worktree,
		};

		// Candidate 1 freezes the task and env every later candidate must reproduce.
		// oxlint-disable-next-line no-await-in-loop -- sequential: each plan depends on candidate 1's frozen task.
		const plan = await buildBackgroundLaunchPlan(candidateParams, candidateCtx, {
			frozenTaskArg,
			frozenFullTask,
			spawningDenied: true,
		});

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
		// Ticket 08: candidate sessions are non-resumable once their run is
		// finalized; this marker lets subagent_resume fail with the precise
		// error instead of resurrecting a session in a deleted worktree.
		plan.launch.envVars.PI_SUBAGENT_VF_RUN_DIR = runDir;
		specs.push({
			index,
			sessionFile: plan.launch.prepared.subagentSessionFile,
			worktree,
			internalBranch: candidateWorktreeBranchName(runId, index),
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
	};
}

function buildVerifiedRunRequest(
	params: SubagentParamsInput,
	fanout: ReturnType<typeof resolveVerifiedFanOutLaunch>,
	preflight: ReturnType<typeof preflightWorktreeSource>,
	planned: PlannedCandidates,
	frozenVerifier: VerifiedRunRequest["verifier"],
	endpoint: SessionEndpoint,
): VerifiedRunRequest {
	return {
		kind: "verified-fanout",
		name: params.name,
		title: params.title,
		piCommand: planned.piCommand,
		piCommandArgs: planned.piCommandArgs,
		taskArtifact: planned.frozen.taskArg.slice(1),
		taskPrompt: planned.fullTask,
		sourceRepo: preflight.repoRoot,
		baseCommit: preflight.baseCommit,
		agent: params.agent,
		candidateCount: fanout.candidates,
		candidates: planned.specs,
		verifier: frozenVerifier,
		env: planned.frozen.baseEnv,
		parentSessionId: endpoint.sessionId,
		authorizedRecipients: resolveAuthorizedRecipients(endpoint.sessionFile, endpoint.sessionId),
		createdAt: new Date().toISOString(),
	};
}

/** The freshly registered running entry plus the start time the watcher measures from. */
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
): StartedRunningEntry {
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

	return { running, startTime };
}

export async function launchVerifiedFanOut(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	ctx: SubagentLaunchContext,
	options: { signal?: AbortSignal; awaited?: boolean; slotsPreReserved?: boolean } = {},
): Promise<VerifiedFanOutLaunch> {
	const { fanout, verifier, preflight } = preflightVerifiedFanOut(params, agentDefs, ctx);

	const runId = newRunId();
	const runDir = verifiedRunDirFor(verifiedRunsBaseDir(ctx.cwd), runId);
	const repoParent = dirname(preflight.repoRoot);

	// Slot accounting: the fan-out's N candidates consume N spawn slots,
	// reserved before any worktree creation or verifier spend. The subagent
	// tool pre-reserves the full N for verified children (one atomic batch
	// reservation); direct callers get the same reservation here.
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
		// SPEC normalization profile: candidates are background, auto-exit,
		// non-spawning workers with durable sessions; everything else about
		// the agent definition is preserved.
		const candidateCtx: SubagentLaunchContext = { ...ctx, autoExit: true };

		const planned = await planVerifiedCandidates(
			params,
			candidateCtx,
			repoParent,
			runId,
			runDir,
			preflight.repoRoot,
			fanout.candidates,
		);

		const mockVerifier = process.env[MOCK_VERIFIER_ENV];
		const frozenVerifier = resolveFrozenVerifier(verifier, fanout.criteria.path, mockVerifier);
		const endpoint = sessionEndpoint(ctx);
		const request = buildVerifiedRunRequest(params, fanout, preflight, planned, frozenVerifier, endpoint);

		const started = startVerifiedRun({
			baseDir: verifiedRunsBaseDir(ctx.cwd),
			runId,
			request,
		});

		reservedExtra = 0; // ownership transferred to the completion promise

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

		return { running, runId, runDir: started.runDir };
	} catch (error) {
		releaseReserved();
		throw error;
	}
}
