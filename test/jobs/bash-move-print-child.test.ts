import { assert, describe, it } from "../support/index.ts";
import { startBackgroundMoveChild, WENT_ON_REPLY } from "../support/background-move-child.ts";

void describe("a background move in a real pi -p subagent without exec_command (ADR 0011)", () => {
	void it("moves its bash call on the parent's letter, lets the child go on, and ends the child after the job's exit message", async (t) => {
		const child = startBackgroundMoveChild();

		t.after(() => {
			child.release();
			child.process.kill("SIGKILL");
		});
		await child.shows(child.started, "the child's bash command");
		const id = child.sendBackground();
		let moved: ReturnType<typeof child.takeMoveReceipt>;

		await child.shows(() => (moved = child.takeMoveReceipt(id)) !== undefined, "the move receipt");
		assert.ok(moved?.kind === "moved", JSON.stringify(moved));
		assert.equal(moved.stoppable, false, "no exec_command in this child");
		await child.shows(() => child.requests().length >= 2, "the child's next model request");
		assert.match(child.requests()[1] ?? "", /bash: your parent \(root\) moved this command to the background/);
		assert.match(child.requests()[1] ?? "", /you have no tool to stop it/);
		await child.shows(
			() => child.sessionLines().some((line) => line.includes(WENT_ON_REPLY)),
			"the child's answer after the move",
		);
		const releasedAt = Date.now();

		child.release();
		const { code, at } = await child.exited;

		assert.equal(code, 0, child.stderr());
		assert.ok(at >= releasedAt, "the child held its run until the moved command ended");
		assert.ok(
			child.sessionLines().some((line) => line.includes('"customType":"background_command_exit"')),
			"the job's exit message reached the child's session",
		);
	});
});
