import type { AgentToolResult, BashToolDetails, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AdoptedOutcome } from "../adopted-jobs.ts";
import { readJsonString } from "../../session/session-json.ts";

export const BASH_TOOL_NAME = "bash";

const BUILTIN_SOURCE_PREFIX = "builtin:";

export type BashDetails = BashToolDetails | undefined;

export type BashResult = AgentToolResult<BashDetails>;

type CallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

export function isBuiltinTool(tool: { sourceInfo: { path: string } } | undefined) {
	return tool?.sourceInfo.path.startsWith(BUILTIN_SOURCE_PREFIX) === true;
}

export function resultText(result: { content?: Array<{ type: string; text?: string }> } | undefined) {
	return (result?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}

export function savedOutputPath(details: BashDetails) {
	return readJsonString(details?.fullOutputPath);
}

function exitCodeOf(structured: BashResult["structuredContent"]) {
	if (!(structured instanceof Object) || !("exit_code" in structured)) return undefined;
	const code = structured.exit_code;

	return Number.isFinite(code) ? Number(code) : undefined;
}

export function outcomeOfResult(result: BashResult) {
	const exitCode = exitCodeOf(result.structuredContent);

	const outcome: AdoptedOutcome =
		exitCode === undefined ? { error: "Pi's bash returned no exit code", failedWhileRunning: true } : { exitCode };

	const savedPath = savedOutputPath(result.details);

	if (savedPath !== undefined) outcome.fullOutputPath = savedPath;

	return outcome;
}

// WARNING: Pi's bash rejects with its output, its saved-output line and its status line: the path comes from Pi's typed details, kept only when Pi's last line before the status names it, and the timeout only from this call's own limit.
export function outcomeOfError(message: string, savedPath: string | undefined, timeoutSeconds: number | undefined) {
	const status = message.split("\n").at(-1) ?? "";
	const outcome: AdoptedOutcome = { error: status };

	if (savedPath !== undefined && message.endsWith(`Full output: ${savedPath}]\n\n${status}`)) {
		outcome.fullOutputPath = savedPath;
	}

	const timedOut = timeoutSeconds === undefined ? undefined : `Command timed out after ${timeoutSeconds} seconds`;

	if (timedOut !== undefined && (status === timedOut || status.startsWith(`${timedOut}. `))) outcome.timedOut = true;
	else outcome.failedWhileRunning = true;

	return outcome;
}

// WARNING: a bash of another extension may answer with text only: a success is then exit 0, and a failure has its code only in the status line Pi's bash ends with.
export function outcomeOfCall({ result, isError }: CallOutcome) {
	const exitCode = exitCodeOf(result.structuredContent);

	if (exitCode !== undefined) return { exitCode } satisfies AdoptedOutcome;

	if (!isError) return { exitCode: 0 } satisfies AdoptedOutcome;
	const text = resultText(result);
	const line = /(?:^|\n)Command exited with code (\d+)\s*$/.exec(text);

	return (line ? { exitCode: Number(line[1]) } : { error: text || "the bash call failed" }) satisfies AdoptedOutcome;
}

export function startedResult(text: string) {
	return {
		content: [{ type: "text", text }],
		details: undefined,
		structuredContent: { output: text, truncated: false, exit_code: 0, wall_time_seconds: 0 },
	} satisfies BashResult;
}
