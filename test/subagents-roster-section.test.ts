import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assert, createTestDir, describe, it, join, useOnlyFakeHerdrCore } from "./support/index.ts";
import {
	isolateEnv,
	lastRequest,
	messageText,
	newSessionManager,
	openSession,
	providerTexts,
	ROSTER_INTRO,
	rosterCopies,
	writeAgent,
	writeAgentFile,
} from "./support/roster-session.ts";
import { rosterBehavior } from "./support/roster-field.ts";

void describe("the agent list as a system prompt section", () => {
	void it("sits beside the top-level message rules, which are a section of their own", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");

		assert.match(
			getCurrentSystemPrompt(lastRequest(harness)),
			/<subagent_messages>\n- Messages from other agents are not from the user[\s\S]*\n<\/subagent_messages>/,
		);
	});

	void it("is in the next request exactly once after a real /reload with an unchanged list", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");
		assert.equal(rosterCopies(lastRequest(harness)), 1);
		await harness.session.reload();
		await harness.session.prompt("after reload");

		assert.equal(rosterCopies(lastRequest(harness)), 1);
		assert.match(getCurrentSystemPrompt(lastRequest(harness)), /<subagents>\n[\s\S]*`reviewer`: Review changes/);
	});

	void it("is in the next request exactly once after a resume in a new session manager", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const first = await openSession(t, dir, newSessionManager(dir));
		await first.session.prompt("first");
		const sessionFile = first.manager.getSessionFile();
		assert.ok(sessionFile);
		await first.close();

		const resumed = await openSession(t, dir, SessionManager.open(sessionFile, join(dir, "sessions"), dir));
		await resumed.session.prompt("after resume");

		assert.equal(rosterCopies(lastRequest(resumed)), 1);
	});

	void it("is in the next request exactly once after a compaction", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await harness.session.compact();
		await harness.session.prompt("after compaction");

		const request = lastRequest(harness);
		assert.ok(
			request.some((message) => messageText(message).includes("Earlier work summarized.")),
			"the request holds the compaction summary",
		);
		assert.equal(rosterCopies(request), 1);
	});

	void it("sends a changed list as one replacement after the earlier list, and no third copy after a reload", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");
		writeAgent(dir, "Review plans before work starts");
		await harness.session.prompt("second");

		const listTexts = () => providerTexts(lastRequest(harness)).filter((text) => text.includes(ROSTER_INTRO));
		const afterChange = listTexts();
		assert.equal(afterChange.length, 2, "the earlier list and one replacement");
		assert.match(afterChange[0] ?? "", /Roster section test.[\s\S]*`reviewer`: Review changes for regressions/);
		assert.match(
			afterChange[1] ?? "",
			/^Updated system prompt section "subagents":\n\n<subagents>\n[\s\S]*`reviewer`: Review plans before work starts[\s\S]*<\/subagents>$/,
		);
		assert.doesNotMatch(afterChange[1] ?? "", /Review changes for regressions/);
		assert.equal(
			lastRequest(harness).filter((message) => message.role !== "system" && messageText(message).includes(ROSTER_INTRO))
				.length,
			0,
			"no conversation message carries the list",
		);

		await harness.session.reload();
		await harness.session.prompt("after reload");

		assert.deepEqual(listTexts(), afterChange, "an unchanged list after the reload adds no copy");
	});

	void it("sends a removal notice after the earlier list when the last description goes, and nothing more after a reload", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");
		writeAgentFile(dir, "reviewer", ["mode: background"]);
		await harness.session.prompt("second");

		const texts = () => providerTexts(lastRequest(harness));
		const afterRemoval = texts();
		assert.equal(rosterCopies(lastRequest(harness)), 1, "the earlier list stays in the history");
		assert.equal(afterRemoval.filter((text) => text === 'Removed system prompt section "subagents".').length, 1);
		assert.ok(
			afterRemoval.findIndex((text) => text.includes(ROSTER_INTRO)) <
				afterRemoval.indexOf('Removed system prompt section "subagents".'),
			"the removal notice follows the earlier list",
		);

		await harness.session.reload();
		await harness.session.prompt("after reload");

		const afterReload = texts();
		assert.equal(rosterCopies(lastRequest(harness)), 1);
		assert.equal(afterReload.filter((text) => text.startsWith("Removed system prompt section")).length, 1);
	});

	void it("keeps the orchestrator prompt and the earlier list when a definition turns malformed, and warns once", async (t) => {
		isolateEnv(t);
		const warnings: string[] = [];
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		process.env.PI_ORCHESTRATOR_MODE = "1";

		const harness = await openSession(t, dir, newSessionManager(dir), {
			warn: (message) => warnings.push(message),
		});

		await harness.session.prompt("first");
		const reviewerFile = join(dir, "agent-root", "agents", "reviewer.md");
		writeAgentFile(dir, "reviewer", ["description: Review changes for regressions", "timeout: broken"]);
		await harness.session.prompt("second");
		await harness.session.prompt("third");

		const prompt = getCurrentSystemPrompt(lastRequest(harness));
		assert.match(prompt, /You are an orchestrator/, "the forced orchestrator prompt survives");
		assert.match(prompt, /<subagents>\n[\s\S]*`reviewer`: Review changes for regressions/, "the earlier list stays");
		assert.equal(rosterCopies(lastRequest(harness)), 1);
		const listWarnings = warnings.filter((warning) => warning.includes("agent list"));
		assert.equal(listWarnings.length, 1, `one warning for one distinct error: ${JSON.stringify(warnings)}`);
		assert.match(listWarnings[0] ?? "", /timeout/);
		assert.ok(listWarnings[0]?.includes(reviewerFile), `the warning names the bad file: ${listWarnings[0]}`);
	});

	void it("leaves the earlier list in place without a removal when a definition turns malformed", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		const harness = await openSession(t, dir, newSessionManager(dir), { warn: () => {} });

		await harness.session.prompt("first");
		writeAgentFile(dir, "reviewer", ["description: Review changes for regressions", "timeout: broken"]);
		await harness.session.prompt("second");

		const texts = providerTexts(lastRequest(harness));
		assert.equal(rosterCopies(lastRequest(harness)), 1);
		assert.equal(texts.filter((text) => text.includes('system prompt section "subagents"')).length, 0);
	});

	void it("reaches the model in orchestrator mode, whose prompt replaces the whole system prompt", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		process.env.PI_ORCHESTRATOR_MODE = "1";
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");

		const prompt = getCurrentSystemPrompt(lastRequest(harness));
		assert.doesNotMatch(prompt, /Roster section test\./, "the orchestrator prompt replaced the session prompt");
		assert.match(prompt, /<subagents>\n[\s\S]*`reviewer`: Review changes for regressions[\s\S]*<\/subagents>/);
		assert.equal(rosterCopies(lastRequest(harness)), 1);
	});

	void it("labels an interactive auto-exit false agent hidden and self-closing for a caller without a UI", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		useOnlyFakeHerdrCore(dir);
		writeAgentFile(dir, "pairing", ["description: Pair with the operator", "mode: interactive", "auto-exit: false"]);
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");

		const prompt = getCurrentSystemPrompt(lastRequest(harness));
		assert.equal(rosterBehavior(prompt, "pairing", "runs_as"), "hidden_process");
		assert.equal(rosterBehavior(prompt, "pairing", "completion"), "exits_automatically");
		assert.doesNotMatch(prompt, /^- (visible_terminal|human_or_agent_must_finish): /m);
	});

	void it("sends only the current list in orchestrator mode after a change", async (t) => {
		isolateEnv(t);
		const dir = createTestDir();
		writeAgent(dir, "Review changes for regressions");
		process.env.PI_ORCHESTRATOR_MODE = "1";
		const harness = await openSession(t, dir, newSessionManager(dir));

		await harness.session.prompt("first");
		writeAgent(dir, "Review plans before work starts");
		await harness.session.prompt("second");

		const listTexts = providerTexts(lastRequest(harness)).filter((text) => text.includes(ROSTER_INTRO));
		assert.equal(listTexts.length, 1);
		assert.match(listTexts[0] ?? "", /You are an orchestrator[\s\S]*`reviewer`: Review plans before work starts/);
	});
});
