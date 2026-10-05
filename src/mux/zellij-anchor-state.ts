import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { type ZellijPlacementPolicy, ZELLIJ_PLACEMENT_POLICY_SCHEMA } from "./zellij-policy.ts";

// Only `policy`, `paneIds` and `tabId` are read back. `parentPaneId` is
// informational and becomes null on disk when the id was not a finite number.
const ZELLIJ_PLACEMENT_GROUP_STATE_SCHEMA = Type.Object({
	policy: ZELLIJ_PLACEMENT_POLICY_SCHEMA,
	parentPaneId: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	paneIds: Type.Array(Type.Number()),
	tabId: Type.Optional(Type.Number()),
});

// Groups are checked one by one, so a corrupt group never discards the
// ownership recorded for the other groups in the same file.
const ZELLIJ_PLACEMENT_STATE_ENVELOPE_SCHEMA = Type.Object({
	version: Type.Literal(1),
	groups: Type.Record(Type.String(), Type.Unknown()),
});

const ZELLIJ_PLACEMENT_RUNTIME_ID: string = randomUUID();

type ZellijPlacementGroupState = Static<typeof ZELLIJ_PLACEMENT_GROUP_STATE_SCHEMA>;

interface ZellijPlacementStateFile {
	version: 1;
	groups: Record<string, ZellijPlacementGroupState>;
}

function zellijSessionSlug(sessionName: string): string {
	return sessionName.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function zellijPlacementStatePath(sessionName: string): string {
	return join(tmpdir(), `pi-zellij-placement-${zellijSessionSlug(sessionName)}.json`);
}

export function zellijPlacementGroupId(
	groupKey: string,
	parentPaneId: number,
	policy: ZellijPlacementPolicy,
	runtimeId = ZELLIJ_PLACEMENT_RUNTIME_ID,
	sessionName = process.env.ZELLIJ_SESSION_NAME ?? "default",
): string {
	return createHash("sha256")
		.update(`${zellijSessionSlug(sessionName)}\0${runtimeId}\0${groupKey}\0${parentPaneId}\0${policy}`)
		.digest("hex")
		.slice(0, 24);
}

export function readZellijPlacementState(
	sessionName = process.env.ZELLIJ_SESSION_NAME ?? "default",
): ZellijPlacementStateFile {
	try {
		const parsed = JSON.parse(readFileSync(zellijPlacementStatePath(sessionName), "utf8"));

		if (Value.Check(ZELLIJ_PLACEMENT_STATE_ENVELOPE_SCHEMA, parsed)) {
			const state: ZellijPlacementStateFile = { version: 1, groups: {} };

			for (const [groupId, group] of Object.entries(parsed.groups)) {
				if (Value.Check(ZELLIJ_PLACEMENT_GROUP_STATE_SCHEMA, group)) state.groups[groupId] = group;
			}

			return state;
		}
	} catch {}

	return { version: 1, groups: {} };
}

export function writeZellijPlacementState(
	state: ZellijPlacementStateFile,
	sessionName = process.env.ZELLIJ_SESSION_NAME ?? "default",
): void {
	const path = zellijPlacementStatePath(sessionName);
	const temporaryPath = `${path}.${process.pid}.tmp`;
	writeFileSync(temporaryPath, `${JSON.stringify(state)}\n`, "utf8");
	renameSync(temporaryPath, path);
}

export function resetZellijPlacementState(sessionName = process.env.ZELLIJ_SESSION_NAME ?? "default"): void {
	const path = zellijPlacementStatePath(sessionName);

	if (existsSync(path)) rmSync(path, { force: true });
}
