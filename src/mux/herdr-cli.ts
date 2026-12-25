import { execFile, type ExecFileException, spawnSync } from "node:child_process";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonNumber,
	readJsonString,
} from "../session/session-json.ts";

type HerdrProgram = "herdr-core" | "herdr-app";

const CLI_TIMEOUT_MS = 10_000;

const CLI_OPTIONS = { encoding: "utf8", timeout: CLI_TIMEOUT_MS, killSignal: "SIGKILL" } as const;

// WARNING: an empty string counts as an unset field.
export function stringField(record: JsonObject, field: string) {
	return readJsonString(record[field]) || undefined;
}

export class HerdrCliError extends Error {
	readonly exitCode: number | undefined;

	readonly kind: string | undefined;

	constructor(program: HerdrProgram, operation: string, exitCode: number | undefined, detail: string, kind?: string) {
		super(`${program} ${operation} failed: ${detail}`);
		this.name = "HerdrCliError";
		this.exitCode = exitCode;
		this.kind = kind;
	}
}

function errorReply(stderr: string) {
	try {
		const reply = parseJson(stderr);

		return isJsonObject(reply) && isJsonObject(reply.error) ? reply.error : undefined;
	} catch {
		return undefined;
	}
}

function cliFailure(
	program: HerdrProgram,
	operation: string,
	exitCode: number | undefined,
	stderr: string,
	fallback: string,
) {
	const text = stderr.trim();
	const reply = errorReply(text);
	const detail = (reply && stringField(reply, "message")) ?? (text || fallback);

	return new HerdrCliError(program, operation, exitCode, detail, reply && stringField(reply, "kind"));
}

function parseReply(program: HerdrProgram, operation: string, stdout: string) {
	let reply: JsonValue;

	try {
		reply = parseJson(stdout);
	} catch {
		throw new HerdrCliError(program, operation, 0, `malformed JSON: ${stdout.trim().slice(0, 200)}`);
	}

	if (!isJsonObject(reply)) throw new HerdrCliError(program, operation, 0, "expected a JSON object");

	return reply;
}

export function runCli(program: HerdrProgram, operation: string, args: string[]) {
	const { error, status, signal, stdout, stderr } = spawnSync(program, args, CLI_OPTIONS);

	if (error) throw new HerdrCliError(program, operation, undefined, error.message);

	if (status !== 0) throw cliFailure(program, operation, status ?? undefined, stderr, `exit ${status ?? signal}`);

	return stdout;
}

function exitCodeOf(error: ExecFileException) {
	return readJsonNumber(error.code ?? undefined);
}

export function runCliAsync(program: HerdrProgram, operation: string, args: string[]) {
	return new Promise<string>((resolve, reject) => {
		execFile(program, args, CLI_OPTIONS, (error, stdout, stderr) => {
			if (error) reject(cliFailure(program, operation, exitCodeOf(error), stderr, error.message));
			else resolve(stdout);
		});
	});
}

export function runCliJson(program: HerdrProgram, operation: string, args: string[]) {
	return parseReply(program, operation, runCli(program, operation, args));
}

export async function runCliJsonAsync(program: HerdrProgram, operation: string, args: string[]) {
	return parseReply(program, operation, await runCliAsync(program, operation, args));
}
