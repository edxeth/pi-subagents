import { mkdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "./errors.ts";
import { assertProcessIdentity, PROCESS_IDENTITY_SCHEMA, type ProcessIdentity } from "./liveness.ts";
import {
	assertAbsolute,
	CHILD_FILE,
	decodeJson,
	describeSchemaError,
	MISSING_ENTRY_SCHEMA,
	RECORD_FILE,
	replaceFile,
} from "./record-files.ts";

export type WorktreeOwner =
	| { kind: "session"; sessionFile: string }
	| { kind: "vf-run"; runId: string; runDir: string };

export type WorktreeLifecycleState = "launching" | "running" | "restarting" | "stopping" | "stopped" | "captured";

export interface WorktreeRecord {
	childSessionId: string;
	childId: string;
	agent: string;
	branch: string;
	snapshotCommit: string;
	lastCaptureCommit: string | null;
	parentRoot: string;
	relativeCwd: string;
	worktreePath: string;
	owner: WorktreeOwner;
	state: WorktreeLifecycleState;
}

const NON_EMPTY_STRING = Type.String({ minLength: 1 });

const RECORD_SCHEMA = Type.Object({
	childSessionId: NON_EMPTY_STRING,
	childId: NON_EMPTY_STRING,
	agent: NON_EMPTY_STRING,
	branch: NON_EMPTY_STRING,
	snapshotCommit: NON_EMPTY_STRING,
	lastCaptureCommit: Type.Union([NON_EMPTY_STRING, Type.Null()]),
	parentRoot: NON_EMPTY_STRING,
	relativeCwd: Type.String(),
	worktreePath: NON_EMPTY_STRING,
	owner: Type.Union([
		Type.Object({ kind: Type.Literal("session"), sessionFile: NON_EMPTY_STRING }),
		Type.Object({ kind: Type.Literal("vf-run"), runId: NON_EMPTY_STRING, runDir: NON_EMPTY_STRING }),
	]),
	state: Type.Union([
		Type.Literal("launching"),
		Type.Literal("running"),
		Type.Literal("restarting"),
		Type.Literal("stopping"),
		Type.Literal("stopped"),
		Type.Literal("captured"),
	]),
});

function malformed(file: string, reason: string) {
	return new ChildWorktreeError("malformed-record", `the worktree record file ${file} cannot be used: ${reason}`);
}

export async function writeRecord(folder: string, record: WorktreeRecord) {
	assertAbsolute(folder, "the records folder");

	if (!Value.Check(RECORD_SCHEMA, record)) {
		throw new Error(
			`refusing to write an invalid worktree record to ${folder}: ${describeSchemaError(Value.Errors(RECORD_SCHEMA, record)[0])}`,
		);
	}

	await mkdir(folder, { recursive: true });
	await replaceFile(join(folder, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

export async function removeRecord(folder: string) {
	assertAbsolute(folder, "the records folder");
	await unlink(join(folder, RECORD_FILE));
}

export async function readRecord(folder: string) {
	const file = join(folder, RECORD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		throw malformed(file, Value.Check(MISSING_ENTRY_SCHEMA, error) ? "it does not exist" : String(error));
	}

	const record: WorktreeRecord = decodeJson(text, RECORD_SCHEMA, (reason) => malformed(file, reason));

	return record;
}

export async function writeChildIdentity(folder: string, identity: ProcessIdentity) {
	assertAbsolute(folder, "the records folder");
	assertProcessIdentity(identity, "a child identity");
	await replaceFile(join(folder, CHILD_FILE), `${JSON.stringify({ pid: identity.pid, pgid: identity.pgid })}\n`);
}

export async function removeChildIdentity(folder: string) {
	assertAbsolute(folder, "the records folder");
	await rm(join(folder, CHILD_FILE), { force: true });
}

export async function readChildIdentity(folder: string) {
	const file = join(folder, CHILD_FILE);
	let text: string;

	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return null;

		throw malformed(file, String(error));
	}

	const identity = decodeJson(text, PROCESS_IDENTITY_SCHEMA, (reason) => malformed(file, reason));

	return { pid: identity.pid, pgid: identity.pgid } satisfies ProcessIdentity;
}
