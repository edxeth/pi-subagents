import { describe, it } from "node:test";
import { moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import { installChildJobLifecycle } from "../../child/child-job-lifecycle.ts";
import { assert } from "../../../test/support/index.ts";
import { bashCall, done, movableBashSession, waitingCommand } from "../../../test/support/movable-bash-session.ts";

const EXIT = "background_command_exit";

const noExecChild = (pi: Parameters<typeof installChildJobLifecycle>[0]) => void installChildJobLifecycle(pi);

void describe("the exit renderer of a child without exec_command (ADR 0011)", () => {
	void it("draws the exit message of a job moved before /reload, also when no move follows the reload", async (t) => {
		const h = await movableBashSession(
			t,
			(_request, index) => (index === 0 ? [bashCall("call-1", waitingCommand("go"))] : done()),
			{ lifecycle: noExecChild },
		);

		const prompting = h.session.prompt("Run it.");
		const [call] = await h.running();

		assert.ok(call);

		const moved = await moveForegroundCall({
			callId: call.callId,
			runId: call.runId,
			invocation: call.invocation,
			actor: { by: "operator" },
		});

		assert.ok(moved.moved);
		await prompting;
		assert.ok(h.session.extensionRunner.getMessageRenderer(EXIT), "the move registered it");
		await h.session.reload();
		assert.ok(h.session.extensionRunner.getMessageRenderer(EXIT), "the reloaded session draws the coming exit message");
		h.release("go");
	});

	void it("draws an earlier exit message that the session already holds, as a resumed session shows it", async (t) => {
		const h = await movableBashSession(t, () => done(), { lifecycle: noExecChild });

		h.session.sessionManager.appendCustomMessageEntry(EXIT, "Background job j-1a2b exited 0 after 3s.", true, {});
		await h.session.reload();
		assert.ok(h.session.extensionRunner.getMessageRenderer(EXIT));
	});

	void it("loads no renderer in a child that never had a job", async (t) => {
		const h = await movableBashSession(t, () => done(), { lifecycle: noExecChild });

		await h.session.prompt("Hello.");
		await h.session.reload();
		assert.equal(h.session.extensionRunner.getMessageRenderer(EXIT), undefined);
	});
});
