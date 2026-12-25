import type { StatusParams } from "./subagent-status-request.ts";

export function subagentStatusCall(params: StatusParams & { who: string }) {
	const fields = Object.entries(params).flatMap(([name, value]) =>
		value === undefined ? [] : [`${name}: ${JSON.stringify(value)}`],
	);

	return `subagent_status({ ${fields.join(", ")} })`;
}
