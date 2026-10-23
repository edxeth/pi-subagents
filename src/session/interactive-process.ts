export function getInteractiveProcessFile(doneSentinelFile: string): string {
	return `${doneSentinelFile}.pid`;
}

/** Written by the pane launcher (`run-child.mjs`) once the child process started; holds its pid. */
export function getSpawnedMarkerFile(doneSentinelFile: string): string {
	return `${doneSentinelFile}.spawned`;
}

/** Written by the pane launcher when the child process could not start; holds the error. */
export function getSpawnFailedMarkerFile(doneSentinelFile: string): string {
	return `${doneSentinelFile}.spawn-failed`;
}
