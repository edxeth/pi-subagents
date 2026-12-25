import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { hasErrorCode } from "../error-code.ts";

type SidecarForm = "file" | "pid-file" | "inbox" | "file-per-process";

const SIDECARS = {
	ext: "file",
	inbox: "inbox",
	state: "file",
	worktree: "file",
	exit: "file",
	"task-budget": "file",
	"durable-wait": "pid-file",
	timeout: "file",
	progress: "file",
	wait: "file",
	"wait-end": "file",
	"vf-attempt": "file",
	"run-usage": "file-per-process",
} as const satisfies Record<string, SidecarForm>;

export type SessionSidecarKind = keyof typeof SIDECARS;

const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

const SIDECAR_NAME = new RegExp(String.raw`^(.+\.jsonl)\.(${Object.keys(SIDECARS).join("|")})(-${UUID_V4})?$`, "s");

function isSidecarKind(value: string): value is SessionSidecarKind {
	return Object.hasOwn(SIDECARS, value);
}

export function sessionSidecarPath(sessionFile: string, kind: SessionSidecarKind) {
	return `${sessionFile}.${kind}`;
}

export function parseSidecarName(name: string) {
	const [, session, kind, processSuffix] = SIDECAR_NAME.exec(name) ?? [];

	if (session === undefined || kind === undefined || !isSidecarKind(kind)) return undefined;

	if ((processSuffix !== undefined) !== (SIDECARS[kind] === "file-per-process")) return undefined;

	return { session, kind };
}

export function sidecarForm(kind: SessionSidecarKind) {
	return SIDECARS[kind] satisfies SidecarForm;
}

export function replaceSidecar(path: string, text: string, mode?: number) {
	const temporary = `${path}.${process.pid}.tmp`;

	writeFileSync(temporary, text, { encoding: "utf8", mode });
	renameSync(temporary, path);
}

export function readSidecar(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return undefined;

		throw error;
	}
}
