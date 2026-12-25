import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";

export type CliJson = null | boolean | number | string | CliJson[] | CliJsonObject;

export interface CliJsonObject {
	[key: string]: CliJson | undefined;
}

type HerdrProgram = "herdr-core" | "herdr-app";

const CLI_TIMEOUT_MS = 10_000;

const CLI_OPTIONS = { encoding: "utf8", timeout: CLI_TIMEOUT_MS, killSignal: "SIGKILL" } as const;

const JSON_OBJECT_SCHEMA = Type.Object({});

const NON_EMPTY_STRING_SCHEMA = Type.String({ minLength: 1 });

const FINITE_NUMBER_SCHEMA = Type.Number();

const EXEC_FAILURE_SCHEMA = Type.Object({
	message: Type.String(),
	code: Type.Optional(Type.Union([Type.Number(), Type.String()])),
	stderr: Type.Optional(Type.String()),
});

const EXEC_EXIT_SCHEMA = Type.Object({ code: Type.Number() });

const execFileAsync = promisify(execFile);

export function parseCliJson(text: string) {
	return JSON.parse(text);
}

export function isCliJsonObject(value: CliJson | undefined): value is CliJsonObject {
	return Value.Check(JSON_OBJECT_SCHEMA, value);
}

export function stringField(record: CliJsonObject, field: string) {
	const value = record[field];

	return Value.Check(NON_EMPTY_STRING_SCHEMA, value) ? value : undefined;
}

export function numberField(record: CliJsonObject, field: string) {
	const value = record[field];

	return Value.Check(FINITE_NUMBER_SCHEMA, value) ? value : undefined;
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
		const reply = parseCliJson(stderr);

		return isCliJsonObject(reply) && isCliJsonObject(reply.error) ? reply.error : undefined;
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
	let reply: ReturnType<typeof parseCliJson>;

	try {
		reply = parseCliJson(stdout);
	} catch {
		throw new HerdrCliError(program, operation, 0, `malformed JSON: ${stdout.trim().slice(0, 200)}`);
	}

	if (!isCliJsonObject(reply)) throw new HerdrCliError(program, operation, 0, "expected a JSON object");

	return reply;
}

export function runCli(program: HerdrProgram, operation: string, args: string[]) {
	const { error, status, signal, stdout, stderr } = spawnSync(program, args, CLI_OPTIONS);

	if (error) throw new HerdrCliError(program, operation, undefined, error.message);

	if (status !== 0) throw cliFailure(program, operation, status ?? undefined, stderr, `exit ${status ?? signal}`);

	return stdout;
}

export async function runCliAsync(program: HerdrProgram, operation: string, args: string[]) {
	try {
		return (await execFileAsync(program, args, CLI_OPTIONS)).stdout;
	} catch (error) {
		if (!Value.Check(EXEC_FAILURE_SCHEMA, error)) {
			throw new HerdrCliError(program, operation, undefined, String(error));
		}

		const exitCode = Value.Check(EXEC_EXIT_SCHEMA, error) ? error.code : undefined;

		throw cliFailure(program, operation, exitCode, error.stderr ?? "", error.message);
	}
}

export function runCliJson(program: HerdrProgram, operation: string, args: string[]) {
	return parseReply(program, operation, runCli(program, operation, args));
}

export async function runCliJsonAsync(program: HerdrProgram, operation: string, args: string[]) {
	return parseReply(program, operation, await runCliAsync(program, operation, args));
}
