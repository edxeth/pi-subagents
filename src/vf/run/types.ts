import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { replaceFileDurablySync } from "../../replace-file.ts";
import {
	parseJson,
	readJsonNumber,
	readJsonObject,
	isJsonObject,
	type JsonObject,
} from "../../session/session-json.ts";
import { VERIFIED_RUN_MANIFEST_SCHEMA } from "./manifest-schema.ts";

export const VERIFIED_RUN_MANIFEST_VERSION = 4;

const LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS: readonly number[] = [2, 3];

export type VerifiedRunManifest = Static<typeof VERIFIED_RUN_MANIFEST_SCHEMA>;

export type VerifiedRunState = VerifiedRunManifest["state"];

export type VerifiedRunRequest = VerifiedRunManifest["request"];

export type VerifiedRunLaunchSnapshot = NonNullable<VerifiedRunRequest["launchSnapshot"]>;

export type VerifiedCandidateSpec = VerifiedRunRequest["candidates"][number];

export type VerifiedCandidateRuntime = VerifiedRunManifest["candidates"][number];

export type VerifiedRunResult = NonNullable<VerifiedRunManifest["result"]>;

export type VerifiedRunSelection = NonNullable<VerifiedRunResult["selection"]>;

export type VerifiedRunHandoff = NonNullable<VerifiedRunResult["handoff"]>;

export type VerifiedAttemptCapture = NonNullable<VerifiedRunResult["attempts"]>[number];

export function isLegacyVerifiedRun(manifest: Pick<VerifiedRunManifest, "version">) {
	return LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS.includes(manifest.version);
}

export function isTerminalRunState(state: VerifiedRunState) {
	return state === "completed" || state === "failed" || state === "cancelled";
}

class VerifiedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifiedRunError";
	}
}

export function verifiedRunFilePaths(runDir: string) {
	return {
		runDir,
		manifest: join(runDir, "manifest.json"),
		supervisorLog: join(runDir, "supervisor.log"),
		cancelSentinel: join(runDir, "cancel"),
		deliveryClaim: join(runDir, "delivery.claim"),
		deliveryLease: join(runDir, "delivery.lease"),
		deliveryReceipt: join(runDir, "delivery.receipt"),
		careLease: join(runDir, "care.lease"),
		report: join(runDir, "winner-report.md"),
		ranking: join(runDir, "ranking.json"),
		tracesDir: join(runDir, "traces"),
		verifierCache: join(runDir, "cache.json"),
	};
}

export function requireLaunchSnapshot(manifest: VerifiedRunManifest) {
	const snapshot = manifest.request.launchSnapshot;

	if (snapshot === undefined) {
		throw new Error(`run ${manifest.runId} (version ${manifest.version}) records no launch snapshot`);
	}

	return snapshot;
}

export function requireRecordsFolder(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec) {
	if (spec.recordsFolder === undefined) {
		throw new Error(`run ${manifest.runId} records no records folder for attempt w${spec.index}`);
	}

	return spec.recordsFolder;
}

function applyLegacyWriterDefaults(record: JsonObject) {
	const request = record.request;

	if (isJsonObject(request) && request.piCommandArgs === undefined) request.piCommandArgs = [];

	const selection = isJsonObject(record.result) ? record.result.selection : undefined;

	if (!isJsonObject(selection)) return;

	const usage = selection.usage;

	if (!isJsonObject(usage)) return;

	if (usage.inputTokens === undefined) usage.inputTokens = 0;

	if (usage.outputTokens === undefined) usage.outputTokens = 0;
}

function readVerifiedManifestFile(manifest: string) {
	try {
		return parseJson(readFileSync(manifest, "utf8"));
	} catch (error) {
		const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
		const reason = missing ? "does not exist" : "is not valid JSON";
		const message = error instanceof Error ? error.message : String(error);
		throw new VerifiedRunError(`Verified-run manifest at ${manifest} ${reason} (${message}).`);
	}
}

function throwVerifiedRunSchemaError(manifest: string, record: JsonObject): never {
	const first = Value.Errors(VERIFIED_RUN_MANIFEST_SCHEMA, record)[0];
	const where = first ? ` (${first.instancePath || "/"}: ${first.message})` : "";
	throw new VerifiedRunError(`Verified-run manifest at ${manifest} does not have the verified-run shape${where}.`);
}

export function readVerifiedRunManifest(runDir: string) {
	const { manifest } = verifiedRunFilePaths(runDir);
	const parsed = readVerifiedManifestFile(manifest);

	const record = readJsonObject(parsed);

	const version = readJsonNumber(record.version);
	const legacy = version !== undefined && isLegacyVerifiedRun({ version });

	if (version !== VERIFIED_RUN_MANIFEST_VERSION && !legacy) {
		throw new VerifiedRunError(
			`Verified-run manifest at ${manifest} has version ${JSON.stringify(record.version)}; this build understands ${VERIFIED_RUN_MANIFEST_VERSION} (and legacy ${LEGACY_VERIFIED_RUN_MANIFEST_VERSIONS.join(", ")}).`,
		);
	}

	if (record.runId !== basename(runDir)) {
		throw new VerifiedRunError(
			`Verified-run manifest at ${manifest} names run ${JSON.stringify(record.runId)} but lives in ${runDir}.`,
		);
	}

	if (!isJsonObject(record.request) || record.request.kind !== "verified-fanout") {
		throw new VerifiedRunError(`Verified-run manifest at ${manifest} is missing its verified-fanout request.`);
	}

	if (legacy) applyLegacyWriterDefaults(record);

	if (!Value.Check(VERIFIED_RUN_MANIFEST_SCHEMA, record)) throwVerifiedRunSchemaError(manifest, record);

	return record;
}

export function writeVerifiedRunManifest(runDir: string, manifest: VerifiedRunManifest) {
	const paths = verifiedRunFilePaths(runDir);
	const next: VerifiedRunManifest = { ...manifest, updatedAt: new Date().toISOString() };
	replaceFileDurablySync(paths.manifest, `${JSON.stringify(next, null, "\t")}\n`);
}

export function verifiedRunResultGeneration(manifest: VerifiedRunManifest) {
	return manifest.resultGeneration ?? 1;
}
