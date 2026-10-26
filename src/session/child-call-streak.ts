import { createHash } from "node:crypto";
import { PI_SUBAGENTS_TOOL_NAMES } from "../tools/tool-names.ts";
import type { ChildCallStreak } from "./child-state-sidecar.ts";
import type { JsonValue } from "./session-json.ts";

/**
 * Tools whose calls never count. A codemode script runs other calls (a script
 * that ran nested calls under another tool name is excluded the same way), and
 * the subagent tools launch, wait on or stop the child's own children, so a
 * repeated call there is a sync wait, not a loop.
 */
const UNCOUNTED_TOOL_NAMES: ReadonlySet<string> = new Set(["codemode", ...PI_SUBAGENTS_TOOL_NAMES]);

/** A fixed-size key for a possibly large text: the counter keeps keys, not arguments or results. */
function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** A finished tool call as the counter needs it. */
export interface FinishedCall {
	id: string;
	name: string;
	/** The capped argument preview the state file shows. */
	argsPreview: string;
	isError: boolean;
	/**
	 * The result's content blocks as `execute` returned them, images included:
	 * two results are the same only when all of their content is.
	 */
	resultContent: JsonValue | undefined;
	parentId?: string;
}

/** Counts the child's identical top-level calls in a row; see `ChildCallStreak`. */
export interface CallStreakCounter {
	started(id: string, args: JsonValue | undefined, parentId: string | undefined): void;
	/** The streak after this call: undefined when the call never counts. */
	finished(call: FinishedCall): ChildCallStreak | undefined;
}

export function createCallStreakCounter(): CallStreakCounter {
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

			// A nested call belongs to the script that made it: it neither counts nor breaks the streak.
			if (call.parentId !== undefined) return streak?.value;
			const argsDigest = argsDigests.get(call.id);
			argsDigests.delete(call.id);

			// A call that never counts still breaks a run of identical calls.
			if (argsDigest === undefined || nested || UNCOUNTED_TOOL_NAMES.has(call.name)) {
				streak = undefined;

				return undefined;
			}

			const kind = call.isError ? "same-failure" : "same-result";
			// A failure counts whatever its error text; a success only with the same result.
			const outcome = call.isError ? "" : digest(JSON.stringify(call.resultContent ?? null));
			const key = [kind, call.name, argsDigest, outcome].join("\n");
			const count = streak?.key === key ? streak.value.count + 1 : 1;
			streak = { key, value: { kind, name: call.name, args: call.argsPreview, count } };

			return streak.value;
		},
	};
}
