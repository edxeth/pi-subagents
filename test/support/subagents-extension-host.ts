import type { ExtensionContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { ExtensionRecorder } from "./extension-recorder.ts";

export class SubagentsExtensionHost extends ExtensionRecorder {
	async shutdownSession(ctx: ExtensionContext, reason: SessionShutdownEvent["reason"] = "quit") {
		await this.emitAndCollect({ type: "session_shutdown", reason }, ctx);
	}
}
