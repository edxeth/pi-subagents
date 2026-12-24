import { childSessionFile } from "../launch/child-launch-env.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { settledByInterrupt } from "../messaging/run-interrupt.ts";
import { sessionSidecarPath } from "../session/session-sidecars.ts";

// WARNING: keep the `.durable-wait` name: a caller that loaded an earlier pi-subagents looks for it.
function runOpenMarkerPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "durable-wait");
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
	const sessionFile = childSessionFile(env);

	if (!sessionFile) return;

	pi.on("session_start", () => clearRunOpenMarker(sessionFile));
	pi.on("agent_start", () => writeRunOpenMarker(sessionFile));
	// WARNING: an interrupt's settle starts the next run; clearing the marker there lets the caller's watcher reap a live child.
	pi.on("agent_settled", (event) => {
		if (!settledByInterrupt(event)) clearRunOpenMarker(sessionFile);
	});
	pi.on("session_shutdown", () => clearRunOpenMarker(sessionFile));
}
