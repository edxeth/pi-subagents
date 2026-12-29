import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onRosterChange } from "../agents/roster-change.ts";
import { continueHeldRun, durableTurnHolding, onDurableHoldStart } from "../child-run/durable-turn.ts";
import { trackUnsettledRun, type UnsettledRunSlot } from "../session/unsettled-run.ts";
import { subscribeJobs } from "../jobs/background-jobs.ts";
import { isSubagentChildEnvironment } from "../launch-contract/child-launch-env.ts";
import { parentMessageSink } from "../messaging/parent-delivery.ts";
import { settledByInterrupt } from "../messaging/run-interrupt.ts";
import type { ProcessProbe } from "../observe/child-state-health.ts";
import { isPidAlive } from "../process/pid-liveness.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import { alertEntryDraft, type AlertMessage, ATTENTION_ALERT_MESSAGE_TYPE, recordedAlertIds } from "./alert-message.ts";
import {
	type ChildAlertDetails,
	childSilenceCounts,
	signsOfLifeWatched,
	takeDueAttentionAlerts,
	tickIdleClocks,
	watchChildStates,
} from "./child-alerts.ts";
import {
	type IdleAlertSetting,
	parseIdleAlertSetting,
	PI_SUBAGENT_IDLE_ALERT,
	sessionIdleLimitMs,
} from "./idle-alerts.ts";
import {
	noteOwnActivityNow,
	type OwnJobsAlertDetails,
	ownJobsClockRunning,
	startOwnJobsChain,
	takeOwnJobsAlert,
	tickOwnJobsClock,
	trackOwnActivity,
	watchOwnJobs,
} from "./own-job-alerts.ts";
import { trackUserBash } from "./user-bash-runs.ts";

const ATTENTION_POLL_MS = 2000;

const CHANGE_SETTLE_MS = 100;

type AttentionAlertMessage = AlertMessage<ChildAlertDetails | OwnJobsAlertDetails>;

interface AttentionAlertSlot extends UnsettledRunSlot {
	stoppedByEscape: boolean;
}

declare global {
	var piSubagentsAttentionAlertsV7: AttentionAlertSlot | undefined;
}

const slot: AttentionAlertSlot = (globalThis.piSubagentsAttentionAlertsV7 ??= { stoppedByEscape: false });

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

export function installAttentionAlerts(pi: ExtensionAPI, pollMs = ATTENTION_POLL_MS, clock = SYSTEM_PASS_CLOCK) {
	const run = trackUnsettledRun(pi, slot, (event) => {
		slot.stoppedByEscape = event.aborted && !settledByInterrupt(event);
	});

	const sink = parentMessageSink(pi);
	trackOwnActivity(pi);
	const userBash = trackUserBash(pi, noteOwnActivityNow);
	let cancelChange: (() => void) | undefined;
	let cancelTick: (() => void) | undefined;
	let childStates: ReturnType<typeof watchChildStates> | undefined;
	let stopWatches: Array<() => void> = [];
	let ctx: ExtensionContext | undefined;
	const injected: AttentionAlertMessage[] = [];
	let stopped = false;

	const notice = (content: string) =>
		sink.sendMessage({ customType: ATTENTION_ALERT_MESSAGE_TYPE, content, display: true }, { triggerTurn: false });

	const cancelTimers = () => {
		cancelChange?.();
		cancelTick?.();
		cancelChange = undefined;
		cancelTick = undefined;
	};

	const stop = () => {
		cancelTimers();
		childStates?.close();
		childStates = undefined;

		for (const stopWatch of stopWatches.splice(0)) stopWatch();
	};

	// WARNING: a pass runs in a timer, where a throw would end the Pi process: the first failure stops the alerts and says so.
	const guarded = <T>(step: () => T) => {
		if (stopped) return undefined;

		try {
			return step();
		} catch (error) {
			stopped = true;
			stop();
			notice(
				`Needs-attention alerts stopped for this session: ${error instanceof Error ? error.message : String(error)}`,
			);

			return undefined;
		}
	};

	let setting: IdleAlertSetting = { kind: "off" };

	// WARNING: a subagent never alerts itself about its own jobs: its parent is alerted instead (parked-child-alerts.ts).
	const ownJobsWatched = !isSubagentChildEnvironment();

	const ownParked = () =>
		ownJobsWatched &&
		ctx !== undefined &&
		!userBash.running() &&
		(durableTurnHolding() || (!run.unsettled() && ctx.isIdle()));

	const take = (most = Number.POSITIVE_INFINITY) => {
		const now = Date.now();
		const canMessage = pi.getActiveTools().includes(SUBAGENT_MESSAGE_TOOL_NAME);
		const alerts: AttentionAlertMessage[] = takeDueAttentionAlerts(PROBE, { setting, canMessage, now }, most);

		if (alerts.length >= most) return alerts;
		const own = takeOwnJobsAlert(ownParked(), sessionIdleLimitMs(setting), durableTurnHolding(), Date.now());

		if (own) alerts.push(own);

		return alerts;
	};

	const record = () => {
		for (const alert of take()) sink.sendMessage(alert, { triggerTurn: false });
	};

	// WARNING: a run that started before a /reload settles without this instance's agent_settled; only its own wakes it.
	let runStartSeen = false;

	const deliverDue = () => {
		if (!ctx) return "wait-for-change";
		const holding = durableTurnHolding();

		if (!holding && run.unsettled()) return runStartSeen ? "wait-for-change" : "poll-again";

		if (!holding && (!ctx.isIdle() || userBash.running())) return "poll-again";

		if (slot.stoppedByEscape) {
			record();
		} else if (holding) {
			const alerts = take();

			if (alerts.length > 0) {
				injected.push(...alerts);
				continueHeldRun(alerts.map(alertEntryDraft));
			}
		} else {
			while (ctx.isIdle()) {
				const [alert] = take(1);

				if (!alert) break;
				sink.sendMessage(alert, { triggerTurn: true });
			}
		}

		return "wait-for-change";
	};

	const silenceCounts = () =>
		signsOfLifeWatched() ||
		childSilenceCounts(setting) ||
		(ownJobsClockRunning() && sessionIdleLimitMs(setting) !== undefined);

	const passSoon = () => {
		if (stopped || !ctx || cancelChange) return;
		cancelChange = clock.arm(pass, Math.min(pollMs, CHANGE_SETTLE_MS));
	};

	function pass() {
		cancelTimers();

		const next = guarded(() => {
			// WARNING: watch before reading, so a state write after this pass's read always starts another pass.
			const watched = childStates?.sync() ?? false;
			tickIdleClocks(PROBE, Date.now());
			tickOwnJobsClock(ownParked(), Date.now());
			const delivered = deliverDue();

			return !watched || silenceCounts() ? "poll-again" : delivered;
		});

		if (next !== "poll-again" || stopped || !ctx) return;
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
			notice(
				`Idle alerts are off for children without their own idle-alert field${ownJobsWatched ? " and for this session's own jobs" : ""}: ${PI_SUBAGENT_IDLE_ALERT} must be ` +
					`whole seconds, 0 or off, not ${JSON.stringify(setting.raw)}.`,
			);
		}

		userBash.start(startCtx);
		childStates = watchChildStates(passSoon);
		stopWatches = [
			onRosterChange(passSoon),
			// WARNING: a pass during a run holds a due alert back for the settle; a parent that parks in the durable hold must get it then.
			onDurableHoldStart(passSoon),
			ownJobsWatched ? watchOwnJobs(startCtx, passSoon) : subscribeJobs(passSoon),
		];
		passSoon();
	});

	pi.on("session_shutdown", () => {
		stop();
		userBash.stop();
		ctx = undefined;
	});
	pi.on("agent_start", () => {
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
				entries: [...event.entries, ...alerts.map(alertEntryDraft)],
				continue: event.outcome === "completed" || event.continue,
			};
		}),
	);
	pi.on("agent_settled", (_event, settledCtx) => {
		runStartSeen = false;

		if (!run.current()) return;
		guarded(() => {
			const recorded = recordedAlertIds(settledCtx.sessionManager.getEntries());

			for (const alert of injected.splice(0)) {
				if (!recorded.has(alert.details.alertId)) sink.sendMessage(alert, { triggerTurn: false });
			}

			if (slot.stoppedByEscape) record();
		});
		passSoon();
	});
}
