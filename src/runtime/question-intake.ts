import type { Letter } from "../session/inbox.ts";
import type { MemberRelation } from "./message-rules.ts";

/**
 * The receiver's half of a child's question (ADR 0006, "Questions", check 4):
 * whether this session can answer it while the child runs. It cannot when it
 * waits for that child's result (a sync launch or `subagent_wait`: its model
 * reads nothing until the child ends) or when it runs in print mode, which
 * always waits for its children and never takes a turn from idle. Then the
 * receiver declines the question unshown and the child ends its run with it as
 * "needs input". Checked after the receiver's `message-from` rule and the
 * size checks, before the budgets, so a declined question spends none.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Why the receiver declines this letter, or undefined when it is not a question it must decline. */
export function questionDecline(
	letter: Letter,
	relation: MemberRelation,
	awaited: boolean,
	oneShot: boolean,
): string | undefined {
	if (letter.kind !== "question" || relation !== "child") return undefined;

	if (awaited) return "your parent waits for your result and reads nothing until you finish";

	return oneShot ? "your parent runs in print mode and reads nothing until you finish" : undefined;
}
