import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Where the signal listeners go: the process, or a stand-in emitter in tests. */
interface SignalSource {
	prependListener(signal: NodeJS.Signals, listener: () => void): void;
	off(signal: NodeJS.Signals, listener: () => void): void;
}

/** The signals Pi's print, JSON and RPC modes end the process on. */
const EXIT_SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];

/**
 * Run `onExit` when a SIGTERM or SIGHUP ends a print, JSON or RPC session, before Pi's own disposal.
 *
 * Since Pi 1.5.0 that disposal aborts the run and waits until it is idle before it emits `session_shutdown`
 * (`AgentSessionRuntime.dispose`). A run that waits for children, such as the durable turn's hold or a synchronous
 * launch, ends only through this extension's `session_shutdown` work, so without this hook the process would wait
 * for its children instead of exiting. Interactive mode is left alone: Pi emits `session_shutdown` there first, and its
 * `signal-exit` handling counts the signal listeners. Returns the function that removes the listeners.
 */
export function onExitSignal(
	mode: ExtensionContext["mode"],
	onExit: () => void,
	source: SignalSource = process,
): () => void {
	if (mode === "tui") return () => {};

	// Ahead of Pi's own listener, which aborts the run at once: the exit work must start first, so a wait ends as a
	// parent exit (the close policy decides) and not as an interrupted call (which stops the child).
	for (const signal of EXIT_SIGNALS) source.prependListener(signal, onExit);

	return () => {
		for (const signal of EXIT_SIGNALS) source.off(signal, onExit);
	};
}
