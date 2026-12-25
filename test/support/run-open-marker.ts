import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installRunOpenMarker } from "../../src/child-run/run-open-marker.ts";

export function installMarkerOf(pi: Pick<ExtensionAPI, "on">, sessionFile: string) {
	const inherited = process.env.PI_SUBAGENT_SESSION;
	process.env.PI_SUBAGENT_SESSION = sessionFile;

	try {
		installRunOpenMarker(pi);
	} finally {
		if (inherited === undefined) delete process.env.PI_SUBAGENT_SESSION;
		else process.env.PI_SUBAGENT_SESSION = inherited;
	}
}
