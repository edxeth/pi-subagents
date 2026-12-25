import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasRunOpenMarker, writeRunOpenMarker } from "../run-open-marker.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { installMarkerOf } from "../../../test/support/run-open-marker.ts";
import { waitFor } from "../../../test/support/message-receiver-harness.ts";
import { type ReceiverSdkSession, receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

interface MarkedSession {
	h: ReceiverSdkSession;
	pi: ExtensionAPI;
}

async function markedSession(t: TestContext, before?: (sessionFile: string) => void) {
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
				installMarkerOf(pi, sessionFile);
			},
		],
	});

	t.after(() => rm(dir, { recursive: true, force: true }));
	assert.ok(api, "the marker extension loaded");

	return { h, pi: api } satisfies MarkedSession;
}

void describe("run-open marker of a watched child (issue 17)", () => {
	void it("marks the run open from its start until it settles, also while Pi continues it with a report queued during a turn", async (t) => {
		const { h, pi } = await markedSession(t);
		assert.equal(hasRunOpenMarker(h.sessionFile), false, "no run yet");

		h.holdReplies();
		const prompt = h.session.prompt("Map the import tables.");
		await waitFor(() => h.replies === 1, "the first model request");
		assert.equal(hasRunOpenMarker(h.sessionFile), true, "the run is marked open while its model works");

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
		const { h } = await markedSession(t, (sessionFile) => writeRunOpenMarker(sessionFile));

		assert.equal(hasRunOpenMarker(h.sessionFile), false, "the new session removed the stale mark");
	});
});
