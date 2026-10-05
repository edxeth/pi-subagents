import type { ExtensionContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { ExtensionRecorder } from "./extension-recorder.ts";

/**
 * The `ExtensionRecorder` variant for driving `subagentsExtension` directly.
 * Registering the real factory leases process-wide state (the cache-runtime
 * bridge among it), so a test that never runs a real session lifecycle must
 * close the host through `shutdownSession` or the lease leaks into later
 * suites that assert on a clean prototype.
 */
export class SubagentsExtensionHost extends ExtensionRecorder {
	/**
	 * Run the real `session_shutdown` handler chain, releasing every lease the
	 * factory installed. Call it once a test is done driving the host.
	 */
	async shutdownSession(ctx: ExtensionContext, reason: SessionShutdownEvent["reason"] = "quit"): Promise<void> {
		await this.emitAndCollect({ type: "session_shutdown", reason }, ctx);
	}
}
