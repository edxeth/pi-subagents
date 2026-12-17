import { type ExtensionAPI, type ExtensionContext, highlightCode } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { findJob, stopJob, subscribeJobOutput, subscribeJobs } from "../../runtime/background-jobs.ts";
import { subscribeForegroundCalls } from "../../runtime/foreground-bash-calls.ts";
import { hideJobPanel } from "../../runtime/job-widget.ts";
import { type CheckedLetter, letterSender } from "../../runtime/letter-sender-bridge.ts";
import { parentMessageSink } from "../../runtime/parent-delivery.ts";
import { shownTitle } from "../job-title.ts";
import { moveForegroundRow } from "./foreground-move-route.ts";
import { OPERATOR_MESSAGE_TYPE, sendJobMessage } from "./job-message-route.ts";
import type { JobsData, JobsScheduler } from "./jobs-data.ts";
import { JobsOverlay } from "./jobs-overlay.ts";
import { inlinePlain, multilinePlain } from "./jobs-plain-text.ts";
import { jobLog, memberJobs, ownJobs } from "./jobs-source.ts";
import { keysOf } from "../../runtime/extension-keybindings.ts";
import { jobGroups } from "./jobs-tree.ts";

// WARNING: the overlay reaches the letter sender only through the bridge's slot (src/runtime/letter-sender-bridge.ts), read at each send.
export function jobsData(pi: ExtensionAPI, ctx: ExtensionContext) {
	const sink = parentMessageSink(pi);

	return {
		own: ownJobs,
		members: () => memberJobs(process.env, ctx.sessionManager.getSessionFile() ?? undefined),
		log: jobLog,
		stop: (job, reason) => {
			if (job.owner.kind !== "own" || findJob(job.id)?.state !== "running") return "ended";
			stopJob(job.id, reason);

			return "stopping";
		},
		send: (job, text, evidence, signal) =>
			sendJobMessage(job, text, evidence, { ctx, sink, letters: letterSender(), now: Date.now(), signal }),
		move: (job, note, signal) => {
			const send = letterSender();

			const letters =
				send === undefined ? undefined : (letter: CheckedLetter, at?: AbortSignal) => send(ctx, letter, at);

			return moveForegroundRow(job, note, { letters, sink, signal });
		},
		subscribe: (signals) => {
			const stopJobs = subscribeJobs(signals.jobs);
			const stopOutput = subscribeJobOutput(signals.output);
			const stopCalls = subscribeForegroundCalls(signals.jobs);

			return () => {
				stopJobs();
				stopOutput();
				stopCalls();
			};
		},
		now: () => Date.now(),
	} satisfies JobsData;
}

// WARNING: the overlay's timers are unref'd: they never keep a `pi -p` process alive.
const UNREF_TIMERS: JobsScheduler = {
	every: (ms, run) => {
		const timer = setInterval(run, ms);

		timer.unref();

		return () => clearInterval(timer);
	},
	after: (ms, run) => {
		const timer = setTimeout(run, ms);

		timer.unref();

		return () => clearTimeout(timer);
	},
};

const OPERATOR_MESSAGE = Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), text: Type.String() });

function registerOperatorMessageRenderer(pi: ExtensionAPI) {
	pi.registerMessageRenderer(OPERATOR_MESSAGE_TYPE, (message, _options, theme) => {
		const details = Value.Check(OPERATOR_MESSAGE, message.details) ? message.details : undefined;
		const id = details === undefined ? "a job" : inlinePlain(details.id);
		const title = details?.title === undefined ? "" : ` ${shownTitle(details.title)}`;
		const text = details === undefined ? "" : multilinePlain(details.text);

		return new Text(`${theme.fg("accent", "you")}${theme.fg("dim", `, about ${id}${title}`)}\n${text}`, 1, 1);
	});
}

interface OverlayMount {
	active: JobsOverlay | undefined;
}

function unmount(mount: OverlayMount) {
	const overlay = mount.active;

	mount.active = undefined;

	return overlay;
}

export function registerJobsView(pi: ExtensionAPI) {
	const mount: OverlayMount = { active: undefined };
	let opening = false;

	registerOperatorMessageRenderer(pi);

	async function open(ctx: ExtensionContext) {
		if (mount.active || opening) return;
		const data = jobsData(pi, ctx);

		if (jobGroups(data.own(), data.members()).length === 0) {
			ctx.ui.notify("No background jobs.", "info");

			return;
		}

		opening = true;
		const showPanel = hideJobPanel();

		try {
			await ctx.ui.custom<null>((tui, theme, _keybindings, done) => {
				mount.active = new JobsOverlay(data, {
					tui,
					theme,
					highlight: highlightCode,
					schedule: UNREF_TIMERS,
					done: () => done(null),
				});

				return mount.active;
			});
		} finally {
			unmount(mount)?.close();
			opening = false;
			showPanel();
		}
	}

	pi.registerCommand("jobs", {
		description: "Show the background jobs of this session and its subagents",
		handler: async (_args, ctx) => open(ctx),
	});

	for (const key of keysOf("jobs.list.toggle")) {
		pi.registerShortcut?.(key, {
			description: "Toggle the background jobs view",
			handler: async () => {
				if (mount.active) {
					mount.active.close();

					return;
				}

				pi.sendUserMessage("/jobs", { expandPromptTemplates: true });
			},
		});
	}

	pi.on("session_shutdown", async () => {
		unmount(mount)?.close();
	});
}
