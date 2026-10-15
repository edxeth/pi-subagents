import { assert, describe, it } from "../support/index.ts";
import {
	isHeadlessLaunchSession,
	isInitialPromptInvocation,
	isOneShotPromptInvocation,
	markInitialPromptLaunchComplete,
	shouldForceSynchronousLaunch,
} from "../../src/tools/startup-invocation.ts";

const BARE = ["node", "pi"];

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
		assert.equal(isHeadlessLaunchSession(false, BARE), true);
		assert.equal(isHeadlessLaunchSession(true, [...BARE, "-p"]), true);
		assert.equal(isHeadlessLaunchSession(true, BARE), false);

		// headless sessions force every launch synchronous
		assert.equal(shouldForceSynchronousLaunch(false, BARE), true);
		// an interactive session with an initial-prompt argv forces the startup launches
		assert.equal(shouldForceSynchronousLaunch(true, [...BARE, "later task"]), true);
		assert.equal(shouldForceSynchronousLaunch(true, BARE), false);
	});

	void it("keeps explicit-argv behavior after the startup marker is cleared", () => {
		markInitialPromptLaunchComplete();

		assert.equal(shouldForceSynchronousLaunch(true, [...BARE, "later task"]), true);
		assert.equal(shouldForceSynchronousLaunch(true, BARE), false);
		assert.equal(isHeadlessLaunchSession(true, BARE), false);
	});
});
