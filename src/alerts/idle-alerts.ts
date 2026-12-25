import { chargeIdleAlert, IDLE_ALERTS_PER_TASK, remainingIdleAlerts } from "../observe/observation-ledger.ts";
import { formatElapsed } from "../text/elapsed-format.ts";
import type { RunningSubagent } from "../types.ts";

export const PI_SUBAGENT_IDLE_ALERT = "PI_SUBAGENT_IDLE_ALERT";

const DEFAULT_IDLE_ALERT_SECONDS = 600;

// WARNING: a poll adds at most this much silence, so a machine sleep, a clock step or a late poll never fires an alert.
const MAX_SILENCE_STEP_MS = 4000;

const IDLE_ALERT_BACKOFF = 3;

const IDLE_ALERTS_PER_CALL = 3;

export type IdleAlertSetting =
	| { kind: "seconds"; seconds: number }
	| { kind: "off" }
	| { kind: "invalid"; raw: string };

export function parseIdleAlertSetting(raw: string | undefined) {
	const trimmed = raw?.trim() ?? "";

	if (trimmed === "") return { kind: "seconds", seconds: DEFAULT_IDLE_ALERT_SECONDS } satisfies IdleAlertSetting;

	if (trimmed === "off") return { kind: "off" } satisfies IdleAlertSetting;
	const seconds = Number(trimmed);

	if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(seconds))
		return { kind: "invalid", raw: trimmed } satisfies IdleAlertSetting;

	if (seconds === 0) return { kind: "off" } satisfies IdleAlertSetting;

	return { kind: "seconds", seconds } satisfies IdleAlertSetting;
}

export function sessionIdleLimitMs(setting: IdleAlertSetting) {
	return setting.kind === "seconds" ? setting.seconds * 1000 : undefined;
}

export function childIdleLimitMs(child: Pick<RunningSubagent, "idleAlertSeconds">, setting: IdleAlertSetting) {
	if (child.idleAlertSeconds === undefined) return sessionIdleLimitMs(setting);

	return child.idleAlertSeconds > 0 ? child.idleAlertSeconds * 1000 : undefined;
}

export interface SilenceClock {
	progress: string;
	silenceMs: number;
	polledAt: number;
}

export function advanceSilence(clock: SilenceClock | undefined, progress: string | undefined, now: number) {
	if (progress === undefined) return undefined;

	if (clock?.progress !== progress) return { progress, silenceMs: 0, polledAt: now } satisfies SilenceClock;
	const step = Math.min(Math.max(now - clock.polledAt, 0), MAX_SILENCE_STEP_MS);

	return { progress, silenceMs: clock.silenceMs + step, polledAt: now } satisfies SilenceClock;
}

function stepThresholdMs(firstThresholdMs: number, step: number) {
	return firstThresholdMs * IDLE_ALERT_BACKOFF ** step;
}

// WARNING: returns the latest step the silence reached, so a silence held back past several steps (a sync wait, a spent budget) sends one alert, not a burst.
function dueIdleAlertStep(silenceMs: number, firstThresholdMs: number, sent: number) {
	let due: number | undefined;

	for (let step = sent; step < IDLE_ALERTS_PER_CALL; step++) {
		if (silenceMs >= stepThresholdMs(firstThresholdMs, step)) due = step;
	}

	return due;
}

// WARNING: follow-ups never take the task's last idle alert, so a call that starts hanging later in the task still gets its first alert.
const FIRST_ALERT_RESERVE = 1;

function idleFollowUpAllowed(sent: number, remainingInTask: number) {
	return sent === 0 || remainingInTask > FIRST_ALERT_RESERVE;
}

type IdleAlertNext =
	| { kind: "after"; thresholdMs: number }
	| { kind: "last-for-subject" }
	| { kind: "reserved" }
	| { kind: "last-of-task" };

function nextIdleAlert(firstThresholdMs: number, sent: number, remainingInTask: number) {
	if (remainingInTask === 0) return { kind: "last-of-task" } satisfies IdleAlertNext;

	if (sent >= IDLE_ALERTS_PER_CALL) return { kind: "last-for-subject" } satisfies IdleAlertNext;

	if (!idleFollowUpAllowed(sent, remainingInTask)) return { kind: "reserved" } satisfies IdleAlertNext;

	return { kind: "after", thresholdMs: stepThresholdMs(firstThresholdMs, sent) } satisfies IdleAlertNext;
}

export interface IdleAlertChain {
	sent: number;
	// WARNING: pinned when the chain's first alert goes out; the follow-ups it announced scale from it.
	firstThresholdMs?: number;
}

export interface IdleAlertStep {
	silenceMs: number;
	thresholdMs: number;
	next: IdleAlertNext;
	alert: number;
}

// WARNING: the one step, budget and record rule of every idle alert: a silent call's, a parked child's and the session's own jobs'; change it here, never per kind.
export function takeIdleAlertStep(chain: IdleAlertChain, silenceMs: number, limitMs: number) {
	const thresholdMs = chain.firstThresholdMs ?? limitMs;
	const remaining = remainingIdleAlerts();

	if (remaining === 0 || !idleFollowUpAllowed(chain.sent, remaining)) return undefined;
	const step = dueIdleAlertStep(silenceMs, thresholdMs, chain.sent);

	if (step === undefined) return undefined;
	const alert = chargeIdleAlert();
	chain.sent = step + 1;
	chain.firstThresholdMs = thresholdMs;

	return {
		silenceMs,
		thresholdMs,
		next: nextIdleAlert(thresholdMs, chain.sent, remainingIdleAlerts()),
		alert,
	} satisfies IdleAlertStep;
}

export interface IdleAlertCount {
	silenceMs: number;
	thresholdMs: number;
	nextThresholdMs?: number;
	alert: number;
	alertsPerTask: number;
}

export function idleAlertCount(step: IdleAlertStep) {
	const count: IdleAlertCount = {
		silenceMs: step.silenceMs,
		thresholdMs: step.thresholdMs,
		alert: step.alert,
		alertsPerTask: IDLE_ALERTS_PER_TASK,
	};

	if (step.next.kind === "after") count.nextThresholdMs = step.next.thresholdMs;

	return count;
}

export function idleAlertCountLine(step: IdleAlertStep) {
	return `Idle alert ${step.alert} of at most ${IDLE_ALERTS_PER_TASK} in this task.`;
}

export type NextAlertWording = Record<Exclude<IdleAlertNext["kind"], "after">, string> & {
	after(limit: string): string;
};

export function nextAlertLine({ next }: IdleAlertStep, wording: NextAlertWording) {
	return next.kind === "after" ? wording.after(formatLimit(next.thresholdMs)) : wording[next.kind];
}

export function formatLimit(ms: number) {
	const seconds = Math.round(ms / 1000);

	if (seconds % 3600 === 0) return `${seconds / 3600}h`;

	return formatElapsed(seconds);
}

// WARNING: polls land a little late, so the count passes a step by a second or two: show whole minutes, never below the latest step reached, which is the step alerted.
export function formatAlertSilence(silenceMs: number, firstThresholdMs: number) {
	const crossedMs = stepThresholdMs(firstThresholdMs, dueIdleAlertStep(silenceMs, firstThresholdMs, 0) ?? 0);
	const wholeMinutesMs = Math.floor(silenceMs / 60_000) * 60_000;

	return formatElapsed(Math.max(crossedMs, wholeMinutesMs) / 1000);
}
