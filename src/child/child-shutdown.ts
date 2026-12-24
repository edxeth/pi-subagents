export function requestShutdown(ctx: { shutdown: () => void }) {
	setTimeout(() => {
		try {
			ctx.shutdown();
		} catch {}
	}, 0);
}
