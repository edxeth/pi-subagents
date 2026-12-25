import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { childParentSession } from "../launch-contract/child-launch-env.ts";

export function recordParentSession(sessionManager: Pick<ExtensionContext["sessionManager"], "getHeader">) {
	const parentSession = childParentSession();

	if (!parentSession) return;
	const header = sessionManager.getHeader();

	if (!header || header.parentSession) return;
	header.parentSession = parentSession;
}
