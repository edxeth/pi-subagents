import { assert, describe, it } from "../../../test/support/index.ts";
import { hasDurableTurnInvocation, isHeadlessLaunchSession, isOneShotPromptInvocation } from "../startup-invocation.ts";

const BARE = ["node", "pi"];

const TUI = { hasUI: true, mode: "tui" };

const RPC = { hasUI: true, mode: "rpc" };

const PRINT = { hasUI: false, mode: "print" };

const JSON_MODE = { hasUI: false, mode: "json" };

const NO_UI = { hasUI: false, mode: "tui" };

void describe("one-shot startup detection", () => {
	void it("detects print and json/rpc mode argv anywhere and never inside option values", () => {
		assert.equal(isOneShotPromptInvocation([...BARE, "-p", "do work"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--print"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "json"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "rpc"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "json", "-p"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--model", "json"]), false);
		assert.equal(isOneShotPromptInvocation([...BARE, "just a task"]), false);
		assert.equal(isOneShotPromptInvocation(BARE), false);
	});

	void it("does not treat a switch-looking option value as a one-shot flag", () => {
		const argv = [...BARE, "--model", "-p"];

		assert.equal(isOneShotPromptInvocation(argv), false);
	});

	void it("classifies headless sessions, and a TUI session started with a prompt is not one", () => {
		assert.equal(isHeadlessLaunchSession(NO_UI, BARE), true);
		assert.equal(isHeadlessLaunchSession(RPC, [...BARE, "--mode", "rpc"]), true);
		assert.equal(isHeadlessLaunchSession(TUI, BARE), false);
		assert.equal(isHeadlessLaunchSession(TUI, [...BARE, "later task"]), false);
		assert.equal(isHeadlessLaunchSession(TUI, [...BARE, "@task-file"]), false);
	});

	void it("does not force launches of a print or JSON mode session with the durable turn", () => {
		assert.equal(isHeadlessLaunchSession(PRINT, [...BARE, "-p", "task"]), false);
		assert.equal(isHeadlessLaunchSession(JSON_MODE, [...BARE, "--mode", "json", "task"]), false);
		assert.equal(hasDurableTurnInvocation([...BARE, "-p", "task"]), true);
		assert.equal(hasDurableTurnInvocation([...BARE, "--mode", "json", "task"]), true);
		assert.equal(hasDurableTurnInvocation([...BARE, "--mode", "rpc"]), false);
		assert.equal(hasDurableTurnInvocation([...BARE, "task"]), false);
		assert.equal(hasDurableTurnInvocation(BARE), false);
	});

	void it("forces every launch of a print or JSON mode session with PI_SUBAGENT_DISABLE_DURABLE_TURN=1", () => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

		assert.equal(isHeadlessLaunchSession(PRINT, [...BARE, "-p", "task"]), true);
		assert.equal(isHeadlessLaunchSession(JSON_MODE, [...BARE, "--mode", "json", "task"]), true);
		assert.equal(hasDurableTurnInvocation([...BARE, "-p", "task"]), false);
	});
});
