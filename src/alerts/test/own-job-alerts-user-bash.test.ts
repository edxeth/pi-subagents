import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { installAttentionAlerts, type PassClock } from "../attention-alerts.ts";
import { loadProcessTools } from "../../jobs/background-job-group.ts";
import { admitJob, stopAllJobs } from "../../jobs/background-jobs.ts";
import { startObservationTask } from "../../observe/observation-ledger.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";
import { createDeferred } from "../../../test/support/fixture-kit.ts";
import { receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

const LIMIT_MS = 1000;

const POLL_MS = 50;

function isOwnJobsAlert(entry: SessionEntry) {
	return (
		entry.type === "custom_message" &&
		entry.details instanceof Object &&
		"reason" in entry.details &&
		entry.details.reason === "own-jobs"
	);
}

void describe("own-job alerts in a real Pi session: the operator's own ! command", () => {
	afterEach(async () => {
		delete process.env.PI_SUBAGENT_IDLE_ALERT;
		await stopAllJobs();
	});

	void it("sends no alert while the command runs, and alerts one limit after the command ended", async (t) => {
		process.env.PI_SUBAGENT_IDLE_ALERT = String(LIMIT_MS / 1000);
		startObservationTask(undefined);
		let passes = 0;
		const passed = new Set<() => void>();

		const clock: PassClock = {
			arm(callback, ms) {
				const timer = setTimeout(() => {
					passes += 1;
					callback();

					for (const wake of passed) wake();
				}, ms);

				timer.unref();

				return () => clearTimeout(timer);
			},
		};

		const passesUntil = (done: () => boolean) =>
			new Promise<void>((resolve) => {
				const check = () => {
					if (!done()) return;
					passed.delete(check);
					resolve();
				};

				passed.add(check);
				check();
			});

		admitJob({
			job: {
				id: "j-user-bash",
				command: "sleep 3600",
				cwd: "/",
				logPath: "/nonexistent/j-user-bash.log",
				startedAt: Date.now(),
				state: "running",
				logCuts: 0,
			},
			stop: () => {},
			ended: new Promise(() => {}),
			shellExited: false,
			stopAfterScan: false,
			stopWatch: () => {},
			processTools: loadProcessTools,
			forgetRecord: () => {},
		});

		const harness = await receiverSdkSession(t, {
			mode: "tui",
			before: [(pi) => installAttentionAlerts(pi, POLL_MS, clock)],
		});

		const { session } = harness;
		const alerts = () => session.sessionManager.getEntries().filter(isOwnJobsAlert);

		const event = {
			type: "user_bash" as const,
			command: "long local command",
			excludeFromContext: false,
			cwd: harness.dir,
		};

		assert.equal(await session.extensionRunner.emitUserBash(event), undefined);
		const release = createDeferred<void>();

		const command = session.executeBash(event.command, undefined, {
			operations: {
				exec: async () => {
					await release.promise;

					return { exitCode: 0 };
				},
			},
		});

		const startedAt = Date.now();
		await passesUntil(() => Date.now() - startedAt > 2 * LIMIT_MS);
		assert.deepEqual([session.isBashRunning, session.isIdle, alerts().length], [true, true, 0]);

		release.resolve();
		await command;
		const endedAt = Date.now();
		await passesUntil(() => alerts().length > 0 || Date.now() - endedAt > 5 * LIMIT_MS);

		const [alert] = alerts();
		assert.ok(alert, `an alert after the command ended (${passes} passes)`);
		assert.ok(Date.parse(alert.timestamp) - endedAt >= LIMIT_MS, "the count restarted when the command ended");
	});
});
