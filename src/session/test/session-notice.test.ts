import { assert, createTestDir, describe, it, join, readFileSync } from "../../../test/support/index.ts";
import { sweepNotifier, warnOperator } from "../session-notice.ts";

const refuse = () => {
	throw new Error("This extension ctx is stale after session replacement or reload.");
};

const failToWarn = () => {
	throw new Error("console is closed");
};

const endedSession = {
	get hasUI() {
		return refuse();
	},
	get ui() {
		return refuse();
	},
};

void describe("notices after the session has ended", () => {
	void it("keeps a sweep's notice in the trace log and does not throw", () => {
		const trace = join(createTestDir(), "trace.jsonl");
		const warnings: string[] = [];
		process.env.PI_SUBAGENT_TRACE_LOG = trace;

		try {
			sweepNotifier(endedSession, (message) => warnings.push(message), "background-job-sweep")("j-0001 ended", "info");
		} finally {
			delete process.env.PI_SUBAGENT_TRACE_LOG;
		}

		const traced = readFileSync(trace, "utf8");
		assert.ok(traced.includes('"background-job-sweep.notice-undelivered"'), traced);
		assert.ok(traced.includes("j-0001 ended"), traced);
		assert.deepEqual(warnings, []);
	});

	void it("sends a warning for the operator to the console and does not throw", () => {
		const warnings: string[] = [];

		warnOperator(endedSession, (message) => warnings.push(message), "Could not adopt verified runs", "verified-run");
		assert.deepEqual(warnings, ["[pi-subagents] Could not adopt verified runs"]);
	});
});

void describe("notices of a session without a UI", () => {
	void it("lets a failed console warning of a sweep reach the caller", () => {
		const headlessSession = {
			hasUI: false,
			get ui() {
				return refuse();
			},
		};

		assert.throws(
			() => sweepNotifier(headlessSession, failToWarn, "background-job-sweep")("j-0001 ended", "info"),
			/console is closed/,
		);
	});
});
