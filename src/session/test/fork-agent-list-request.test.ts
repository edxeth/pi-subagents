import { rmSync } from "node:fs";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { seedSubagentSessionFile } from "../session-files.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import {
	isolateEnv,
	lastRequest,
	newSessionManager,
	openSession,
	providerTexts,
	ROSTER_INTRO,
	rosterCopies,
	writeAgentFile,
} from "../../../test/support/roster-session.ts";

void describe("a fork child's first model request", () => {
	for (const compacted of [false, true]) {
		const history = compacted ? "after a compaction in the parent" : "without a compaction";

		void it(`leaves the parent's list out of the first request of a fork child that may not spawn, ${history}`, async (t) => {
			const request = await forkChildFirstRequest(t, compacted, () => {
				process.env.PI_DENY_TOOLS = "subagent";
			});

			const texts = providerTexts(request);
			assert.equal(rosterCopies(request), 0, `no copy of a list: ${JSON.stringify(texts)}`);
			assert.ok(!texts.some((text) => text.includes("ROOT ONLY")), "no root-only entry");
			assert.match(texts[0] ?? "", /^Roster section test\./, "the rest of the prompt stays");
			assert.ok(
				texts.includes(compacted ? "parent work after compaction" : "parent work"),
				"the retained history stays",
			);

			if (compacted)
				assert.ok(
					texts.some((text) => text.includes("Earlier work summarized.")),
					"the summary stays",
				);
		});

		void it(`gives a restricted spawning fork child only its own list, ${history}`, async (t) => {
			const request = await forkChildFirstRequest(t, compacted, () => {
				process.env.PI_SUBAGENT_AGENT = "worker";
				process.env.PI_SUBAGENT_SPAWNABLE = "helper";
			});

			const texts = providerTexts(request);
			assert.equal(rosterCopies(request), 1, `only the child's own list: ${JSON.stringify(texts)}`);
			assert.ok(!texts.some((text) => text.includes("ROOT ONLY")), "no root-only entry");
			assert.ok(texts.some((text) => text.includes(ROSTER_INTRO) && text.includes("`helper`: Helps workers")));
		});
	}
});

async function forkChildFirstRequest(t: TestContext, compacted: boolean, becomeChild: () => void) {
	isolateEnv(t);
	const dir = createTestDir();
	writeAgentFile(dir, "reviewer", ["description: ROOT ONLY reviewer", "visible-to: root"]);
	writeAgentFile(dir, "helper", ["description: Helps workers"]);
	const parent = await openSession(t, dir, newSessionManager(dir));
	await parent.session.prompt("parent work");

	if (compacted) {
		await parent.session.prompt("more parent work");
		await parent.session.compact();
		await parent.session.prompt("parent work after compaction");
	}

	assert.ok(
		providerTexts(lastRequest(parent)).some((text) => text.includes("ROOT ONLY")),
		"the parent has its list",
	);
	const parentFile = parent.manager.getSessionFile();
	const leafId = parent.manager.getLeafId();
	assert.ok(parentFile);
	await parent.close();

	const childFile = join(dir, "sessions", "fork-child.jsonl");
	rmSync(childFile, { force: true });
	seedSubagentSessionFile("fork", parentFile, childFile, dir, { activeLeafId: leafId });
	becomeChild();
	const child = await openSession(t, dir, SessionManager.open(childFile, join(dir, "sessions"), dir));
	await child.session.prompt("child work");

	return lastRequest(child);
}
