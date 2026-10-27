import { assert, describe, it } from "../support/index.ts";
import {
	hasDurableTurnInvocation,
	isHeadlessLaunchSession,
	isInitialPromptInvocation,
	isOneShotPromptInvocation,
	markInitialPromptLaunchComplete,
	shouldForceSynchronousLaunch,
} from "../../src/tools/startup-invocation.ts";

const BARE = ["node", "pi"];

/** Sessions as Pi's modes bind them: the TUI and RPC have a UI; print and JSON mode do not. */
const TUI = { hasUI: true, mode: "tui" };

const RPC = { hasUI: true, mode: "rpc" };

const PRINT = { hasUI: false, mode: "print" };

const JSON_MODE = { hasUI: false, mode: "json" };

/** A host without a UI that is not one of Pi's print modes (an SDK session bound as the TUI). */
const NO_UI = { hasUI: false, mode: "tui" };

void describe("one-shot startup detection", () => {
	void it("detects print and json/rpc mode argv anywhere and never inside option values", () => {
		assert.equal(isOneShotPromptInvocation([...BARE, "-p", "do work"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--print"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "json"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "rpc"]), true);
		assert.equal(isOneShotPromptInvocation([...BARE, "--mode", "json", "-p"]), true);
		// a value-taking flag consumes the next token, so "json" there is not a mode switch
		assert.equal(isOneShotPromptInvocation([...BARE, "--model", "json"]), false);
		assert.equal(isOneShotPromptInvocation([...BARE, "just a task"]), false);
		assert.equal(isOneShotPromptInvocation(BARE), false);
	});

	void it("finds the initial prompt behind value-taking options, flags, and --", () => {
		assert.equal(isInitialPromptInvocation([...BARE, "fix the bug"]), true);
		assert.equal(isInitialPromptInvocation([...BARE, "--model", "x/y", "-t", "read", "fix the bug"]), true);
		assert.equal(isInitialPromptInvocation([...BARE, "--session-dir", "/s", "fix the bug"]), true);
		// everything after -- is positional and counts as the startup prompt
		assert.equal(isInitialPromptInvocation([...BARE, "--", "not a prompt"]), true);
		assert.equal(isInitialPromptInvocation([...BARE, "--"]), false);
		assert.equal(isInitialPromptInvocation([...BARE, "-p", "task"]), false);
		assert.equal(isInitialPromptInvocation([...BARE, "--model", "x"]), false);
		assert.equal(isInitialPromptInvocation([...BARE, "--unknown-flag"]), false);
		// Pi includes @files in the first user prompt, even when no message follows.
		assert.equal(isInitialPromptInvocation([...BARE, "@script-file"]), true);
		assert.equal(isInitialPromptInvocation(BARE), false);
	});

	void it("does not treat the --use-theme value as a startup prompt", () => {
		assert.equal(isInitialPromptInvocation([...BARE, "--use-theme", "theme-name"]), false);
		assert.equal(isInitialPromptInvocation([...BARE, "--use-theme", "theme-name", "review the patch"]), true);
	});

	void it("skips a string extension flag value and finds the following prompt", () => {
		// Pi keeps unknown long flags for extension validation and consumes a following bare value.
		assert.equal(isInitialPromptInvocation([...BARE, "--extension-string", "value"]), false);
		assert.equal(isInitialPromptInvocation([...BARE, "--extension-string", "value", "review the patch"]), true);
	});

	void it("does not treat a switch-looking option value as a one-shot flag", () => {
		const argv = [...BARE, "--model", "-p"];

		assert.equal(isOneShotPromptInvocation(argv), false);
		assert.equal(isInitialPromptInvocation(argv), false);
	});

	void it("classifies headless sessions and forced-synchronous launches", () => {
		assert.equal(isHeadlessLaunchSession(NO_UI, BARE), true);
		assert.equal(isHeadlessLaunchSession(RPC, [...BARE, "--mode", "rpc"]), true);
		assert.equal(isHeadlessLaunchSession(TUI, BARE), false);

		// headless sessions force every launch synchronous
		assert.equal(shouldForceSynchronousLaunch(NO_UI, BARE), true);
		assert.equal(shouldForceSynchronousLaunch(RPC, [...BARE, "--mode", "rpc"]), true);
		// an interactive session with an initial-prompt argv forces the startup launches
		assert.equal(shouldForceSynchronousLaunch(TUI, [...BARE, "later task"]), true);
		assert.equal(shouldForceSynchronousLaunch(TUI, BARE), false);
	});

	// Ticket 15: a print-mode session keeps its turn open for its children (src/runtime/durable-turn.ts), so it
	// launches them without waiting and its roster promises later reports.
	void it("does not force launches of a print or JSON mode session with the durable turn", () => {
		assert.equal(isHeadlessLaunchSession(PRINT, [...BARE, "-p", "task"]), false);
		assert.equal(isHeadlessLaunchSession(JSON_MODE, [...BARE, "--mode", "json", "task"]), false);
		assert.equal(shouldForceSynchronousLaunch(PRINT, [...BARE, "-p", "task"]), false);
		assert.equal(shouldForceSynchronousLaunch(JSON_MODE, [...BARE, "--mode", "json", "task"]), false);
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
		assert.equal(shouldForceSynchronousLaunch(PRINT, [...BARE, "-p", "task"]), true);
		assert.equal(hasDurableTurnInvocation([...BARE, "-p", "task"]), false);
	});

	void it("keeps explicit-argv behavior after the startup marker is cleared", () => {
		markInitialPromptLaunchComplete();

		assert.equal(shouldForceSynchronousLaunch(TUI, [...BARE, "later task"]), true);
		assert.equal(shouldForceSynchronousLaunch(TUI, BARE), false);
		assert.equal(isHeadlessLaunchSession(TUI, BARE), false);
	});
});
