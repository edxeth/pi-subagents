import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

const TIMEOUT_KIND_SCHEMA = Type.Union([Type.Literal("timeout"), Type.Literal("idle-timeout")]);

export const REPORT_DETAILS_SCHEMA = Type.Object({
	id: Type.Optional(Type.String()),
	name: Type.Optional(Type.String()),
	status: Type.Optional(Type.String()),
	deliveryState: Type.Optional(Type.String()),
	deliveryId: Type.Optional(Type.String()),
	async: Type.Optional(Type.Boolean()),
	elapsed: Type.Optional(Type.Number()),
	outputTokens: Type.Optional(Type.Number()),
	exitCode: Type.Optional(Type.Number()),
	summary: Type.Optional(Type.String()),
	summarySource: Type.Optional(
		Type.Union([Type.Literal("subagent"), Type.Literal("runtime"), Type.Literal("watcher-reaped")]),
	),
	timedOut: Type.Optional(TIMEOUT_KIND_SCHEMA),
	timedOutAfter: Type.Optional(Type.Number()),
	timeoutBlocksResume: Type.Optional(Type.Boolean()),
	timeoutKillFailed: Type.Optional(Type.Boolean()),
	timeoutWrapUp: Type.Optional(
		Type.Object({ kind: TIMEOUT_KIND_SCHEMA, seconds: Type.Number(), threshold: Type.Number() }),
	),
	error: Type.Optional(Type.String()),
	errorMessage: Type.Optional(Type.String()),
	contextTokens: Type.Optional(Type.Number()),
	contextWindow: Type.Optional(Type.Number()),
	timeout: Type.Optional(Type.Number()),
	message: Type.Optional(Type.String()),
});

export type ReportDetails = Static<typeof REPORT_DETAILS_SCHEMA>;

const TEXT_BLOCK_SCHEMA = Type.Object({ type: Type.Literal("text"), text: Type.String() });

export function detailsOf(result: AgentToolResult<unknown>) {
	if (!Value.Check(REPORT_DETAILS_SCHEMA, result.details)) throw new Error("The tool result has malformed details.");

	return result.details;
}

export function textOf(result: AgentToolResult<unknown>) {
	const block = result.content[0];

	if (!Value.Check(TEXT_BLOCK_SCHEMA, block)) throw new Error("The tool result does not start with a text block.");

	return block.text;
}
