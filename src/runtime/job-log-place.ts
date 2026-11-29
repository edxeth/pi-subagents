import { closeSync, constants, openSync, readSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import { getArtifactStorageRoot } from "../artifact-storage.ts";
import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";
import { JOB_LOG_FOLDER } from "./background-job-log.ts";

export const JOB_ID = /^j-[0-9a-f]{1,16}$/;

const SESSION_FILE_SUFFIX = /\.jsonl$/;

const HEADER_BYTES = 16 * 1024;

function isFolderName(name: string) {
	return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes(sep);
}

export function subagentJobLogSession(sessionFile: string) {
	const name = basename(sessionFile).replace(SESSION_FILE_SUFFIX, "");

	return isFolderName(name) ? name : undefined;
}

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

export function jobLogSession(env: NodeJS.ProcessEnv, sessionId: string) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	return (sessionFile ? subagentJobLogSession(sessionFile) : undefined) ?? sessionId;
}

export interface TrustedJobLog {
	path: string;
	root: string;
}

type JobLogPlace = { kind: "ok"; log: TrustedJobLog } | { kind: "refused"; expected: string };

export function childJobLogPlace(sessionFile: string, job: { id: string; logPath: string }) {
	const root = getArtifactStorageRoot();
	const session = subagentJobLogSession(sessionFile);
	const expected = join(root, "<project>", "artifacts", session ?? "<session>", JOB_LOG_FOLDER, `${job.id}.log`);

	if (session === undefined || !JOB_ID.test(job.id)) return { kind: "refused", expected } satisfies JobLogPlace;
	const path = job.logPath;

	if (!isAbsolute(path) || normalize(path) !== path) return { kind: "refused", expected } satisfies JobLogPlace;
	const parts = relative(root, path).split(sep);
	const project = parts[0] ?? "";
	const folder = parts[2] ?? "";
	const ownFolder = folder === session || (folder !== "" && folder === headerSessionId(sessionFile));

	const placed =
		parts.length === 5 &&
		project !== "" &&
		project !== "." &&
		project !== ".." &&
		parts[1] === "artifacts" &&
		ownFolder &&
		parts[3] === JOB_LOG_FOLDER &&
		parts[4] === `${job.id}.log`;

	return (placed ? { kind: "ok", log: { path, root } } : { kind: "refused", expected }) satisfies JobLogPlace;
}
