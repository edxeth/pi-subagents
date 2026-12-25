import type { BackgroundChildProcess } from "../types.ts";
import type { ProcessGroupInspector } from "./process-group-liveness.ts";

export const STOP_ESCALATION_MS = 5000;

export const STOP_CONFIRM_MS = 1000;

const GROUP_POLL_MS = 25;

type SendSignal = (signal: NodeJS.Signals) => void;

export function signalChildGroup(owner: { childProcess?: BackgroundChildProcess }, signal: NodeJS.Signals) {
	const child = owner.childProcess;

	if (!child?.pid) return;

	try {
		process.kill(-child.pid, signal);
	} catch {
		// WARNING: a platform without process groups refuses the negative pid; the child reports its own refusal as an "error" event.
		child.kill(signal);
	}
}

export function isRefusedSignalError(error: Error) {
	return "syscall" in error && error.syscall === "kill";
}

export function armGroupKill(
	pid: number,
	inspector: Pick<ProcessGroupInspector, "knownStopped">,
	send: SendSignal,
	escalationMs: number,
) {
	return setTimeout(() => {
		// WARNING: the kernel reuses the id of a group that ended.
		if (!inspector.knownStopped(pid)) send("SIGKILL");
	}, escalationMs);
}

interface GroupStopOptions {
	pid: number | undefined;
	inspector: ProcessGroupInspector;
	send: SendSignal;
	escalationMs: number;
	confirmMs?: number;
	onDeadline: () => void;
}

export function createGroupStop({
	pid,
	inspector,
	send,
	escalationMs,
	confirmMs = STOP_CONFIRM_MS,
	onDeadline,
}: GroupStopOptions) {
	let kill: ReturnType<typeof setTimeout> | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let started = false;
	let disposed = false;

	const armDeadline = () => {
		if (!pid || deadline) return;

		deadline = setTimeout(() => {
			deadline = undefined;
			onDeadline();
		}, escalationMs + confirmMs);
	};

	const arm = () => {
		started = true;

		if (pid) kill ??= armGroupKill(pid, inspector, send, escalationMs);
		armDeadline();
	};

	return {
		started: () => started,
		armDeadline,
		arm,
		terminate() {
			// WARNING: arm before signalling: the exit callback may run synchronously and dispose this stop.
			arm();
			send("SIGTERM");
		},
		async ended() {
			while (true) {
				if (!pid || disposed) return;

				// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each scan follows the previous delay.
				await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));

				// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each scan follows the previous delay.
				if (!(await inspector.mayHaveLiveMembers(pid))) return;
			}
		},
		dispose() {
			disposed = true;
			clearTimeout(kill);
			clearTimeout(deadline);
		},
	};
}

type ConfirmedStopOptions = Omit<GroupStopOptions, "onDeadline">;

type BeginStop = (stop: ReturnType<typeof createGroupStop>) => void;

// WARNING: false means only that the group was not seen stopped before the deadline.
function confirmGroupStop(options: ConfirmedStopOptions, begin: BeginStop, child?: BackgroundChildProcess) {
	return new Promise<boolean>((resolve, reject) => {
		const settle = (finish: () => void) => {
			stop.dispose();
			child?.removeListener("error", onError);
			finish();
		};

		const onError = (error: Error) => {
			if (!isRefusedSignalError(error)) settle(() => reject(error));
		};

		const stop = createGroupStop({ ...options, onDeadline: () => settle(() => resolve(false)) });

		child?.on("error", onError);
		begin(stop);
		void stop.ended().then(() => settle(() => resolve(true)));
	});
}

export function stopChildGroup(child: BackgroundChildProcess | undefined, options: Omit<ConfirmedStopOptions, "pid">) {
	return confirmGroupStop({ ...options, pid: child?.pid }, (stop) => stop.terminate(), child);
}

// WARNING: for a group the caller has just sent SIGTERM itself, so that a refused signal is the caller's to report.
export function confirmSignalledGroupStop(options: ConfirmedStopOptions) {
	return confirmGroupStop(options, (stop) => stop.arm());
}
