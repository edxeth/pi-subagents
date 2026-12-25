import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const EXIT_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

export function onExitSignal(mode: ExtensionContext["mode"], onExit: () => void) {
	if (mode === "tui") return () => {};

	// WARNING: prepend, ahead of Pi's own listener, which aborts the run at once: a wait must end as a parent exit, not as an interrupted call.
	for (const signal of EXIT_SIGNALS) process.prependListener(signal, onExit);

	return () => {
		for (const signal of EXIT_SIGNALS) process.off(signal, onExit);
	};
}
