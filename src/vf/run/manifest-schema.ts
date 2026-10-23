import { Type } from "typebox";
import { MOCK_VERIFIER_SCHEMA } from "../verifier/bridge-contract.ts";

/**
 * Reader schemas for the verified-run files. They mirror the interfaces in
 * types.ts, which owns the contract. Typebox objects are open, so fields a
 * newer or older writer added survive a read-modify-write round trip. Only
 * fields the interfaces declare optional may be absent — except for the
 * historical omissions readVerifiedRunManifest restores through
 * applyLegacyWriterDefaults before checking this schema.
 */

const STRING_RECORD_SCHEMA = Type.Record(Type.String(), Type.String());

const NULLABLE_STRING_SCHEMA = Type.Union([Type.String(), Type.Null()]);

const CANDIDATE_SPEC_SCHEMA = Type.Object({
	index: Type.Number(),
	sessionFile: Type.String(),
	worktree: Type.String(),
	internalBranch: Type.String(),
	childId: Type.Optional(Type.String()),
	recordsFolder: Type.Optional(Type.String()),
	args: Type.Array(Type.String()),
	env: STRING_RECORD_SCHEMA,
	launchEntryCount: Type.Number(),
});

const VERIFIED_RUN_REQUEST_SCHEMA = Type.Object({
	kind: Type.Literal("verified-fanout"),
	name: Type.String(),
	title: Type.String(),
	piCommand: Type.String(),
	piCommandArgs: Type.Array(Type.String()),
	taskArtifact: Type.String(),
	taskPrompt: Type.String(),
	sourceRepo: Type.String(),
	baseCommit: Type.String(),
	launchSnapshot: Type.Optional(
		Type.Object({
			commit: Type.String(),
			commonDir: Type.String(),
			worktreeRoot: Type.String(),
			relativeCwd: Type.String(),
		}),
	),
	agent: Type.String(),
	candidateCount: Type.Number(),
	candidates: Type.Array(CANDIDATE_SPEC_SCHEMA),
	verifier: Type.Object({
		model: Type.String(),
		thinking: NULLABLE_STRING_SCHEMA,
		env: STRING_RECORD_SCHEMA,
		criteriaPath: Type.String(),
		mockVerifier: Type.Optional(MOCK_VERIFIER_SCHEMA),
	}),
	env: STRING_RECORD_SCHEMA,
	parentSessionId: NULLABLE_STRING_SCHEMA,
	authorizedRecipients: Type.Optional(Type.Array(Type.String())),
	createdAt: Type.String(),
});

const VERIFIED_RUN_LEASE_SCHEMA = Type.Object({
	pid: Type.Number(),
	label: Type.String(),
	startedAt: Type.String(),
	heartbeatAt: Type.String(),
});

const CANDIDATE_RUNTIME_SCHEMA = Type.Object({
	index: Type.Number(),
	pid: Type.Union([Type.Number(), Type.Null()]),
	pgid: Type.Number(),
	startedAt: Type.String(),
	exitCode: Type.Union([Type.Number(), Type.Null()]),
	exitSignal: NULLABLE_STRING_SCHEMA,
	settled: Type.Boolean(),
	error: Type.Optional(Type.String()),
	capture: Type.Optional(Type.Object({ commit: Type.String(), tree: Type.String(), changed: Type.Boolean() })),
	captureError: Type.Optional(Type.String()),
	rescue: Type.Optional(Type.Object({ branch: Type.String(), commit: Type.String() })),
});

const SELECTION_SCHEMA = Type.Object({
	winnerIndex: Type.Number(),
	ranking: Type.Array(Type.Number()),
	scores: Type.Array(Type.Number()),
	criteria: Type.Array(Type.String()),
	model: Type.String(),
	winnerSessionFile: Type.String(),
	winnerWorktree: Type.String(),
	winnerBranch: Type.String(),
	winnerCommit: Type.String(),
	winnerTreeHash: Type.String(),
	winnerChanged: Type.Boolean(),
	winnerScore: Type.Number(),
	winnerReport: Type.String(),
	winnerTrace: Type.String(),
	usage: Type.Object({ calls: Type.Number(), inputTokens: Type.Number(), outputTokens: Type.Number() }),
	distinctCandidates: Type.Number(),
	collapsed: Type.Array(Type.Number()),
	equivalences: Type.Array(Type.Object({ candidate: Type.Number(), equivalentTo: Type.Number() })),
	runnerUpSessionFiles: Type.Array(Type.String()),
});

const APPLY_SCHEMA = Type.Object({
	applied: Type.Boolean(),
	code: Type.String(),
	message: Type.String(),
	treeHash: NULLABLE_STRING_SCHEMA,
	worktreesRemoved: Type.Boolean(),
	finishedAt: Type.String(),
});

const HANDOFF_SCHEMA = Type.Object({
	branch: Type.String(),
	snapshotCommit: Type.String(),
	captureCommit: Type.String(),
	text: Type.String(),
	hasChanges: Type.Boolean(),
});

const ATTEMPT_CAPTURE_SCHEMA = Type.Object({
	index: Type.Number(),
	branch: Type.String(),
	worktree: Type.String(),
	outcome: Type.Union([Type.Literal("removed"), Type.Literal("kept"), Type.Literal("rescued")]),
	captureCommit: NULLABLE_STRING_SCHEMA,
	rescueBranch: NULLABLE_STRING_SCHEMA,
	reason: NULLABLE_STRING_SCHEMA,
});

const VERIFIED_RUN_RESULT_SCHEMA = Type.Object({
	ok: Type.Boolean(),
	selection: Type.Union([SELECTION_SCHEMA, Type.Null()]),
	failure: Type.Union([Type.Object({ code: Type.String(), message: Type.String() }), Type.Null()]),
	apply: Type.Union([APPLY_SCHEMA, Type.Null()]),
	handoff: Type.Optional(Type.Union([HANDOFF_SCHEMA, Type.Null()])),
	attempts: Type.Optional(Type.Array(ATTEMPT_CAPTURE_SCHEMA)),
	artifacts: Type.Object({ traces: Type.Array(Type.String()), report: Type.String(), ranking: Type.String() }),
	elapsedMs: Type.Number(),
	finishedAt: Type.String(),
});

/** Whole manifest, validated after the version, run id, and request kind checks name their own errors. */
export const VERIFIED_RUN_MANIFEST_SCHEMA = Type.Object({
	version: Type.Number(),
	runId: Type.String(),
	createdAt: Type.String(),
	updatedAt: Type.String(),
	state: Type.Union([
		Type.Literal("provisioning"),
		Type.Literal("running"),
		Type.Literal("verifying"),
		Type.Literal("completed"),
		Type.Literal("failed"),
		Type.Literal("cancelled"),
	]),
	leaseId: Type.String(),
	lease: Type.Union([VERIFIED_RUN_LEASE_SCHEMA, Type.Null()]),
	request: VERIFIED_RUN_REQUEST_SCHEMA,
	candidates: Type.Array(CANDIDATE_RUNTIME_SCHEMA),
	result: Type.Union([VERIFIED_RUN_RESULT_SCHEMA, Type.Null()]),
	resultGeneration: Type.Optional(Type.Number()),
	launchIntents: Type.Optional(Type.Array(Type.Number())),
});

/** What lease acquisition and release read: holder pid and generation fence, plus the owner token when present. */
export const DELIVERY_LEASE_SCHEMA = Type.Object({
	pid: Type.Number(),
	generation: Type.Number(),
	sessionId: Type.Optional(Type.String()),
	deliveryId: Type.Optional(Type.String()),
});

/** What delivery checks read from a receipt: who received it and under which delivery id. */
export const DELIVERY_RECEIPT_SCHEMA = Type.Object({
	sessionId: Type.String(),
	deliveryId: Type.String(),
	digest: Type.Optional(Type.String()),
	deliveredAt: Type.Optional(Type.String()),
});

/** The care lease only needs its holder pid; a lease without one is unowned. */
export const CARE_LEASE_SCHEMA = Type.Object({ pid: Type.Optional(Type.Number()) });
