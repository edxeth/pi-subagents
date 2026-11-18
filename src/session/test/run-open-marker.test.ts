import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasRunOpenMarker, installRunOpenMarker, writeRunOpenMarker } from "../run-open-marker.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { waitFor } from "../../../test/support/message-receiver-harness.ts";
import { type ReceiverSdkSession, receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

/**
 * The run-open marker (issue 17): a watched child marks its run open from `agent_start` until `agent_settled`, so
 * its caller's watcher does not take the child's last text for a finished answer while the run goes on
 * (`src/session/run-open-marker.ts`). A real Pi `AgentSession` in print mode, the mode a background child runs in,
 * with the marker installed as the child extension installs it.
 */

interface MarkedSession {
	h: ReceiverSdkSession;
	/** The marker extension's API: a steer sent through it is a custom message, as a child's report is. */
	pi: ExtensionAPI;
}

/** A print-mode child session whose file is `PI_SUBAGENT_SESSION` for the marker; `before` runs before it starts. */
async function markedSession(t: TestContext, before?: (sessionFile: string) => void): Promise<MarkedSession> {
	const dir = await mkdtemp(join(tmpdir(), "pi-run-open-marker-"));
	const sessionFile = join(dir, "child.jsonl");
	before?.(sessionFile);
	let api: ExtensionAPI | undefined;

	const h = await receiverSdkSession(t, {
		mode: "print",
		persisted: true,
		dir,
		after: [
			(pi) => {
				api = pi;
				installRunOpenMarker(pi, { PI_SUBAGENT_SESSION: sessionFile });
			},
		],
	});

	// Registered after the session's own shutdown hook, so the folder goes once the session has shut down.
	t.after(() => rm(dir, { recursive: true, force: true }));
	assert.ok(api, "the marker extension loaded");

	return { h, pi: api };
}

void describe("run-open marker of a watched child (issue 17)", () => {
	void it("marks the run open from its start until it settles, also while Pi continues it with a report queued during a turn", async (t) => {
		const { h, pi } = await markedSession(t);
		assert.equal(hasRunOpenMarker(h.sessionFile), false, "no run yet");

		h.holdReplies();
		const prompt = h.session.prompt("Map the import tables.");
		await waitFor(() => h.replies === 1, "the first model request");
		assert.equal(hasRunOpenMarker(h.sessionFile), true, "the run is marked open while its model works");

		// A child's report comes in while the turn streams: Pi queues it and takes it in when the turn ends.
		pi.sendMessage(
			{ customType: "subagent_result", content: "Scout mapped the import tables.", display: true },
			{ triggerTurn: true, deliverAs: "steer" },
		);
		h.releaseReplies();
		h.holdReplies();
		await waitFor(() => h.replies === 2, "the request with the report");
		assert.equal(h.runs, 1, "Pi went on with the report inside the same run");
		assert.equal(hasRunOpenMarker(h.sessionFile), true, "the run that answers the report stays marked open");

		h.releaseReplies();
		await prompt;
		assert.equal(hasRunOpenMarker(h.sessionFile), false, "a settled run is no longer marked");
	});

	void it("removes a mark that an earlier process of the session left behind, when the session starts", async (t) => {
		// A child killed during its run leaves its mark; a resume starts a new process on the same session file.
		const { h } = await markedSession(t, (sessionFile) => writeRunOpenMarker(sessionFile));

		assert.equal(hasRunOpenMarker(h.sessionFile), false, "the new session removed the stale mark");
	});
});
