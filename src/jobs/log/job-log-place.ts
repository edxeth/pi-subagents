import { closeSync, constants, openSync, readSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import { isFolderName, jobLogTempRoot, shortSessionName, subagentJobLogSession } from "./job-log-folders.ts";

export const JOB_ID = /^j-[0-9a-f]{1,16}$/;

const HEADER_BYTES = 16 * 1024;

function readHead(file: string) {
	let fd: number | undefined;

	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
		const buffer = Buffer.alloc(HEADER_BYTES);

		return buffer.subarray(0, readSync(fd, buffer, 0, HEADER_BYTES, 0)).toString("utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error) return undefined;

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

const LOG_NAME_SUFFIX = /^-[0-9a-f]{16}\.log$/;

type JobLogPlace = { kind: "ok"; log: TrustedJobLog } | { kind: "refused"; expected: string };

function isLogName(name: string, id: string) {
	return name === `${id}.log` || (name.startsWith(id) && LOG_NAME_SUFFIX.test(name.slice(id.length)));
}

// WARNING: a subagent that outlived its top-level folder keeps its logs in a session folder of its own, `<short id>-<6 hex>`.
function isOwnSessionFolder(name: string, sessionId: string | undefined) {
	if (sessionId === undefined) return false;
	const short = shortSessionName(sessionId);

	return name.startsWith(`${short}-`) && /^[0-9a-f]{6}$/.test(name.slice(short.length + 1));
}

export function childJobLogPlace(sessionFile: string, job: { id: string; logPath: string }) {
	const root = jobLogTempRoot();
	const session = subagentJobLogSession(sessionFile);
	const expected = join(root, "<top-level session>", session ?? "<session>", `${job.id}-<16 hex digits>.log`);

	if (session === undefined || !JOB_ID.test(job.id)) return { kind: "refused", expected } satisfies JobLogPlace;
	const path = job.logPath;

	if (!isAbsolute(path) || normalize(path) !== path) return { kind: "refused", expected } satisfies JobLogPlace;
	const parts = relative(root, path).split(sep);
	const topLevel = parts[0] ?? "";
	const folder = parts[1] ?? "";
	const headerId = headerSessionId(sessionFile);
	const ownFolder = folder === session || (folder !== "" && folder === headerId);
	const name = parts.at(-1) ?? "";

	const placed =
		isFolderName(topLevel) &&
		isLogName(name, job.id) &&
		((parts.length === 3 && ownFolder) || (parts.length === 2 && isOwnSessionFolder(topLevel, headerId)));

	return (placed ? { kind: "ok", log: { path, root } } : { kind: "refused", expected }) satisfies JobLogPlace;
}
