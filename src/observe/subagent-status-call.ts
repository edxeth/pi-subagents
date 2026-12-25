import { SUBAGENT_STATUS_TOOL_NAME } from "../tools/tool-names.ts";
import type { StatusParams } from "./subagent-status-request.ts";

export function subagentStatusCall(params: StatusParams & { who: string }) {
	const fields = Object.entries(params).flatMap(([name, value]) =>
		value === undefined ? [] : [`${name}: ${JSON.stringify(value)}`],
	);

	return `${SUBAGENT_STATUS_TOOL_NAME}({ ${fields.join(", ")} })`;
}
