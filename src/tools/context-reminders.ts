import type { ContextUsage, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadOptionalTypebox } from "./optional-dependency.ts";

// Validated through the optional loader, never a static import: this module is
// part of the child extension graph, which must still load when typebox cannot
// be resolved.
const typebox = loadOptionalTypebox();

/** Persisted payload of a context-reminder entry; elements are filtered to numbers on read. */
const PERSISTED_REMINDER_SCHEMA = typebox?.Type?.Object({ sentThresholds: typebox.Type.Array(typebox.Type.Unknown()) });

const NUMBER_SCHEMA = typebox?.Type?.Number();

function isPersistedReminderPayload(value: unknown): value is { sentThresholds: unknown[] } {
	if (PERSISTED_REMINDER_SCHEMA && typebox?.Value?.Check) {
		return typebox.Value.Check(PERSISTED_REMINDER_SCHEMA, value);
	}

	// Plain-JSON fallback: exact for persisted JSON — object envelope, array payload.
	return value instanceof Object && "sentThresholds" in value && Array.isArray(value.sentThresholds);
}

function isReminderThreshold(value: unknown): value is number {
	if (NUMBER_SCHEMA && typebox?.Value?.Check) return typebox.Value.Check(NUMBER_SCHEMA, value);

	// Plain-JSON fallback: Number.isFinite alone rejects every non-number in the JSON domain.
	return Number.isFinite(value);
}

export const PI_SUBAGENT_CONTEXT_WARN_THRESHOLD = "PI_SUBAGENT_CONTEXT_WARN_THRESHOLD";

export const PI_SUBAGENT_CONTEXT_WARN_STEP = "PI_SUBAGENT_CONTEXT_WARN_STEP";

export const SUBAGENT_CONTEXT_REMINDER_ENTRY = "pi-subagent-context-reminders";

/** Session entry recording how a child's run ended. */
export const SUBAGENT_COMPLETION_ENTRY = "pi-subagent-completion";

/** The child stopped because its context-warning policy told it to. */
export const SUBAGENT_CONTEXT_PRESSURE_REASON = "context-pressure";

/** The child failed while it was already holding the final warning. */
export const SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON = "context-pressure-failure";

const DEFAULT_CONTEXT_WARN_STEP = 5;

export interface SubagentContextUsage {
	tokens: number;
	contextWindow: number;
	percent: number;
}

export interface SelectedContextReminder {
	threshold: number;
	message: string;
	sentThresholds: number[];
}

/**
 * Parse the opt-in starting percentage used by subagent context reminders.
 * `off`, an empty value, and invalid values disable reminders. Values above
 * 90 are rejected so all three reminders can fire before 100% usage.
 */
export function parseContextWarnThreshold(raw: string | undefined): number | null {
	if (!raw) return null;
	const normalized = raw.trim().toLowerCase();

	if (!normalized || normalized === "off") return null;
	const match = normalized.match(/^(\d+(?:\.\d+)?)%?$/);

	if (!match) return null;
	const threshold = Math.floor(Number.parseFloat(match[1]));

	return threshold >= 1 && threshold <= 99 ? threshold : null;
}

/**
 * Parse the increment between progressive context reminders. Decimal values are
 * rounded down to the nearest integer; the minimum step is 1%. Falls back to
 * the default 5% step for missing or invalid values so the feature still works
 * when only `context-warn-threshold` is set.
 */
export function parseContextWarnStep(raw: string | undefined): number {
	if (!raw) return DEFAULT_CONTEXT_WARN_STEP;
	const match = raw.trim().match(/^(\d+(?:\.\d+)?)%?$/);

	if (!match) return DEFAULT_CONTEXT_WARN_STEP;
	const step = Math.floor(Number.parseFloat(match[1]));

	return step >= 1 && step <= 99 ? step : DEFAULT_CONTEXT_WARN_STEP;
}

export function getContextReminderThresholds(startingThreshold: number, step: number): number[] {
	const scheduled = [startingThreshold, startingThreshold + step, startingThreshold + 2 * step].map((threshold) =>
		Math.min(threshold, 99),
	);

	const unique: number[] = [];

	for (const threshold of scheduled) {
		if (!unique.includes(threshold)) unique.push(threshold);
	}

	return unique;
}

/**
 * A warning is held only while usage stays at or above its threshold. Once
 * usage falls below one — after compaction, or after any other drop — that
 * warning becomes available again, so a child that keeps running is never left
 * without warnings. Returns the remaining held thresholds, or `null` when
 * nothing was rearmed.
 */
export function rearmContextThresholds(percent: number, sentThresholds: ReadonlySet<number>): number[] | null {
	const held = [...sentThresholds].filter((threshold) => percent >= threshold).toSorted((a, b) => a - b);

	return held.length === sentThresholds.size ? null : held;
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	}

	if (tokens >= 1_000) {
		return `${Math.round(tokens / 1_000)}K`;
	}

	return `${Math.round(tokens)}`;
}

function formatUsage(usage: SubagentContextUsage): string {
	return `${formatCompactTokens(usage.tokens)}/${formatCompactTokens(
		usage.contextWindow,
	)} tokens (${usage.percent.toFixed(1)}%)`;
}

function getReminderMessage(stage: number, usage: SubagentContextUsage): string {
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

/**
 * True when the snapshot can drive reminder decisions: finite token count and
 * percentage (both are null while usage is unknown, e.g. right after
 * compaction) and a finite positive window.
 */
function hasUsableContextUsage(usage: ContextUsage | undefined): usage is SubagentContextUsage {
	if (!usage) return false;

	return (
		Number.isFinite(usage.tokens) &&
		Number.isFinite(usage.contextWindow) &&
		Number.isFinite(usage.percent) &&
		usage.contextWindow > 0
	);
}

/**
 * Select at most one reminder for the current usage snapshot. When usage jumps
 * across multiple levels, the most urgent crossed level wins and all lower
 * crossed levels are marked sent so stale reminders are not queued later.
 */
export function selectContextReminder(
	startingThreshold: number | null,
	step: number,
	usage: SubagentContextUsage,
	sentThresholds: ReadonlySet<number>,
): SelectedContextReminder | null {
	if (startingThreshold === null) return null;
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
	};
}

export interface SubagentContextReminderState {
	/**
	 * True while the child is holding the last warning, the only one that tells
	 * it to stop taking new actions. Earlier stages ask it to wind down and do
	 * not end a run, so they must not be read as the cause of an exit.
	 */
	hasDeliveredFinalWarning(): boolean;
}

/** Install the context monitor inside the child Pi process. */
export function installSubagentContextReminders(pi: ExtensionAPI): SubagentContextReminderState {
	const startingThreshold = parseContextWarnThreshold(process.env[PI_SUBAGENT_CONTEXT_WARN_THRESHOLD]);
	const step = parseContextWarnStep(process.env[PI_SUBAGENT_CONTEXT_WARN_STEP]);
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

	// Usage can fall back down — compaction, or a resumed session that was
	// trimmed. Release the warnings the child is no longer above, so it is
	// never left running with every warning spent.
	const rearmSentThresholds = (percent: number) => {
		const rearmed = rearmContextThresholds(percent, sentThresholds);

		if (!rearmed) return;

		sentThresholds.clear();

		for (const threshold of rearmed) sentThresholds.add(threshold);
		pi.appendEntry(SUBAGENT_CONTEXT_REMINDER_ENTRY, { sentThresholds: rearmed });
	};

	const queueReminder = (ctx: ExtensionContext) => {
		if (startingThreshold === null) return;
		const usage = ctx.getContextUsage();

		if (!hasUsableContextUsage(usage)) return;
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
		restoreSentThresholds(ctx.sessionManager?.getEntries?.() ?? []);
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

		// Tool-result hooks run before Pi commits their messages. Turn end is the
		// first boundary where the complete tool batch is visible to context usage.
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

	// The parent cannot read persisted entries from a `--no-session` child, so
	// this state is published through the exit sidecar instead.
	// Only a three-stage schedule reaches the "stop taking new actions" message.
	// Clamping at 99% can collapse the schedule, and a mild warning must never
	// be mistaken for an instruction to stop.
	const scheduled = startingThreshold === null ? [] : getContextReminderThresholds(startingThreshold, step);
	const finalThreshold = scheduled.length === 3 ? scheduled[2] : null;

	return {
		hasDeliveredFinalWarning: () => finalThreshold !== null && sentThresholds.has(finalThreshold),
	};
}
