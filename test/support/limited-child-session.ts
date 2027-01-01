import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { installChildJobLifecycle } from "../../src/child/child-job-lifecycle.ts";
import { onDurableHoldStart } from "../../src/child-run/durable-turn.ts";
import type { LimitClock } from "../../src/child/limits/limit-clock.ts";
import { LIMIT_MESSAGE_TYPE } from "../../src/child/limits/limit-message.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import { installSubagentDone } from "../../src/child/subagent-done.ts";
import installChildExecCommand from "../../src/jobs/command/child-exec-command.ts";
import { reopenJobAdmission } from "../../src/jobs/background-jobs.ts";
import { consumeSubagentExitSignal } from "../../src/session/exit-sidecar.ts";
import { readSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { getVerifierAttemptSidecarPath } from "../../src/session/verifier-attempt-marker.ts";
import { createTestDir } from "./fixture-kit.ts";
import { type ModelScript, type MovableBashOptions, movableBashSession } from "./movable-bash-session.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";

export const IDLE_SECONDS = 600;

export const TIMEOUT_SECONDS = 3600;

const MS_PER_SECOND = 1000;

// WARNING: real time plus what a test skipped: the commands and the session run in real time, only the limits see the jump.
class SkippingClock implements LimitClock {
	private skippedMs = 0;
	private readonly timers = new Set<{ at: number; callback: () => void }>();

	now = () => Date.now() + this.skippedMs;

	arm = (callback: () => void, ms: number) => {
		const timer = { at: this.now() + ms, callback };

		this.timers.add(timer);

		return () => {
			this.timers.delete(timer);
		};
	};

	skipToNextTimer() {
		const nextAt = Math.min(...[...this.timers].map((timer) => timer.at));

		this.skip(Math.max(0, nextAt - this.now()) / MS_PER_SECOND);
	}

	// WARNING: a Node timer stands still while a Linux computer sleeps, and the time of day goes on.
	sleepComputer(seconds: number) {
		this.skippedMs += seconds * MS_PER_SECOND;

		for (const timer of this.timers) timer.at += seconds * MS_PER_SECOND;
	}

	skip(seconds: number) {
		this.skippedMs += seconds * MS_PER_SECOND;
		const due = [...this.timers].filter((timer) => timer.at <= this.now()).toSorted((a, b) => a.at - b.at);

		for (const timer of due) {
			if (this.timers.delete(timer)) timer.callback();
		}
	}
}

export interface LimitedChildOptions {
	idleSeconds?: number;
	timeoutSeconds?: number;
	warnThreshold?: string;
	blocksResume?: boolean;
	noSession?: boolean;
	verifierAttempt?: boolean;
	pane?: { autoExit: boolean };
	execCommand?: boolean;
	extra?: ExtensionFactory[];
	recovery?: MovableBashOptions["recovery"];
}

function childEnvironment(sessionFile: string, options: LimitedChildOptions, startedAt: number) {
	return {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_NAME: "scout",
		PI_SUBAGENT_AGENT: "scout",
		PI_SUBAGENT_AUTO_EXIT: options.pane?.autoExit === false ? "" : "1",
		PI_SUBAGENT_IDLE_TIMEOUT: String(options.idleSeconds ?? ""),
		PI_SUBAGENT_TIMEOUT: String(options.timeoutSeconds ?? ""),
		PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD: options.warnThreshold ?? "",
		PI_SUBAGENT_TIMEOUT_BLOCKS_RESUME: options.blocksResume ? "1" : "",
		PI_SUBAGENT_NO_SESSION: options.noSession ? "1" : "",
		PI_SUBAGENT_TIMEOUT_STARTED_AT: String(startedAt),
		// WARNING: the limits must not depend on the inbox or the state file, so every session here runs without both.
		PI_SUBAGENT_DISABLE_MESSAGING: "1",
		PI_SUBAGENT_DISABLE_OBSERVATION: "1",
		PI_SUBAGENT_SURFACE: options.pane ? "pane-1" : "",
	};
}

export async function limitedChildSession(t: TestContext, script: ModelScript, options: LimitedChildOptions = {}) {
	resetRuntimeSlots("childLimits", "runInterrupt", "openQuestion");
	const sessionFile = join(createTestDir(), "child.jsonl");
	const clock = new SkippingClock();
	const env = childEnvironment(sessionFile, options, clock.now());
	let shutdowns = 0;

	if (options.verifierAttempt) writeFileSync(getVerifierAttemptSidecarPath(sessionFile), "{}");

	Object.assign(process.env, env);

	const h = await movableBashSession(t, script, {
		mode: options.pane ? "tui" : "print",
		lifecycle: (pi) => {
			installSubagentDone(pi, { limitClock: clock });
			const sessionBash = installChildJobLifecycle(pi);

			if (options.execCommand) installChildExecCommand(pi, sessionBash);
		},
		extra: options.extra,
		recovery: options.recovery,
		onShutdown: () => {
			shutdowns += 1;
		},
	});

	let holds = 0;

	const stopHoldWatch = onDurableHoldStart(() => {
		holds += 1;
		h.changed();
	});

	t.after(async () => {
		stopHoldWatch();
		await h.stop();

		for (const name of Object.keys(env)) delete process.env[name];
		reopenJobAdmission();
		resetRuntimeSlots("childLimits", "runInterrupt", "openQuestion");
	});

	return {
		...h,
		clock,
		sessionFile,
		stamp: () => readSubagentProgressSidecar(sessionFile),
		exitRecord: () => (existsSync(`${sessionFile}.exit`) ? consumeSubagentExitSignal(sessionFile) : undefined),
		verdict: () => readSubagentTimeoutSidecar(sessionFile),
		shutdowns: () => shutdowns,
		held: (count: number) => h.until(() => holds >= count),
		limitMessages: () => h.customMessages(LIMIT_MESSAGE_TYPE),
		aborts: () =>
			h.session.messages.filter((message) => message.role === "assistant" && message.stopReason === "aborted").length,
	};
}
