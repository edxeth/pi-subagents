import { rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import * as fc from "fast-check";
import { followLauncher, forgetLauncherLink, openLauncherLink } from "../../../process/launcher-link.ts";
import type { PollResult } from "../../../mux/poll.ts";
import { type SubagentExitRecord, writeSubagentExitSidecar } from "../../../session/exit-sidecar.ts";
import {
	assert,
	createSessionFile,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
} from "../../../../test/support/index.ts";
import { waitForInteractiveExit } from "../interactive-exit-wait.ts";

const DIED = "Interactive child process exited without a completion signal.";

const EXIT_RESULTS = {
	done: { reason: "done", exitCode: 0 },
	error: { reason: "error", exitCode: 1, errorMessage: "e" },
	ping: { reason: "ping", exitCode: 0, ping: { name: "c", message: "m" } },
} satisfies Record<string, PollResult>;

const EXIT_PAYLOADS = {
	done: { type: "done" },
	error: { type: "error", errorMessage: "e" },
	ping: { type: "ping", name: "c", message: "m" },
} as const satisfies Record<string, SubagentExitRecord>;

const exitCode = fc.integer({ min: 0, max: 255 });

const fileEvent = fc.oneof(
	fc.record({
		kind: fc.constant("exit" as const),
		type: fc.constantFrom("done" as const, "error" as const, "ping" as const),
	}),
	fc.record({ kind: fc.constant("sentinel" as const), code: exitCode }),
);

const linkEvent = fc.oneof(
	fc.record({ kind: fc.constant("linkExit" as const), code: exitCode }),
	fc.constant({ kind: "linkDie" as const }),
);

const fallbackEvent = fc.oneof(
	fc.record({ kind: fc.constant("screen" as const), code: exitCode }),
	fc.constant({ kind: "pidGone" as const }),
);

const scenario = fc.oneof(
	fc.record({
		linked: fc.constant(true),
		before: fc.array(fileEvent, { maxLength: 2 }),
		after: fc.array(fc.array(fc.oneof(fileEvent, linkEvent), { minLength: 1, maxLength: 3 }), { maxLength: 3 }),
		last: linkEvent,
	}),
	fc.record({
		linked: fc.constant(false),
		before: fc.array(fileEvent, { maxLength: 2 }),
		after: fc.array(fc.array(fc.oneof(fileEvent, fallbackEvent), { minLength: 1, maxLength: 3 }), { maxLength: 3 }),
		last: fallbackEvent,
	}),
);

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

type Event = Scenario["after"][number][number];

interface Sources {
	exit?: PollResult;
	sentinel?: PollResult;
	launcher?: PollResult;
	fallback?: PollResult;
}

function record(sources: Sources, event: Event) {
	if (event.kind === "exit") sources.exit ??= EXIT_RESULTS[event.type];

	if (event.kind === "sentinel") sources.sentinel = { reason: "sentinel", exitCode: event.code };

	if (event.kind === "linkExit") sources.launcher ??= { reason: "sentinel", exitCode: event.code };

	if (event.kind === "linkDie") sources.launcher ??= { reason: "error", exitCode: 1, errorMessage: DIED };

	if (event.kind === "screen") sources.fallback ??= { reason: "sentinel", exitCode: event.code };

	if (event.kind === "pidGone") sources.fallback ??= { reason: "error", exitCode: 1, errorMessage: DIED };
}

function best(sources: Sources, linked: boolean) {
	if (sources.exit) return sources.exit;

	if (linked && !sources.launcher) return undefined;

	return sources.sentinel ?? sources.launcher ?? sources.fallback;
}

async function linkLauncher(token: string) {
	const link = openLauncherLink(token);
	assert.ok(link);
	const socket = connect(link.socketPath);
	socket.write(`${token}\n`);

	await new Promise<void>((resolve) => {
		const follow = followLauncher(token, (state) => {
			if (state.kind !== "linked") return;
			follow?.stop();
			resolve();
		});
	});

	return socket;
}

async function runScenario(run: Scenario) {
	const dir = createTestDir();
	const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
	const doneSentinelFile = join(dir, "done.txt");
	const socket: Socket | undefined = run.linked ? await linkLauncher(doneSentinelFile) : undefined;
	const sources: Sources = {};
	const allowed: PollResult[] = [];
	let answerFallback: ((result: PollResult) => void) | undefined;
	let fallbackTick: ((elapsed: number) => void) | undefined;
	let ticks = 0;
	let settled = false;
	let exitWrittenAfterSettling = false;

	const apply = (event: Event) => {
		if (settled && event.kind === "exit") exitWrittenAfterSettling = true;

		if (event.kind === "exit") writeSubagentExitSidecar(sessionFile, EXIT_PAYLOADS[event.type]);
		else if (event.kind === "sentinel") writeFileSync(doneSentinelFile, `__SUBAGENT_DONE_${event.code}__\n`);
		else if (event.kind === "linkExit" && sources.launcher === undefined) socket?.end(`exit ${event.code}\n`);
		else if (event.kind === "linkDie" && sources.launcher === undefined) socket?.destroy();
		else if (event.kind === "screen" || event.kind === "pidGone")
			answerFallback?.(
				event.kind === "screen"
					? { reason: "sentinel", exitCode: event.code }
					: { reason: "error", exitCode: 1, errorMessage: DIED },
			);

		record(sources, event);
		const now = best(sources, run.linked);

		if (now) allowed.push(now);
	};

	try {
		for (const event of run.before) apply(event);

		const waiting = waitForInteractiveExit("t1", new AbortController().signal, {
			sessionFile,
			doneSentinelFile,
			linkGraceMs: 600_000,
			onTick: () => {
				ticks += 1;
			},
			pollForExit: (_surface, _signal, options) =>
				new Promise<PollResult>((resolve) => {
					answerFallback = resolve;
					fallbackTick = options.onTick;
				}),
		});

		void waiting.finally(() => {
			settled = true;
		});

		for (const burst of [...run.after, [run.last]]) {
			// oxlint-disable-next-line no-await-in-loop -- lets the watch see each burst before the next one; events within a burst race each other.
			await new Promise((resolve) => setImmediate(resolve));

			for (const event of burst) apply(event);
		}

		const result = await waiting;
		fallbackTick?.(1);

		assert.ok(
			allowed.some((outcome) => JSON.stringify(outcome) === JSON.stringify(result)),
			`${JSON.stringify(result)} was never the highest-ranked outcome present: ${JSON.stringify(allowed)}`,
		);
		assert.equal(ticks, 0, "no tick reached the clock after the wait settled");

		if (
			!exitWrittenAfterSettling &&
			Object.values(EXIT_RESULTS).some((outcome) => JSON.stringify(outcome) === JSON.stringify(result))
		) {
			assert.equal(existsSync(`${sessionFile}.exit`), false, "the exit record the wait settled on is consumed");
		}
	} finally {
		socket?.destroy();
		forgetLauncherLink(doneSentinelFile);
		rmSync(dir, { recursive: true, force: true });
	}
}

void describe("interactive exit wait under any event order", () => {
	void it("settles once, on the highest-ranked outcome present at some point: exit record, done marker, launcher, then screen", async () => {
		await fc.assert(fc.asyncProperty(scenario, runScenario));
	});
});
