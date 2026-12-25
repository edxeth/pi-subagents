import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { hasErrorCode } from "../../error-code.ts";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { parseJson } from "../../session/session-json.ts";
import { CARE_LEASE_SCHEMA, DELIVERY_LEASE_SCHEMA, DELIVERY_RECEIPT_SCHEMA } from "./manifest-schema.ts";
import {
	readVerifiedRunManifest,
	verifiedRunFilePaths,
	verifiedRunResultGeneration,
	type VerifiedRunManifest,
} from "./types.ts";

type DeliveryLeaseOutcome =
	| { acquired: true; deliveryId: string }
	| { acquired: false; reason: "delivered" | "live-lease" | "rotated" };

type CareLeaseOutcome = { taken: true } | { taken: false; holderPid: number | undefined };

interface DeliveryIdentity {
	sessionId: string;
	deliveryId: string;
}

// WARNING: another process can remove, replace or tear these files at any time; one that cannot be used holds and proves nothing.
function readUsableRecord<Schema extends TSchema>(path: string, schema: Schema) {
	try {
		const value = parseJson(readFileSync(path, "utf8"));

		return (Value.Check(schema, value) ? value : null) satisfies Static<Schema> | null;
	} catch {
		return null;
	}
}

function encodeRecord(record: Record<string, string | number>) {
	return `${JSON.stringify(record, null, "\t")}\n`;
}

function createRecord(path: string, record: Record<string, string | number>) {
	try {
		writeFileSync(path, encodeRecord(record), { flag: "wx" });

		return true;
	} catch (error) {
		if (!hasErrorCode(error, "EEXIST")) throw error;

		return false;
	}
}

function currentDeliveryId(manifest: VerifiedRunManifest) {
	return `${manifest.runId}-g${verifiedRunResultGeneration(manifest)}`;
}

export function acquireVerifiedRunDeliveryLease(
	runDir: string,
	options: { sessionId: string; expectedGeneration: number },
) {
	const manifest = readVerifiedRunManifest(runDir);
	const generation = verifiedRunResultGeneration(manifest);

	if (options.expectedGeneration !== generation) {
		return { acquired: false, reason: "rotated" } satisfies DeliveryLeaseOutcome;
	}

	const deliveryId = currentDeliveryId(manifest);

	if (readVerifiedRunDeliveryReceipt(runDir)?.deliveryId === deliveryId) {
		return { acquired: false, reason: "delivered" } satisfies DeliveryLeaseOutcome;
	}

	const { deliveryLease } = verifiedRunFilePaths(runDir);

	// WARNING: remove only a lease seen here. Without one, the exclusive create below decides alone; a removal would delete the lease another session created since this check, and both would hold it.
	if (existsSync(deliveryLease)) {
		const holder = readUsableRecord(deliveryLease, DELIVERY_LEASE_SCHEMA);

		if (holder && holder.generation === generation && isPidAlive(holder.pid)) {
			return { acquired: false, reason: "live-lease" } satisfies DeliveryLeaseOutcome;
		}

		rmSync(deliveryLease, { force: true });
	}

	const created = createRecord(deliveryLease, {
		sessionId: options.sessionId,
		pid: process.pid,
		generation,
		deliveryId,
		acquiredAt: new Date().toISOString(),
	});

	return (
		created ? { acquired: true, deliveryId } : { acquired: false, reason: "live-lease" }
	) satisfies DeliveryLeaseOutcome;
}

export function releaseVerifiedRunDeliveryLease(runDir: string, held: DeliveryIdentity) {
	const { deliveryLease } = verifiedRunFilePaths(runDir);
	const lease = readUsableRecord(deliveryLease, DELIVERY_LEASE_SCHEMA);

	if (lease?.sessionId === held.sessionId && lease.deliveryId === held.deliveryId) {
		rmSync(deliveryLease, { force: true });
	}
}

export function writeVerifiedRunDeliveryReceipt(runDir: string, delivered: DeliveryIdentity) {
	const manifest = readVerifiedRunManifest(runDir);

	if (delivered.deliveryId !== currentDeliveryId(manifest)) {
		throw new Error(
			`Refusing delivery receipt for ${delivered.deliveryId}: run ${manifest.runId} is at generation ` +
				`${verifiedRunResultGeneration(manifest)}; a late writer must not block the current result.`,
		);
	}

	const created = createRecord(verifiedRunFilePaths(runDir).deliveryReceipt, {
		sessionId: delivered.sessionId,
		deliveryId: delivered.deliveryId,
		digest: createHash("sha256").update(JSON.stringify(manifest.result)).digest("hex"),
		deliveredAt: new Date().toISOString(),
	});

	if (!created) throw new Error(`Run ${manifest.runId} already has a delivery receipt.`);
}

export function readVerifiedRunDeliveryReceipt(runDir: string) {
	return readUsableRecord(verifiedRunFilePaths(runDir).deliveryReceipt, DELIVERY_RECEIPT_SCHEMA);
}

export function takeVerifiedRunCareLease(runDir: string) {
	const { careLease } = verifiedRunFilePaths(runDir);
	const lease = { pid: process.pid, takenAt: new Date().toISOString() };

	if (createRecord(careLease, lease)) return { taken: true } satisfies CareLeaseOutcome;

	const holderPid = readUsableRecord(careLease, CARE_LEASE_SCHEMA)?.pid;

	if (isPidAlive(holderPid)) return { taken: false, holderPid } satisfies CareLeaseOutcome;

	writeFileSync(careLease, encodeRecord(lease));
	const winnerPid = readUsableRecord(careLease, CARE_LEASE_SCHEMA)?.pid;

	return (
		winnerPid === process.pid ? { taken: true } : { taken: false, holderPid: winnerPid }
	) satisfies CareLeaseOutcome;
}
