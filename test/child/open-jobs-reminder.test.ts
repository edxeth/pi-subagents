import type { ToolCall } from "@earendil-works/pi-ai";
import { publishRunningSubagentCount } from "../../src/child-run/nested-lifecycle.ts";
import { outstandingWork } from "../../src/child-run/outstanding-work.ts";
import { OPEN_JOBS_MESSAGE_TYPE } from "../../src/child/open-jobs-reminder.ts";
import { listJobs } from "../../src/jobs/background-jobs.ts";
import { assert, describe, it } from "../support/index.ts";
import { eventually, jobsReach, LONG_COMMAND } from "../support/job-waits.ts";
import { limitedChildSession, type LimitedChildOptions } from "../support/limited-child-session.ts";
import { done, type ModelScript, waitingCommand } from "../support/movable-bash-session.ts";

function execCall(id: string, args: ToolCall["arguments"]) {
	return { type: "toolCall" as const, id, name: "exec_command", arguments: args };
}

function startCall(command: string, extra: ToolCall["arguments"] = {}) {
	return [execCall("start", { action: "start", title: "Server for the tests", command, ...extra })];
}

function stopCall() {
	return [execCall("stop", { action: "stop", id: listJobs()[0]?.id })];
}

async function child(
	t: Parameters<typeof limitedChildSession>[0],
	script: ModelScript,
	options: LimitedChildOptions = {},
) {
	const h = await limitedChildSession(t, script, { ...options, execCommand: true });

	return { ...h, reminders: () => h.customMessages(OPEN_JOBS_MESSAGE_TYPE) };
}

function lastText(h: Awaited<ReturnType<typeof child>>) {
	const last = h.session.messages.findLast((message) => message.role === "assistant");

	return last?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

void describe("a subagent that ends its turn while a background job runs", () => {
	void it("is reminded at once, stops the job, and ends with its report as the last message", async (t) => {
		const h = await child(
			t,
			(_request, index) =>
				[startCall(LONG_COMMAND), done("Report."), stopCall(), done("Report again.")][index] ??
				done("one turn too many"),
		);

		await h.session.prompt("Test it.");
		const [text, ...more] = h.reminders();

		assert.equal(more.length, 0);
		assert.ok(text?.includes(listJobs()[0]?.id ?? "no job"), text);
		assert.equal(listJobs()[0]?.state, "stopped");
		assert.equal(lastText(h), "Report again.");
		assert.equal(h.requests.length, 4);
	});

	void it("waits for a job it still needs: one reminder, nothing stopped, and the exit message wakes it", async (t) => {
		const h = await child(t, (_request, index) =>
			index === 0 ? startCall(waitingCommand("go")) : done(`turn ${index}`),
		);

		const prompting = h.session.prompt("Build it.");

		await h.held(2);
		assert.equal(h.reminders().length, 1);
		assert.equal(listJobs()[0]?.state, "running");
		h.release("go");
		await prompting;
		assert.equal(h.reminders().length, 1);
		assert.equal(listJobs()[0]?.state, "exited");
		assert.equal(lastText(h), "turn 3");
	});

	void it("gets no reminder about a job with a time limit of its own", async (t) => {
		const h = await child(t, (_request, index) =>
			index === 0 ? startCall(waitingCommand("go"), { timeout: 600 }) : done(),
		);

		const prompting = h.session.prompt("Build it.");

		await h.held(1);
		h.release("go");
		await prompting;
		assert.equal(h.reminders().length, 0);
	});

	void it("gets the reminder only after its last subagent ended, also when that one sends no report", async (t) => {
		let subagents = 1;

		publishRunningSubagentCount(() => subagents);
		t.after(() => publishRunningSubagentCount(() => 0));

		const h = await child(
			t,
			(_request, index) =>
				[startCall(LONG_COMMAND), done("Waiting."), stopCall(), done("Report.")][index] ?? done("one turn too many"),
		);

		const prompting = h.session.prompt("Delegate.");

		await h.held(1);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(h.reminders().length, 0, "it waits for its subagent");
		subagents = 0;

		for (const listener of outstandingWork.runningListeners) listener();
		await prompting;
		assert.equal(h.reminders().length, 1);
		assert.equal(lastText(h), "Report.");
	});

	void it("closes its pane after the reminder", async (t) => {
		const h = await child(
			t,
			(_request, index) =>
				[startCall(LONG_COMMAND), done("Report."), stopCall(), done("Report again.")][index] ??
				done("one turn too many"),
			{ pane: { autoExit: true } },
		);

		await h.session.prompt("Test it.", { source: "extension" });
		await eventually(() => h.shutdowns() === 1, "the pane's own shutdown");
		assert.equal(h.reminders().length, 1);
		assert.equal(lastText(h), "Report again.");
	});

	void it("is left alone in a pane that stays open for a person", async (t) => {
		const h = await child(t, (_request, index) => (index === 0 ? startCall(waitingCommand("go")) : done()), {
			pane: { autoExit: false },
		});

		await h.session.prompt("Test it.");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(h.requests.length, 2);
		assert.equal(h.reminders().length, 0);
		h.release("go");
		await jobsReach(() => listJobs()[0]?.state === "exited");
	});
});
