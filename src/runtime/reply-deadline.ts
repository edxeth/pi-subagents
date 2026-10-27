/**
 * The reply deadline of a child's question (ADR 0006, "Questions"; ticket
 * 14): how long a child may wait for its parent's answer before its run ends
 * as "needs input". It is an absolute instant, counted from when the child
 * asked, and separate from the `timeout` and `idle-timeout` budgets: the
 * parent enforces those, and a time-limit kill that comes first still wins
 * (ADR 0006, "Terminal outcome precedence").
 *
 * The agent file sets it with `reply-deadline: <seconds>`; the launch, the
 * resume and the wrap-up restart pass it in `PI_SUBAGENT_REPLY_DEADLINE`,
 * blank when the agent file leaves it unset, so a child never inherits its
 * parent's value.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export const PI_SUBAGENT_REPLY_DEADLINE = "PI_SUBAGENT_REPLY_DEADLINE";

/** `reply-deadline` unset: a child waits at most 10 minutes for an answer. */
const DEFAULT_REPLY_DEADLINE_SECONDS = 600;

const MS_PER_SECOND = 1000;

/** The child's reply deadline in milliseconds: the launch's value, or the default when the agent file sets none. */
export function replyDeadlineMs(env: NodeJS.ProcessEnv): number {
	const raw = env[PI_SUBAGENT_REPLY_DEADLINE]?.trim();

	if (!raw) return DEFAULT_REPLY_DEADLINE_SECONDS * MS_PER_SECOND;
	const seconds = Number(raw);

	// The launch writes a validated positive integer; anything else is a broken environment, never the default.
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(seconds) || seconds <= 0) {
		throw new Error(
			`${PI_SUBAGENT_REPLY_DEADLINE} must be a positive whole number of seconds, not ${JSON.stringify(raw)}.`,
		);
	}

	return seconds * MS_PER_SECOND;
}
