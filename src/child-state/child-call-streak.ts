import { createHash } from "node:crypto";
import { PI_SUBAGENTS_TOOL_NAMES } from "../tools/tool-names.ts";
import type { ChildCallStreak } from "./child-state-sidecar.ts";
import type { JsonValue } from "../session/session-json.ts";

const UNCOUNTED_TOOL_NAMES: ReadonlySet<string> = new Set(["codemode", ...PI_SUBAGENTS_TOOL_NAMES]);

function digest(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

interface FinishedCall {
	id: string;
	name: string;
	argsPreview: string;
	isError: boolean;
	resultContent: JsonValue | undefined;
	parentId?: string;
}

interface CallStreakCounter {
	started(id: string, args: JsonValue | undefined, parentId: string | undefined): void;
	finished(call: FinishedCall): ChildCallStreak | undefined;
}

export function createCallStreakCounter() {
	const argsDigests = new Map<string, string>();
	const ranNestedCalls = new Set<string>();
	let streak: { key: string; value: ChildCallStreak } | undefined;

	return {
		started(id, args, parentId) {
			if (parentId !== undefined) ranNestedCalls.add(parentId);
			else argsDigests.set(id, digest(JSON.stringify(args ?? {})));
		},
		finished(call) {
			const nested = ranNestedCalls.delete(call.id);

			if (call.parentId !== undefined) return streak?.value;
			const argsDigest = argsDigests.get(call.id);
			argsDigests.delete(call.id);

			if (argsDigest === undefined || nested || UNCOUNTED_TOOL_NAMES.has(call.name)) {
				streak = undefined;

				return undefined;
			}

			const kind = call.isError ? "same-failure" : "same-result";
			const outcome = call.isError ? "" : digest(JSON.stringify(call.resultContent ?? null));
			const key = [kind, call.name, argsDigest, outcome].join("\n");
			const count = streak?.key === key ? streak.value.count + 1 : 1;
			streak = { key, value: { kind, name: call.name, args: call.argsPreview, count } };

			return streak.value;
		},
	} satisfies CallStreakCounter;
}
