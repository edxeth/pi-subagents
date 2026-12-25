import { mock } from "node:test";
import type { ProcessGroupInspector } from "../process-group-liveness.ts";
import { stopChildGroup } from "../process-group-stop.ts";
import { ChildWithPid } from "../../../test/support/child-with-pid.ts";
import { afterEach, assert, describe, it } from "../../../test/support/index.ts";

const GROUP = 4242;

function inspectorOf(isLive: () => boolean) {
	return {
		groupExists: isLive,
		knownStopped: () => !isLive(),
		mayHaveLiveMembers: async () => isLive(),
	} satisfies ProcessGroupInspector;
}

async function advance(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed++) {
		mock.timers.tick(1);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step lets the poll re-arm its timer.
		await Promise.resolve();
	}
}

void describe("stopChildGroup", () => {
	afterEach(() => mock.timers.reset());

	void it("kills a group that ignores SIGTERM and gives its verdict after the caller's confirm time", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const sent: NodeJS.Signals[] = [];
		const verdicts: boolean[] = [];

		const stopping = stopChildGroup(new ChildWithPid(GROUP), {
			inspector: inspectorOf(() => true),
			send: (signal) => sent.push(signal),
			escalationMs: 200,
			confirmMs: 50,
		}).then((seenStopped) => verdicts.push(seenStopped));

		await advance(199);
		assert.deepEqual(sent, ["SIGTERM"]);
		await advance(1);
		assert.deepEqual(sent, ["SIGTERM", "SIGKILL"]);
		await advance(49);
		assert.deepEqual(verdicts, []);
		await advance(1);
		await stopping;
		assert.deepEqual(verdicts, [false]);
	});

	void it("reports a group that ends on SIGTERM as stopped and sends no SIGKILL", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const sent: NodeJS.Signals[] = [];

		const stopping = stopChildGroup(new ChildWithPid(GROUP), {
			inspector: inspectorOf(() => sent.length === 0),
			send: (signal) => sent.push(signal),
			escalationMs: 200,
		});

		await advance(300);
		assert.equal(await stopping, true);
		assert.deepEqual(sent, ["SIGTERM"]);
	});
});
