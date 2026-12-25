import type { MessageKind } from "../messaging/inbox.ts";
import type { StatusParams } from "../observe/subagent-status-request.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME, SUBAGENT_STATUS_TOOL_NAME } from "../tools/tool-names.ts";

type StatusCall = StatusParams & { who: string };

interface MessageCall {
	to: string;
	kind: MessageKind;
	message: string;
}

function callText(tool: string, args: StatusCall | MessageCall) {
	const fields = Object.entries(args).flatMap(([name, value]) =>
		value === undefined ? [] : [`${name}: ${JSON.stringify(value)}`],
	);

	return `${tool}({ ${fields.join(", ")} })`;
}

export function subagentStatusCall(params: StatusCall) {
	return callText(SUBAGENT_STATUS_TOOL_NAME, params);
}

export function subagentMessageCall(params: MessageCall) {
	return callText(SUBAGENT_MESSAGE_TOOL_NAME, params);
}
