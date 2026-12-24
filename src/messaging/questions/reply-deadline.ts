export const PI_SUBAGENT_REPLY_DEADLINE = "PI_SUBAGENT_REPLY_DEADLINE";

const DEFAULT_REPLY_DEADLINE_SECONDS = 600;

const MS_PER_SECOND = 1000;

export function replyDeadlineMs(env: NodeJS.ProcessEnv) {
	const raw = env[PI_SUBAGENT_REPLY_DEADLINE]?.trim();

	if (!raw) return DEFAULT_REPLY_DEADLINE_SECONDS * MS_PER_SECOND;
	const seconds = Number(raw);

	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(seconds) || seconds <= 0) {
		throw new Error(
			`${PI_SUBAGENT_REPLY_DEADLINE} must be a positive whole number of seconds, not ${JSON.stringify(raw)}.`,
		);
	}

	return seconds * MS_PER_SECOND;
}
