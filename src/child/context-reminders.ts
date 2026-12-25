import { launchedContextWarning } from "../launch-contract/child-launch-env.ts";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type SubagentContextUsage, usableContextUsage } from "./context-usage.ts";

function isPersistedReminderPayload(value: unknown): value is { sentThresholds: unknown[] } {
	return value instanceof Object && "sentThresholds" in value && Array.isArray(value.sentThresholds);
}

function isReminderThreshold(value: unknown): value is number {
	return Number.isFinite(value);
}

export const SUBAGENT_CONTEXT_REMINDER_ENTRY = "pi-subagent-context-reminders";

interface SelectedContextReminder {
	threshold: number;
	message: string;
	sentThresholds: number[];
}

const REMINDER_STAGES = 3;

const HIGHEST_THRESHOLD = 99;

export function getContextReminderThresholds(startingThreshold: number, step: number) {
	const scheduled = Array.from({ length: REMINDER_STAGES }, (_, stage) =>
		Math.min(startingThreshold + stage * step, HIGHEST_THRESHOLD),
	);

	return [...new Set(scheduled)];
}

export function finalContextWarningThreshold(startingThreshold: number, step: number) {
	return getContextReminderThresholds(startingThreshold, step).at(REMINDER_STAGES - 1);
}

export function rearmContextThresholds(percent: number, sentThresholds: ReadonlySet<number>) {
	const held = [...sentThresholds].filter((threshold) => percent >= threshold).toSorted((a, b) => a - b);

	return held.length === sentThresholds.size ? null : held;
}

function formatCompactTokens(tokens: number) {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (tokens >= 1_000) {
		return `${Math.round(tokens / 1_000)}K`;
	}

	return `${Math.round(tokens)}`;
}

function formatUsage(usage: SubagentContextUsage) {
	return `${formatCompactTokens(usage.tokens)}/${formatCompactTokens(
		usage.contextWindow,
	)} tokens (${usage.percent.toFixed(1)}%)`;
}

function getReminderMessage(stage: number, usage: SubagentContextUsage) {
	const currentUsage = formatUsage(usage);

	if (stage === 0) {
		return (
			`Your own context window is at ${currentUsage}; compaction is approaching. ` +
			"Avoid new scope and start bringing the current work to a close."
		);
	}

	if (stage === 1) {
		return (
			`Your own context window is at ${currentUsage}; compaction is close. ` +
			"Wrap up now, even if the work is partially finished — still complete and report per your instructions."
		);
	}

	return (
		`Your own context window is critically full (${currentUsage}); compaction is imminent. ` +
		"Stop taking new actions and deliver your result now per your instructions, even if incomplete."
	);
}

export function selectContextReminder(
	startingThreshold: number,
	step: number,
	usage: SubagentContextUsage,
	sentThresholds: ReadonlySet<number>,
) {
	const thresholds = getContextReminderThresholds(startingThreshold, step);
	const crossed = thresholds.filter((threshold) => usage.percent >= threshold && !sentThresholds.has(threshold));

	const threshold = crossed.at(-1);

	if (threshold === undefined) return null;
	const stage = thresholds.indexOf(threshold);
	const nextSent = new Set(sentThresholds);

	for (const candidate of thresholds) {
		if (candidate <= threshold) nextSent.add(candidate);
	}

	return {
		threshold,
		message: getReminderMessage(stage, usage),
		sentThresholds: [...nextSent].toSorted((a, b) => a - b),
	} satisfies SelectedContextReminder;
}

interface SubagentContextReminderState {
	hasDeliveredFinalWarning(): boolean;
}

export function installSubagentContextReminders(pi: ExtensionAPI) {
	const { threshold: startingThreshold, step } = launchedContextWarning();
	const sentThresholds = new Set<number>();
	const pendingThresholds = new Set<number>();
	const pendingMessages = new Map<string, number[]>();

	const restoreSentThresholds = (entries: readonly SessionEntry[]) => {
		sentThresholds.clear();
		pendingThresholds.clear();
		pendingMessages.clear();

		for (const entry of entries) {
			if (
				entry.type !== "custom" ||
				entry.customType !== SUBAGENT_CONTEXT_REMINDER_ENTRY ||
				!isPersistedReminderPayload(entry.data)
			) {
				continue;
			}

			sentThresholds.clear();

			for (const threshold of entry.data.sentThresholds) {
				if (isReminderThreshold(threshold)) sentThresholds.add(threshold);
			}
		}
	};

	const rearmSentThresholds = (percent: number) => {
		const rearmed = rearmContextThresholds(percent, sentThresholds);

		if (!rearmed) return;

		sentThresholds.clear();

		for (const threshold of rearmed) sentThresholds.add(threshold);
		pi.appendEntry(SUBAGENT_CONTEXT_REMINDER_ENTRY, { sentThresholds: rearmed });
	};

	const queueReminder = (ctx: ExtensionContext) => {
		if (startingThreshold === null) return;
		const usage = usableContextUsage(ctx);

		if (!usage) return;
		rearmSentThresholds(usage.percent);

		const reminder = selectContextReminder(
			startingThreshold,
			step,
			usage,
			new Set([...sentThresholds, ...pendingThresholds]),
		);

		if (!reminder) return;

		pi.sendUserMessage(reminder.message, { deliverAs: "steer" });
		pendingMessages.set(reminder.message, reminder.sentThresholds);

		for (const threshold of reminder.sentThresholds) {
			if (!sentThresholds.has(threshold)) pendingThresholds.add(threshold);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		restoreSentThresholds(ctx.sessionManager.getEntries());
	});

	pi.on("message_end", (event) => {
		const message = event.message;

		if (message.role !== "user" || !Array.isArray(message.content)) return;

		const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

		const deliveredThresholds = pendingMessages.get(text);

		if (!deliveredThresholds) return;
		pendingMessages.delete(text);

		for (const threshold of deliveredThresholds) {
			sentThresholds.add(threshold);
			pendingThresholds.delete(threshold);
		}

		pi.appendEntry(SUBAGENT_CONTEXT_REMINDER_ENTRY, {
			sentThresholds: [...sentThresholds].toSorted((a, b) => a - b),
		});
	});

	pi.on("turn_end", (event, ctx) => {
		const turnMessage = event.message;

		if (
			turnMessage.role === "assistant" &&
			(turnMessage.stopReason === "error" || turnMessage.stopReason === "aborted")
		) {
			return;
		}

		queueReminder(ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		const assistant = event.messages.findLast((message) => message.role === "assistant");

		if (assistant?.stopReason === "error" || assistant?.stopReason === "aborted") {
			pendingThresholds.clear();
			pendingMessages.clear();

			return;
		}

		if (assistant?.stopReason === "toolUse") return;
		queueReminder(ctx);
	});

	const finalThreshold = startingThreshold === null ? undefined : finalContextWarningThreshold(startingThreshold, step);

	return {
		hasDeliveredFinalWarning: () => finalThreshold !== undefined && sentThresholds.has(finalThreshold),
	} satisfies SubagentContextReminderState;
}
