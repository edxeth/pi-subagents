import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	rmSync,
	sleep,
	writeFileSync,
} from "../support/index.ts";
import { commandContext, extensionContext, recordingUi } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { subagentDoneExtension } from "../support/project.ts";
import { agentEndEvent, agentStartEvent, inputEvent, turnStartEvent } from "./extension-events.ts";
import { assistantMessage } from "./agent-loop-messages.ts";

// Regression suite for the auto-exit operator-takeover notification.
//
// Requirement: interrupting (Escape) or interacting (steer / follow-up / idle
// prompt) with an interactive auto-exit subagent must always surface the
// "Auto-exit disabled" status + toast so the operator learns auto-exit is off.
//
// These tests drive the real `subagentDoneExtension` export with the event
// sequences Pi actually emits (verified against pi-agent-core):
//   - streaming steer / follow-up drain INSIDE the same run (single agent_start)
//   - an idle prompt starts a FRESH run (runAgentLoopContinue -> new agent_start)
//   - Escape (agent.abort) fires NO input event; it is observed at agent_end.

interface Harness {
	recorder: ExtensionRecorder;
	emit: ExtensionRecorder["emit"];
	notifies: { msg: string; tone?: string }[];
	statusSets: { key: string; msg?: string }[];
	ctx: () => ReturnType<typeof extensionContext>;
	sessionFile: string;
	shutdowns: () => number;
	disabledNotifies: () => { msg: string; tone?: string }[];
	sidecarExists: () => boolean;
	restore: () => void;
}

function buildAutoExitHarness(opts: { interactive?: boolean } = {}): Harness {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, "");
	const originalSession = process.env.PI_SUBAGENT_SESSION;
	const originalAutoExit = process.env.PI_SUBAGENT_AUTO_EXIT;
	const originalSurface = process.env.PI_SUBAGENT_SURFACE;
	process.env.PI_SUBAGENT_SESSION = sessionFile;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";

	if (opts.interactive) process.env.PI_SUBAGENT_SURFACE = "pane:test";
	else delete process.env.PI_SUBAGENT_SURFACE;

	const notifies: { msg: string; tone?: string }[] = [];
	const statusSets: { key: string; msg?: string }[] = [];
	let shutdowns = 0;

	const recorder = new ExtensionRecorder();
	subagentDoneExtension(recorder.api);

	const ctx = () =>
		extensionContext({
			ui: recordingUi({
				notify: (msg, tone) => {
					notifies.push({ msg, tone });
				},

				setStatus: (key, msg) => {
					statusSets.push({ key, msg });
				},
			}),
			shutdown: () => {
				shutdowns += 1;
			},
			hasPendingMessages: () => false,
		});

	return {
		recorder,
		emit: recorder.emit.bind(recorder),
		notifies,
		statusSets,
		ctx,
		sessionFile,
		shutdowns: () => shutdowns,
		disabledNotifies: () => notifies.filter((n) => /disabled/i.test(n.msg)),
		sidecarExists: () => {
			try {
				readFileSync(`${sessionFile}.exit`, "utf8");

				return true;
			} catch {
				return false;
			}
		},
		restore: () => {
			if (originalSession == null) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = originalSession;

			if (originalAutoExit == null) delete process.env.PI_SUBAGENT_AUTO_EXIT;
			else process.env.PI_SUBAGENT_AUTO_EXIT = originalAutoExit;

			if (originalSurface == null) delete process.env.PI_SUBAGENT_SURFACE;
			else process.env.PI_SUBAGENT_SURFACE = originalSurface;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function fireOperatorInput(
	h: Harness,
	input: { streamingBehavior?: "steer" | "followUp"; source?: "interactive" | "extension" },
): void {
	h.emit(inputEvent(input.streamingBehavior, input.source), h.ctx());
}

void describe("auto-exit operator-takeover notification", () => {
	for (const stagedSuccess of [false, true]) {
		void it(`keeps an interactive child open after aborted settlement (staged success: ${stagedSuccess})`, async () => {
			const h = buildAutoExitHarness({ interactive: true });

			try {
				h.emit(agentStartEvent(), h.ctx());

				if (stagedSuccess) h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
				// Escape during before-settle need not produce another agent_end.
				h.emit({ type: "agent_settled", aborted: true }, h.ctx());
				assert.equal(h.disabledNotifies().length, 1);
				assert.equal(h.sidecarExists(), false);

				h.emit(inputEvent(undefined, "extension"), h.ctx());
				h.emit(agentStartEvent(), h.ctx());
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
				h.emit({ type: "agent_settled", aborted: false }, h.ctx());
				await sleep(0);
				assert.equal(h.shutdowns(), 0, "an autonomous wake cannot undo operator takeover");
				assert.equal(h.sidecarExists(), false);
				assert.equal(h.disabledNotifies().length, 1);

				const rearm = h.recorder.commands.get("auto-exit");
				assert.ok(rearm);
				await rearm.handler("", commandContext());
				h.emit(agentStartEvent(), h.ctx());
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
				h.emit({ type: "agent_settled", aborted: false }, h.ctx());
				await sleep(0);
				assert.equal(h.shutdowns(), 1);
				assert.equal(h.sidecarExists(), true);
			} finally {
				h.restore();
			}
		});
	}

	void it("notifies once on an idle operator input that starts a new run", () => {
		const h = buildAutoExitHarness({ interactive: true });

		try {
			// Escape disables auto-exit first (notifies once, session stays open).
			h.emit(agentStartEvent(), h.ctx());
			h.emit(agentEndEvent([assistantMessage("aborted")]), h.ctx());
			// Idle operator input (no streamingBehavior) starts a fresh run via
			// runAgentLoopContinue. The takeover episode was already announced, so
			// this input must not emit the same warning again.
			h.emit(inputEvent(undefined), h.ctx());
			h.emit(agentStartEvent(), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.disabledNotifies().length, 1, "idle input after disable must not spam");
			assert.equal(h.sidecarExists(), false, "session stays open");
		} finally {
			h.restore();
		}
	});

	void it("notifies once per disabled episode, not for every repeated operator input", async () => {
		const h = buildAutoExitHarness({ interactive: true });

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			assert.equal(h.disabledNotifies().length, 1, "repeat input while already disabled must not spam");
			assert.equal(
				h.statusSets.filter((s) => s.msg === "Auto-exit disabled — close manually or /auto-exit to re-enable").length,
				1,
			);
		} finally {
			h.restore();
		}
	});

	void it("notifies exactly once on a streaming steer processed in the same run", () => {
		const h = buildAutoExitHarness({ interactive: true });

		try {
			h.emit(agentStartEvent(), h.ctx());
			// Streaming steers/follow-ups drain inside the same run (no new
			// agent_start), so the input-time notify must not double up with any
			// agent_end branch.
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.disabledNotifies().length, 1, "steer notifies once, not twice");
			assert.equal(h.sidecarExists(), false);
		} finally {
			h.restore();
		}
	});

	void it("does not notify on the one-shot /auto-exit re-arm consumption input", async () => {
		const h = buildAutoExitHarness({ interactive: true });
		const autoExitCommand = h.recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx()); // disables + notifies
			await autoExitCommand.handler("", commandContext());
			const before = h.disabledNotifies().length;
			// The input that consumes the re-arm is the granted "free" input; it must
			// NOT notify, and the next normal completion auto-exits.
			h.emit(inputEvent(undefined), h.ctx());
			h.emit(agentStartEvent(), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.disabledNotifies().length, before, "re-arm-consuming input must not notify");
			assert.equal(h.sidecarExists(), true, "re-arm lets the next completion auto-exit");
		} finally {
			h.restore();
		}
	});

	void it("ignores the initial task and extension-source recovery nudges", () => {
		const h = buildAutoExitHarness({ interactive: true });

		try {
			// Initial task: agentStarted is false and there is no streamingBehavior.
			h.emit(inputEvent(undefined), h.ctx());
			// Extension recovery nudge: source "extension" is not operator input.
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer", "extension"), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.disabledNotifies().length, 0, "initial task and extension nudges must not notify or disable");
			assert.equal(h.sidecarExists(), true, "auto-exit proceeds normally");
		} finally {
			h.restore();
		}
	});

	void it("never touches the UI for a non-interactive (background) child", () => {
		const h = buildAutoExitHarness({ interactive: false });

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.notifies.length, 0, "background child never notifies");
			assert.equal(h.statusSets.length, 0, "background child never sets status");
			assert.equal(h.sidecarExists(), false, "operator input still disables auto-exit (stays open)");
		} finally {
			h.restore();
		}
	});

	void it("auto-exits after /auto-exit re-arm is consumed by an already-queued steer", async () => {
		// Reproduces the exact frame: operator steers during a run (auto-exit
		// disabled), re-arms /auto-exit mid-stream, the queued steer drains as the
		// next user input, and the following normal completion must auto-exit.
		const h = buildAutoExitHarness({ interactive: true });
		const autoExitCommand = h.recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(turnStartEvent(0), h.ctx());
			// Operator steer disables auto-exit and notifies.
			h.emit(inputEvent("steer"), h.ctx());
			assert.equal(h.disabledNotifies().length, 1);
			// Operator re-arms /auto-exit mid-stream.
			await autoExitCommand.handler("", commandContext());
			// The queued steer drains as the next input, consuming the one-shot
			// re-arm. Pi fires agent_start for the new run before the input, and the
			// model turn then begins with turn_start.
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(turnStartEvent(1), h.ctx());
			// The new turn completes normally: the re-arm must now actually fire.
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			await sleep(0);
			assert.equal(h.sidecarExists(), true, "re-armed auto-exit must engage after the consumed-steer completion");
			assert.equal(h.shutdowns(), 1, "re-armed auto-exit must shut the child down");
		} finally {
			h.restore();
		}
	});

	void it("auto-exits after /auto-exit re-arm when the queued input never starts a tool turn", async () => {
		// The answer to a steer can complete with no tool calls, so no turn_start
		// fires for it. The in-flight steer was sent before the re-arm, so it must
		// not hold; the first clean completion after the re-arm auto-exits.
		const h = buildAutoExitHarness({ interactive: true });
		const autoExitCommand = h.recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(turnStartEvent(0), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			await autoExitCommand.handler("", commandContext());
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			// No turn_start: the answer completes without tools.
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.sidecarExists(), true, "re-armed auto-exit engages on the first clean completion");
		} finally {
			h.restore();
		}
	});

	void it("auto-exit re-arm works for every input path", async () => {
		// Matrix: steer, follow-up, idle prompt, and mixed sequences. Each path
		// must disable auto-exit on the input, then re-arm must restore it.
		const cases = [
			{ name: "steer then re-arm", inputs: [{ streamingBehavior: "steer" as const }] },
			{ name: "follow-up then re-arm", inputs: [{ streamingBehavior: "followUp" as const }] },
			{ name: "idle prompt then re-arm", inputs: [{ source: "interactive" as const }] },
			{
				name: "steer then follow-up then re-arm",
				inputs: [{ streamingBehavior: "steer" as const }, { streamingBehavior: "followUp" as const }],
			},
		];

		const run = async (c: (typeof cases)[number]) => {
			const h = buildAutoExitHarness({ interactive: true });
			const autoExitCommand = h.recorder.commands.get("auto-exit");
			assert.ok(autoExitCommand);

			try {
				h.emit(agentStartEvent(), h.ctx());

				for (const input of c.inputs) {
					fireOperatorInput(h, input);
				}

				assert.equal(h.disabledNotifies().length, 1, `${c.name}: input must disable auto-exit`);
				await autoExitCommand.handler("", commandContext());
				h.emit(agentStartEvent(), h.ctx());
				h.emit(turnStartEvent(0), h.ctx());
				h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
				h.emit({ type: "agent_settled", aborted: false }, h.ctx());
				assert.equal(h.sidecarExists(), true, `${c.name}: re-arm must auto-exit`);
			} finally {
				h.restore();
			}
		};

		// Cases share process env, so they run one after another.
		await cases.reduce((previous, c) => previous.then(() => run(c)), Promise.resolve());
	});

	void it("auto-exit re-arm survives multiple queued inputs before completion", async () => {
		// Two steers queued before re-arm: both must be ignored once, re-arm survives.
		const h = buildAutoExitHarness({ interactive: true });
		const autoExitCommand = h.recorder.commands.get("auto-exit");
		assert.ok(autoExitCommand);

		try {
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			assert.equal(h.disabledNotifies().length, 1);
			await autoExitCommand.handler("", commandContext());
			h.emit(agentStartEvent(), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(inputEvent("steer"), h.ctx());
			h.emit(turnStartEvent(0), h.ctx());
			h.emit(agentEndEvent([assistantMessage("stop")]), h.ctx());
			h.emit({ type: "agent_settled", aborted: false }, h.ctx());
			assert.equal(h.sidecarExists(), true, "re-arm must survive multiple queued inputs");
		} finally {
			h.restore();
		}
	});
});
