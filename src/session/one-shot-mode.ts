// WARNING: "rpc" has no terminal either, but its session outlives a run.
export function isOneShotMode(mode: string) {
	return mode === "print" || mode === "json";
}
