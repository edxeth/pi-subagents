import { closeSync, constants, openSync, readSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { JOB_ID } from "../../child-state/recorded-ids.ts";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import { isFsError } from "./fs-errors.ts";
import {
	isFolderName,
	isJobLogFileName,
	isSessionFolderName,
	jobLogNameForm,
	jobLogTempRoot,
	subagentJobLogSession,
} from "./job-log-folders.ts";

const HEADER_BYTES = 16 * 1024;

function readHead(file: string) {
	let fd: number | undefined;

	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
		const buffer = Buffer.alloc(HEADER_BYTES);

		return buffer.subarray(0, readSync(fd, buffer, 0, HEADER_BYTES, 0)).toString("utf8");
	} catch (error) {
		if (isFsError(error)) return undefined;

		throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function headerSessionId(sessionFile: string) {
	const head = readHead(sessionFile);
	const newline = head?.indexOf("\n") ?? -1;

	if (head === undefined || newline === -1) return undefined;
	let header: ReturnType<typeof parseJson>;

	try {
		header = parseJson(head.slice(0, newline));
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	const id = isJsonObject(header) && header.type === "session" ? readJsonString(header.id) : undefined;

	return id !== undefined && isFolderName(id) ? id : undefined;
}

export interface TrustedJobLog {
	path: string;
	root: string;
}

type ChildJobLogPlace = { kind: "ok"; log: TrustedJobLog } | { kind: "refused"; expected: string };

export function childJobLogPlace(sessionFile: string, job: { id: string; logPath: string }) {
	const root = jobLogTempRoot();
	const session = subagentJobLogSession(sessionFile);
	const expected = join(root, "<top-level session>", session ?? "<session>", jobLogNameForm(job.id));

	if (session === undefined || !JOB_ID.test(job.id)) return { kind: "refused", expected } satisfies ChildJobLogPlace;
	const path = job.logPath;

	if (!isAbsolute(path) || normalize(path) !== path) return { kind: "refused", expected } satisfies ChildJobLogPlace;
	const parts = relative(root, path).split(sep);
	const topLevel = parts[0] ?? "";
	const folder = parts[1] ?? "";
	const headerId = headerSessionId(sessionFile);
	const ownFolder = folder === session || (folder !== "" && folder === headerId);
	const name = parts.at(-1) ?? "";

	// WARNING: a subagent that outlived its top-level folder keeps its logs in a session folder of its own.
	const ownSessionFolder = headerId !== undefined && isSessionFolderName(topLevel, headerId);

	const placed =
		isFolderName(topLevel) &&
		isJobLogFileName(name, job.id) &&
		((parts.length === 3 && ownFolder) || (parts.length === 2 && ownSessionFolder));

	return (placed ? { kind: "ok", log: { path, root } } : { kind: "refused", expected }) satisfies ChildJobLogPlace;
}
