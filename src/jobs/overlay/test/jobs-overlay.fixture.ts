import { FixtureTui } from "../../../../test/support/index.ts";
import { rendererTheme } from "../../../../test/support/theme.ts";
import { stripAnsi } from "../../../../test/support/overlay-harness.ts";
import type { OperatorStop } from "../../../types.ts";
import type { SendResult } from "../job-message-route.ts";
import type { MoveResult } from "../foreground-move-route.ts";
import type { JobsData, JobsSignals } from "../jobs-data.ts";
import { JobsOverlay } from "../jobs-overlay.ts";
import type { LogEvidence, LogSnapshot } from "../jobs-source.ts";
import { type JobOwner, jobKey, type ListedJob, type MemberJobs } from "../jobs-tree.ts";

export const NOW = 10_000_000;

export const KEYS = {
	up: "\u001b[A",
	down: "\u001b[B",
	enter: "\r",
	escape: "\u001b",
	tab: "\t",
	pageUp: "\u001b[5~",
	pageDown: "\u001b[6~",
	home: "\u001b[H",
	end: "\u001b[F",
	ctrlO: "\u000f",
	ctrlAltB: "\u001b\u0002",
};

const OWN: JobOwner = { kind: "own" };

export function owner(
	name: string,
	depth: number,
	via = name,
	options: { viaRunning?: boolean; lastKnown?: string } = {},
) {
	return {
		kind: "member",
		memberId: `m-${name}`,
		name,
		agent: "worker",
		depth,
		path: depth === 1 ? [name] : [via, name],
		address: depth === 1 ? `root/${name}` : `root/${via}/${name}`,
		sessionFile: `/sessions/${name}.jsonl`,
		via: { memberId: `m-${via}`, name: via, running: options.viaRunning ?? true },
		lastKnown: options.lastKnown,
		inbox: `/inboxes/${name}`,
	} satisfies JobOwner;
}

export function job(id: string, state: ListedJob["state"], at: number, jobOwner: JobOwner = OWN) {
	return {
		id,
		title: `Job ${id}`,
		command: `run ${id}`,
		state,
		startedAt: at,
		endedAt: state === "running" ? undefined : at + 1000,
		timeLimitMs: undefined,
		exitCode: state === "exited" ? 0 : undefined,
		signal: undefined,
		error: undefined,
		logPath: `/logs/${id}.log`,
		stoppedByOperator: false,
		stopping: false,
		plainStop: false,
		stateTail: undefined,
		owner: jobOwner,
	} satisfies ListedJob;
}

export function logOf(lines: readonly string[], options: { earlier?: boolean; from?: number } = {}) {
	const ends: number[] = [];
	let at = options.from ?? 0;

	for (const line of lines) {
		at += Buffer.byteLength(line) + 1;
		ends.push(at);
	}

	return {
		kind: "lines",
		lines: [...lines],
		ends,
		from: options.from ?? 0,
		size: at,
		earlier: options.earlier ?? false,
	} satisfies LogSnapshot;
}

interface PendingSend {
	job: ListedJob;
	text: string;
	evidence: LogEvidence;
	signal: AbortSignal;
	resolve: (result: SendResult) => void;
}

interface PendingMove {
	job: ListedJob;
	note: string;
	signal: AbortSignal;
	resolve: (result: MoveResult) => void;
}

interface Timer {
	at: number;
	every: number | undefined;
	run: () => void;
}

export interface HarnessOptions {
	columns?: number;
	rows?: number;
	own?: ListedJob[];
	members?: MemberJobs[];
	log?: (job: ListedJob) => LogSnapshot;
	stop?: (job: ListedJob, reason: OperatorStop | undefined) => "stopping" | "ended";
}

export function harness(options: HarnessOptions = {}) {
	const columns = options.columns ?? 60;
	const state = { own: options.own ?? [], members: options.members ?? [] };
	const reads: string[] = [];
	const stops: Array<{ id: string; reason: OperatorStop | undefined }> = [];
	const sends: PendingSend[] = [];
	const moves: PendingMove[] = [];
	const subscribers: JobsSignals[] = [];
	let unsubscribed = 0;
	const timers = new Map<number, Timer>();
	let clock = 0;
	let nextTimer = 0;
	let done = 0;
	const notices: string[] = [];

	const schedule = {
		every: (ms: number, run: () => void) => {
			const id = nextTimer++;

			timers.set(id, { at: clock + ms, every: ms, run });

			return () => {
				timers.delete(id);
			};
		},
		after: (ms: number, run: () => void) => {
			const id = nextTimer++;

			timers.set(id, { at: clock + ms, every: undefined, run });

			return () => {
				timers.delete(id);
			};
		},
	};

	const data = {
		own: () => state.own,
		members: () => state.members,
		log: (listed) => {
			reads.push(jobKey(listed));

			return options.log?.(listed) ?? logOf(["one", "two"]);
		},
		stop: (listed, reason) => {
			stops.push({ id: listed.id, reason });

			return options.stop?.(listed, reason) ?? "stopping";
		},
		send: (listed, text, evidence, signal) =>
			new Promise<SendResult>((resolve) => {
				sends.push({ job: listed, text, evidence, signal, resolve });
			}),
		move: (listed, note, signal) =>
			new Promise<MoveResult>((resolve) => {
				moves.push({ job: listed, note, signal, resolve });
			}),
		subscribe: (signals) => {
			subscribers.push(signals);

			return () => {
				unsubscribed++;
			};
		},
		now: () => NOW,
	} satisfies JobsData;

	const tui = new FixtureTui(columns, options.rows ?? 40);

	const overlay = new JobsOverlay(data, {
		tui,
		theme: rendererTheme(),
		highlight: (code) => code.split("\n"),
		schedule,
		done: (notice) => {
			done++;

			if (notice !== undefined) notices.push(notice);
		},
	});

	const advance = (ms: number) => {
		const target = clock + ms;

		for (;;) {
			const due = [...timers.entries()]
				.filter(([, timer]) => timer.at <= target)
				.toSorted((a, b) => a[1].at - b[1].at)[0];

			if (due === undefined) break;
			const [id, timer] = due;

			clock = timer.at;

			if (timer.every === undefined) timers.delete(id);
			else timer.at += timer.every;
			timer.run();
		}

		clock = target;
	};

	return {
		overlay,
		state,
		reads,
		stops,
		sends,
		moves,
		timers,
		tui,
		advance,
		signals: () => subscribers,
		unsubscribed: () => unsubscribed,
		doneCalls: () => done,
		notices,
		press: (...keys: string[]) => {
			for (const key of keys) overlay.handleInput(key);
		},
		type: (text: string) => {
			for (const char of text) overlay.handleInput(char);
		},
		lines: (width = columns) => overlay.render(width),
		text: (width = columns) => overlay.render(width).map(stripAnsi).join("\n"),
	};
}

const STYLE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function withoutStyles(text: string) {
	return text.replace(STYLE, "");
}

const DIRECTION_OR_SEPARATOR = /[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export function paste(text: string) {
	return `\u001b[200~${text}\u001b[201~`;
}

export function hasControlCharacters(text: string) {
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;

		if ((code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || DIRECTION_OR_SEPARATOR.test(char))
			return true;
	}

	return false;
}

export async function settled() {
	await new Promise((resolve) => setImmediate(resolve));
}
