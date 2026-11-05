/** Request shutdown after the current handler returns, allowing Pi to finish dispatching it. */
export function requestShutdown(ctx: { shutdown: () => void }): void {
	setTimeout(() => {
		try {
			ctx.shutdown();
		} catch {
			// Context may already be stale after session shutdown/reload.
		}
	}, 0);
}
