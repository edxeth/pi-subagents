import { mkdirSync, readdirSync } from "node:fs";
import { launchInteractiveSubagent } from "../interactive.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	writeFileSync,
} from "../../../../test/support/index.ts";
import { useOnlyFakeHerdrCore } from "../../../../test/support/herdr-core-fake.ts";

void describe("interactive launch capsule ownership", () => {
	void it("deletes the capsule when command delivery to the pane fails", async () => {
		const dir = createTestDir();
		const capsuleRoot = join(dir, "capsules");
		mkdirSync(capsuleRoot, { recursive: true });
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		useOnlyFakeHerdrCore(binDir);
		process.env.FAKE_HC_SEND_EXIT = "7";
		const originalCapsuleDir = process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
		process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = capsuleRoot;

		try {
			const agentDir = join(dir, ".pi", "agents");
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "delivery-probe.md"),
				"---\nname: delivery-probe\nauto-exit: true\n---\nProbe body.",
			);
			const parentSession = join(dir, "parent.jsonl");
			writeFileSync(
				parentSession,
				`${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);

			await assert.rejects(
				launchInteractiveSubagent(
					{ name: "delivery-failure-child", title: "Delivery failure child", task: "Probe.", agent: "delivery-probe" },
					{
						cwd: dir,
						sessionManager: {
							getSessionFile: () => parentSession,
							getSessionId: () => "parent",
							getLeafId: () => "asst-001",
						},
					},
					{ getContextWindow: () => undefined, getShellReadyDelayMs: () => 0 },
				),
				/herdr-core send t7 failed/,
			);

			assert.equal(
				existsSync(capsuleRoot) ? readdirSync(capsuleRoot).length : 0,
				0,
				"an unconsumed capsule must not survive a failed pane delivery",
			);
		} finally {
			if (originalCapsuleDir === undefined) delete process.env.PI_SUBAGENT_ENV_CAPSULE_DIR;
			else process.env.PI_SUBAGENT_ENV_CAPSULE_DIR = originalCapsuleDir;
		}
	});
});
