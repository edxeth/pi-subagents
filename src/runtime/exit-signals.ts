import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

interface SignalSource {
	prependListener(signal: NodeJS.Signals, listener: () => void): void;
	off(signal: NodeJS.Signals, listener: () => void): void;
}

const EXIT_SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];

export function onExitSignal(mode: ExtensionContext["mode"], onExit: () => void, source: SignalSource = process) {
	if (mode === "tui") return () => {};

	// WARNING: prepend, ahead of Pi's own listener, which aborts the run at once: a wait must end as a parent exit, not as an interrupted call.
	for (const signal of EXIT_SIGNALS) source.prependListener(signal, onExit);

	return () => {
		for (const signal of EXIT_SIGNALS) source.off(signal, onExit);
	};
}
