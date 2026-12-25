import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildWorkSource, installChildStateRecorder } from "../../src/child-state/child-state-recorder.ts";
import { RECORDED_SESSION_WORK } from "../../src/jobs/recorded-session-work.ts";

export function recordChildState(pi: ExtensionAPI, sessionFile: string, work: Partial<ChildWorkSource> = {}) {
	const before = process.env.PI_SUBAGENT_SESSION;

	process.env.PI_SUBAGENT_SESSION = sessionFile;

	try {
		installChildStateRecorder(pi, { ...RECORDED_SESSION_WORK, ...work });
	} finally {
		if (before === undefined) delete process.env.PI_SUBAGENT_SESSION;
		else process.env.PI_SUBAGENT_SESSION = before;
	}
}
