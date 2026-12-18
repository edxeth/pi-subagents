import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

interface UserBashRun {
	command: string;
	afterEntry: number;
}

interface OperatorActivity {
	userBash: UserBashRun[];
	ended: Set<string>;
}

function operatorActivity() {
	const activity: OperatorActivity = { userBash: [], ended: new Set() };

	return activity;
}

function noteUserBashStart(activity: OperatorActivity, command: string, entries: readonly SessionEntry[]) {
	activity.userBash.push({ command, afterEntry: entries.length });
}

function endEntry(entries: readonly SessionEntry[], run: UserBashRun, ended: ReadonlySet<string>) {
	for (let index = run.afterEntry; index < entries.length; index++) {
		const entry = entries[index];

		if (ended.has(entry.id) || entry.type !== "message") continue;
		const { message } = entry;

		if (message.role === "bashExecution" && message.command === run.command) return entry.id;
	}

	return undefined;
}

// WARNING: Pi emits no event when a user `!` command ends, and ctx.isIdle() ignores it: the bashExecution entry Pi appends at its end is the end. A command whose shell fails to spawn records none and counts as running until the operator's next prompt.
function userBashRunning(activity: OperatorActivity, readEntries: () => readonly SessionEntry[], onEnd: () => void) {
	if (activity.userBash.length === 0) return false;
	const entries = readEntries();

	activity.userBash = activity.userBash.filter((run) => {
		const id = endEntry(entries, run, activity.ended);

		if (id === undefined) return true;
		activity.ended.add(id);
		onEnd();

		return false;
	});

	if (activity.userBash.length === 0) activity.ended.clear();

	return activity.userBash.length > 0;
}

// WARNING: Pi's isIdle() is true while the operator's own `!` command runs, and its input event fires only when a prompt is sent: a key pressed in the editor is activity too.
export function trackOperatorActivity(pi: Pick<ExtensionAPI, "on">, onActivity: () => void) {
	let activity = operatorActivity();
	let ctx: ExtensionContext | undefined;
	let stopKeys: (() => void) | undefined;

	pi.on("user_bash", (event, bashCtx) => {
		onActivity();
		noteUserBashStart(activity, event.command, bashCtx.sessionManager.getEntries());
	});

	// WARNING: a `!` command whose shell fails to start, or that a handler takes over without recording it, writes no end entry: the operator's next prompt ends the wait for it.
	pi.on("input", () => {
		activity.userBash = [];
		activity.ended.clear();
	});

	return {
		start(startCtx: ExtensionContext, watchKeys: boolean) {
			stopKeys?.();
			ctx = startCtx;
			activity = operatorActivity();
			stopKeys = watchKeys
				? startCtx.ui.onTerminalInput(() => {
						onActivity();

						return undefined;
					})
				: undefined;
		},
		stop() {
			stopKeys?.();
			stopKeys = undefined;
			ctx = undefined;
		},
		busy() {
			return ctx !== undefined && userBashRunning(activity, () => ctx?.sessionManager.getEntries() ?? [], onActivity);
		},
	};
}
