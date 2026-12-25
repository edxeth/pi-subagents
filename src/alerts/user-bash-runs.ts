import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

interface UserBashRun {
	command: string;
	afterEntry: number;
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

export function trackUserBash(pi: Pick<ExtensionAPI, "on">, onActivity: () => void) {
	let ctx: ExtensionContext | undefined;
	let runs: UserBashRun[] = [];
	const ended = new Set<string>();

	const forget = () => {
		runs = [];
		ended.clear();
	};

	pi.on("user_bash", (event, bashCtx) => {
		onActivity();
		runs.push({ command: event.command, afterEntry: bashCtx.sessionManager.getEntries().length });
	});

	// WARNING: a `!` command whose shell fails to start, or that a handler takes over without recording it, writes no end entry: the operator's next prompt ends the wait for it.
	pi.on("input", forget);

	return {
		start(startCtx: ExtensionContext) {
			ctx = startCtx;
			forget();
		},
		stop() {
			ctx = undefined;
		},
		// WARNING: Pi emits no event when a user `!` command ends, and ctx.isIdle() ignores it: the bashExecution entry Pi appends at its end is the end, so asking is what finds it and reports it as activity.
		running() {
			if (ctx === undefined || runs.length === 0) return false;
			const entries = ctx.sessionManager.getEntries();

			runs = runs.filter((run) => {
				const id = endEntry(entries, run, ended);

				if (id === undefined) return true;
				ended.add(id);
				onActivity();

				return false;
			});

			if (runs.length === 0) ended.clear();

			return runs.length > 0;
		},
	};
}
