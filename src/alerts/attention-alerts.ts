import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type {
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	type ChildRunningTool,
	type ChildStateSnapshot,
	getChildStateSidecarPath,
	readChildStateSidecar,
} from "../child-state/child-state-sidecar.ts";
import type { RunningSubagent } from "../types.ts";
import { isPidAlive } from "../process/pid-liveness.ts";
import { attentionStreak } from "./child-attention.ts";
import { continueHeldRun, durableTurnHolding, onDurableHoldStart } from "../child-run/durable-turn.ts";
import { currentChildState, type ProcessProbe } from "../observe/child-state-health.ts";
import { type FolderWatch, watchFolders } from "../session/folder-watch.ts";
import {
	advanceSilence,
	dueIdleCalls,
	idleAlertLimitMs,
	type IdleAlertSetting,
	idleAlertStepToSend,
	idleAlertText,
	nextIdleAlert,
	parseIdleAlertSetting,
	PI_SUBAGENT_IDLE_ALERT,
	progressMark,
	type SilenceClock,
} from "./idle-alerts.ts";
import {
	ATTENTION_ALERTS_PER_TASK,
	chargeAttentionAlert,
	chargeIdleAlert,
	IDLE_ALERTS_PER_TASK,
	remainingAttentionAlerts,
	remainingIdleAlerts,
} from "../observe/observation-ledger.ts";
import { directChildren } from "../child-run/observable-children.ts";
import { type ParkedAlertDetails, parkedAlertParts, parkedMark } from "./parked-child-alerts.ts";
import { onRosterChange } from "../agents/roster-change.ts";
import { type ParentMessageSink, parentMessageSink } from "../messaging/parent-delivery.ts";
import { settledByInterrupt } from "../messaging/run-interrupt.ts";
import { type StreakAlertDetails, streakAlertText } from "./repeated-call-alert-text.ts";
import { isSubagentChildEnvironment } from "../launch/child-environment.ts";
import {
	noteOwnActivity,
	ownJobsClockRunning,
	type OwnJobsAlertDetails,
	resetOwnJobsChain,
	startOwnJobsChain,
	takeOwnJobsAlert,
	tickOwnJobsClock,
	watchJobBatches,
} from "./own-job-alerts.ts";
import { trackOperatorActivity } from "./operator-activity.ts";
import { trackUnsettledRun, type UnsettledRunSlot } from "../child-run/unsettled-run.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";

export const ATTENTION_ALERT_MESSAGE_TYPE = "subagent_attention";

const ATTENTION_POLL_MS = 2000;

const CHANGE_SETTLE_MS = 100;

interface IdleAlertDetails extends Omit<StreakAlertDetails, "reason" | "count"> {
	reason: "idle";
	silenceMs: number;
	thresholdMs: number;
	nextThresholdMs?: number;
	declaredLimitMs?: number;
}

export type ChildAlertDetails = StreakAlertDetails | IdleAlertDetails | ParkedAlertDetails;

type AttentionAlertDetails = ChildAlertDetails | OwnJobsAlertDetails;

type AttentionAlertMessage = Parameters<ParentMessageSink["sendMessage"]>[0] & { details: AttentionAlertDetails };

type ChildAlertMessage = AttentionAlertMessage & { details: ChildAlertDetails };

interface AttentionAlertSlot extends UnsettledRunSlot {
	alerted: Set<string>;
	idleAlertsSent: Map<string, number>;
	// WARNING: a parked chain's first threshold, pinned when its first alert goes out; the follow-ups it announced scale from it.
	parkedFirstThresholds: Map<string, number>;
	stoppedByEscape: boolean;
	silence: Map<string, SilenceClock>;
}

declare global {
	var piSubagentsAttentionAlertsV6: AttentionAlertSlot | undefined;
}

const slot: AttentionAlertSlot = (globalThis.piSubagentsAttentionAlertsV6 ??= {
	alerted: new Set(),
	idleAlertsSent: new Map(),
	parkedFirstThresholds: new Map(),
	stoppedByEscape: false,
	silence: new Map(),
});

export interface IdleAlertOptions {
	setting: IdleAlertSetting;
	canMessage: boolean;
	now: number;
}

function defaultIdleAlertOptions() {
	return {
		setting: parseIdleAlertSetting(process.env[PI_SUBAGENT_IDLE_ALERT]),
		canMessage: true,
		now: Date.now(),
	} satisfies IdleAlertOptions;
}

export function tickIdleClocks(probe: ProcessProbe, now: number) {
	const seen = new Set<string>();

	for (const child of directChildren()) {
		const state = currentChildState(child, readChildStateSidecar(child.sessionFile), probe);
		const progress = state && (progressMark(state) ?? parkedMark(child, state));
		const clock = advanceSilence(slot.silence.get(child.sessionFile), progress, now);
		seen.add(child.sessionFile);

		if (clock) slot.silence.set(child.sessionFile, clock);
		else slot.silence.delete(child.sessionFile);
	}

	for (const sessionFile of slot.silence.keys()) if (!seen.has(sessionFile)) slot.silence.delete(sessionFile);
}

function idleAlert(child: RunningSubagent, state: ChildStateSnapshot, options: IdleAlertOptions) {
	const limitMs = idleAlertLimitMs(child, options.setting);
	const clock = slot.silence.get(child.sessionFile);

	const keyOf = (call: ChildRunningTool) =>
		[child.sessionFile, state.generation, "idle", call.name, call.argsHash ?? call.args].join("\n");

	if (limitMs === undefined || !clock || remainingIdleAlerts() === 0) return undefined;

	const due = dueIdleCalls(state, clock, limitMs)
		.map(({ call, thresholdMs }) => {
			const sent = slot.idleAlertsSent.get(keyOf(call)) ?? 0;

			return {
				call,
				thresholdMs,
				step: idleAlertStepToSend(clock.silenceMs, thresholdMs, sent, remainingIdleAlerts()),
			};
		})
		.find((each) => each.step !== undefined);

	if (due?.step === undefined) return undefined;
	const { call, thresholdMs, step } = due;
	const used = chargeIdleAlert();
	const next = nextIdleAlert(thresholdMs, step, remainingIdleAlerts());
	slot.idleAlertsSent.set(keyOf(call), step + 1);

	const details: IdleAlertDetails = {
		alertId: randomUUID(),
		id: child.id,
		name: child.name,
		sessionFile: child.sessionFile,
		generation: state.generation,
		reason: "idle",
		tool: call.name,
		args: call.args,
		silenceMs: clock.silenceMs,
		thresholdMs,
		alert: used,
		alertsPerTask: IDLE_ALERTS_PER_TASK,
	};

	if (child.agent) details.agent = child.agent;

	if (next.kind === "after") details.nextThresholdMs = next.thresholdMs;

	if (call.declaredLimitMs !== undefined) details.declaredLimitMs = call.declaredLimitMs;

	const content = idleAlertText({
		child,
		state,
		call,
		silenceMs: clock.silenceMs,
		thresholdMs,
		next,
		alert: used,
		alertsPerTask: IDLE_ALERTS_PER_TASK,
		canMessage: options.canMessage,
		now: options.now,
	});

	return { customType: ATTENTION_ALERT_MESSAGE_TYPE, content, display: true, details } satisfies AttentionAlertMessage;
}

// WARNING: one chain per child and generation, so a job stopped and started again does not restart the steps.
function parkedAlert(child: RunningSubagent, state: ChildStateSnapshot, options: IdleAlertOptions) {
	const limitMs = idleAlertLimitMs(child, options.setting);
	const clock = slot.silence.get(child.sessionFile);
	const mark = parkedMark(child, state);

	if (limitMs === undefined || !clock || mark === undefined || clock.progress !== mark) return undefined;
	const key = [child.sessionFile, state.generation, "parked"].join("\n");
	const thresholdMs = slot.parkedFirstThresholds.get(key) ?? limitMs;

	const step = idleAlertStepToSend(
		clock.silenceMs,
		thresholdMs,
		slot.idleAlertsSent.get(key) ?? 0,
		remainingIdleAlerts(),
	);

	if (step === undefined) return undefined;
	const used = chargeIdleAlert();
	const next = nextIdleAlert(thresholdMs, step, remainingIdleAlerts());
	slot.idleAlertsSent.set(key, step + 1);
	slot.parkedFirstThresholds.set(key, thresholdMs);

	const { content, details } = parkedAlertParts(randomUUID(), {
		child,
		state,
		silenceMs: clock.silenceMs,
		thresholdMs,
		next,
		alert: used,
		alertsPerTask: IDLE_ALERTS_PER_TASK,
		canMessage: options.canMessage,
		now: options.now,
	});

	return { customType: ATTENTION_ALERT_MESSAGE_TYPE, content, display: true, details } satisfies AttentionAlertMessage;
}

function streakAlert(child: RunningSubagent, state: ChildStateSnapshot) {
	const streak = attentionStreak(state);

	if (!streak) return undefined;
	const key = [child.sessionFile, state.generation, streak.kind].join("\n");

	if (slot.alerted.has(key) || remainingAttentionAlerts() === 0) return undefined;
	const used = chargeAttentionAlert();
	slot.alerted.add(key);

	const details: StreakAlertDetails = {
		alertId: randomUUID(),
		id: child.id,
		name: child.name,
		sessionFile: child.sessionFile,
		generation: state.generation,
		reason: streak.kind,
		tool: streak.name,
		args: streak.args,
		count: streak.count,
		alert: used,
		alertsPerTask: ATTENTION_ALERTS_PER_TASK,
	};

	if (child.agent) details.agent = child.agent;

	return {
		customType: ATTENTION_ALERT_MESSAGE_TYPE,
		content: streakAlertText(child, state, details),
		display: true,
		details,
	} satisfies AttentionAlertMessage;
}

export function takeDueAttentionAlerts(
	probe: ProcessProbe,
	most = Number.POSITIVE_INFINITY,
	options: IdleAlertOptions = defaultIdleAlertOptions(),
) {
	const taken: ChildAlertMessage[] = [];

	for (const child of directChildren()) {
		if (taken.length >= most) break;

		if (child.allowSteerDelivery === false) continue;
		const state = currentChildState(child, readChildStateSidecar(child.sessionFile), probe);

		if (!state) continue;
		const streak = streakAlert(child, state);

		if (streak) taken.push(streak);

		if (taken.length >= most) break;
		const idle = idleAlert(child, state, options) ?? parkedAlert(child, state, options);

		if (idle) taken.push(idle);
	}

	return taken;
}

function recordedAlertIds(entries: readonly SessionEntry[]) {
	const ids = new Set<unknown>();

	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== ATTENTION_ALERT_MESSAGE_TYPE) continue;
		const details = entry.details;

		if (details instanceof Object && "alertId" in details) ids.add(details.alertId);
	}

	return ids;
}

function asEntryDraft(alert: AttentionAlertMessage) {
	return {
		type: "custom_message",
		customType: alert.customType,
		content: alert.content,
		display: alert.display,
		details: alert.details,
	} satisfies CustomMessageEntryDraft;
}

const PROBE: ProcessProbe = { isProcessAlive: isPidAlive };

// WARNING: tests pass a fake PassClock; faking setTimeout globally freezes a real Pi session.
export interface PassClock {
	arm(callback: () => void, ms: number): () => void;
}

const SYSTEM_PASS_CLOCK: PassClock = {
	arm(callback, ms) {
		const timer = setTimeout(callback, ms);
		timer.unref();

		return () => clearTimeout(timer);
	},
};

function noteActivity() {
	noteOwnActivity(Date.now());
}

export function installAttentionAlerts(pi: ExtensionAPI, pollMs = ATTENTION_POLL_MS, clock = SYSTEM_PASS_CLOCK) {
	const run = trackUnsettledRun(pi, slot, (event) => {
		slot.stoppedByEscape = event.aborted && !settledByInterrupt(event);
	});

	const sink = parentMessageSink(pi);
	let cancelChange: (() => void) | undefined;
	let cancelTick: (() => void) | undefined;
	let folders: FolderWatch | undefined;
	let stateFiles = new Set<string>();
	let stopRosterWatch: (() => void) | undefined;
	let stopHoldWatch: (() => void) | undefined;
	let stopJobWatch: (() => void) | undefined;
	let ctx: ExtensionContext | undefined;
	const operator = trackOperatorActivity(pi, noteActivity);
	const injected: AttentionAlertMessage[] = [];
	let stopped = false;

	const cancelTimers = () => {
		cancelChange?.();
		cancelTick?.();
		cancelChange = undefined;
		cancelTick = undefined;
	};

	const stop = () => {
		cancelTimers();
		folders?.close();
		folders = undefined;
		stopRosterWatch?.();
		stopRosterWatch = undefined;
		stopHoldWatch?.();
		stopHoldWatch = undefined;
		stopJobWatch?.();
		stopJobWatch = undefined;
	};

	const guarded = <T>(step: () => T) => {
		if (stopped) return undefined;

		try {
			return step();
		} catch (error) {
			stopped = true;
			stop();
			sink.sendMessage(
				{
					customType: ATTENTION_ALERT_MESSAGE_TYPE,
					content: `Needs-attention alerts stopped for this session: ${error instanceof Error ? error.message : String(error)}`,
					display: true,
				},
				{ triggerTurn: false },
			);

			return undefined;
		}
	};

	let setting: IdleAlertSetting = { kind: "off" };

	const options = () =>
		({
			setting,
			canMessage: pi.getActiveTools().includes(SUBAGENT_MESSAGE_TOOL_NAME),
			now: Date.now(),
		}) satisfies IdleAlertOptions;

	// WARNING: a subagent never alerts itself about its own jobs: its parent is alerted instead (parked-child-alerts.ts).
	const ownJobsWatched = !isSubagentChildEnvironment();

	const ownParked = () =>
		ownJobsWatched &&
		ctx !== undefined &&
		!operator.busy() &&
		(durableTurnHolding() || (!run.unsettled() && ctx.isIdle()));

	const take = (most = Number.POSITIVE_INFINITY) => {
		const alerts: AttentionAlertMessage[] = takeDueAttentionAlerts(PROBE, most, options());

		if (alerts.length >= most) return alerts;
		const limitMs = idleAlertLimitMs({}, setting);
		const own = takeOwnJobsAlert(ownParked(), limitMs, durableTurnHolding(), randomUUID(), Date.now());

		if (own) alerts.push({ customType: ATTENTION_ALERT_MESSAGE_TYPE, display: true, ...own });

		return alerts;
	};

	const record = () => {
		for (const alert of take()) sink.sendMessage(alert, { triggerTurn: false });
	};

	// WARNING: a run that started before a /reload settles without this instance's agent_settled; only its own wakes it.
	let runStartSeen = false;

	const deliverOrWait = () => {
		const holding = durableTurnHolding();

		if (!ctx) return false;

		if (!holding && run.unsettled()) return !runStartSeen;

		if (!holding && (!ctx.isIdle() || operator.busy())) return true;

		if (slot.stoppedByEscape) {
			record();

			return false;
		}

		if (holding) {
			const alerts = take();

			if (alerts.length > 0) {
				injected.push(...alerts);
				continueHeldRun(alerts.map(asEntryDraft));
			}

			return false;
		}

		while (ctx.isIdle()) {
			const [alert] = take(1);

			if (!alert) return false;
			sink.sendMessage(alert, { triggerTurn: true });
		}

		return false;
	};

	const silenceCounts = () =>
		directChildren().some(
			(child) => slot.silence.has(child.sessionFile) && idleAlertLimitMs(child, setting) !== undefined,
		) ||
		(ownJobsClockRunning() && idleAlertLimitMs({}, setting) !== undefined);

	const passSoon = () => {
		if (stopped || !ctx || cancelChange) return;
		cancelChange = clock.arm(pass, Math.min(pollMs, CHANGE_SETTLE_MS));
	};

	// WARNING: watch before reading, so a state write after this pass's read always starts another pass.
	const watchChildren = () => {
		const files = directChildren()
			.filter((child) => child.sessionFile)
			.map((child) => getChildStateSidecarPath(child.sessionFile));

		stateFiles = new Set(files.map((file) => join(dirname(file), basename(file))));

		folders ??= watchFolders((folder, name) => {
			if (name === null || stateFiles.has(join(folder, name))) passSoon();
		});

		return folders.sync(files.map((file) => dirname(file)));
	};

	function pass() {
		cancelTimers();

		const again = guarded(() => {
			const watched = watchChildren();
			tickIdleClocks(PROBE, Date.now());
			tickOwnJobsClock(ownParked(), Date.now());
			const heldBack = deliverOrWait();

			return !watched || heldBack || silenceCounts();
		});

		if (!again || stopped || !ctx) return;
		cancelTick = clock.arm(pass, pollMs);
	}

	pi.on("session_start", (event, startCtx) => {
		stop();
		ctx = startCtx;
		injected.length = 0;
		stopped = false;

		if (event.reason !== "reload") slot.stoppedByEscape = false;
		setting = parseIdleAlertSetting(process.env[PI_SUBAGENT_IDLE_ALERT]);
		startOwnJobsChain(startCtx.sessionManager.getSessionId(), Date.now(), event.reason === "reload");

		if (setting.kind === "invalid" && event.reason !== "reload") {
			sink.sendMessage(
				{
					customType: ATTENTION_ALERT_MESSAGE_TYPE,
					content:
						`Idle alerts are off for children without their own idle-alert field${ownJobsWatched ? " and for this session's own jobs" : ""}: ${PI_SUBAGENT_IDLE_ALERT} must be ` +
						`whole seconds, 0 or off, not ${JSON.stringify(setting.raw)}.`,
					display: true,
				},
				{ triggerTurn: false },
			);
		}

		stopRosterWatch = onRosterChange(passSoon);
		// WARNING: a pass during a run holds a due alert back for the settle; a parent that parks in the durable hold must get it then.
		stopHoldWatch = onDurableHoldStart(passSoon);
		stopJobWatch = watchJobBatches(ownJobsWatched, passSoon);
		operator.start(startCtx, ownJobsWatched);
		passSoon();
	});

	pi.on("agent_end", noteActivity);
	pi.on("message_end", noteActivity);
	pi.on("input", (event) => {
		if (event.source === "extension") noteActivity();
		else resetOwnJobsChain(Date.now());
	});
	pi.on("session_shutdown", () => {
		stop();
		operator.stop();
		ctx = undefined;
	});
	pi.on("agent_start", () => {
		noteOwnActivity(Date.now());
		slot.stoppedByEscape = false;
		runStartSeen = true;
	});
	pi.on("agent_before_settle", (event) =>
		guarded(() => {
			if (!run.current()) return undefined;

			const alerts = take();

			if (alerts.length === 0) return undefined;
			injected.push(...alerts);

			return {
				entries: [...event.entries, ...alerts.map(asEntryDraft)],
				continue: event.outcome === "completed" || event.continue,
			};
		}),
	);
	pi.on("agent_settled", (event, settledCtx) => {
		noteOwnActivity(Date.now());
		runStartSeen = false;

		if (!run.current()) return;
		guarded(() => {
			const recorded = recordedAlertIds(settledCtx.sessionManager.getEntries());

			for (const alert of injected.splice(0)) {
				if (!recorded.has(alert.details.alertId)) sink.sendMessage(alert, { triggerTurn: false });
			}

			if (event.aborted && !settledByInterrupt(event)) record();
		});
		passSoon();
	});
}
