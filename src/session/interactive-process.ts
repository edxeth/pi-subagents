export function getInteractiveProcessFile(doneSentinelFile: string) {
	return `${doneSentinelFile}.pid`;
}

export function getSpawnedMarkerFile(doneSentinelFile: string) {
	return `${doneSentinelFile}.spawned`;
}

export function getSpawnFailedMarkerFile(doneSentinelFile: string) {
	return `${doneSentinelFile}.spawn-failed`;
}
