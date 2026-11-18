import { existsSync, rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// WARNING: keep the `.durable-wait` name: a caller that loaded an earlier pi-subagents looks for it.
function runOpenMarkerPath(sessionFile: string) {
	return `${sessionFile}.durable-wait`;
}

export function hasRunOpenMarker(sessionFile: string) {
	return existsSync(runOpenMarkerPath(sessionFile));
}

export function writeRunOpenMarker(sessionFile: string) {
	writeFileSync(runOpenMarkerPath(sessionFile), String(process.pid));
}

export function clearRunOpenMarker(sessionFile: string) {
	rmSync(runOpenMarkerPath(sessionFile), { force: true });
}

export function installRunOpenMarker(pi: Pick<ExtensionAPI, "on">, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile) return;

	pi.on("session_start", () => clearRunOpenMarker(sessionFile));
	pi.on("agent_start", () => writeRunOpenMarker(sessionFile));
	pi.on("agent_settled", () => clearRunOpenMarker(sessionFile));
	pi.on("session_shutdown", () => clearRunOpenMarker(sessionFile));
}
