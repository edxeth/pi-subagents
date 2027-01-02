import { type ExtensionAPI, type ExtensionContext, highlightCode } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { findJob, stopJob, subscribeJobOutput, subscribeJobs } from "../background-jobs.ts";
import { subscribeForegroundCalls } from "../../child-state/foreground-bash-calls.ts";
import { hideJobPanel, JOBS_COMMAND, openJobStopWith } from "./job-widget.ts";
import { letterSender } from "../../messaging/letter-sender-bridge.ts";
import { parentMessageSink } from "../../messaging/parent-delivery.ts";
import { shownTitle } from "../../text/job-title.ts";
import { moveForegroundRow } from "./foreground-move-route.ts";
import {
	type JobLetterSend,
	OPERATOR_MESSAGE_DETAILS,
	OPERATOR_MESSAGE_TYPE,
	sendJobMessage,
} from "./job-message-route.ts";
import type { JobsData, JobsScheduler } from "./jobs-data.ts";
import { JobsOverlay } from "./jobs-overlay.ts";
import { inlinePlain, multilinePlain } from "../../text/plain-text.ts";
import { jobLog, memberJobs, ownJobs } from "./jobs-source.ts";
import { registerActionShortcuts } from "../../keybindings/extension-keybindings.ts";
import { canStop, jobGroups, type ReadMemberStates } from "./jobs-tree.ts";

// WARNING: the overlay reaches the letter sender only through the bridge's slot (src/messaging/letter-sender-bridge.ts), read at each send.
export function jobsData(pi: ExtensionAPI, ctx: ExtensionContext, readMemberStates: ReadMemberStates) {
	const sink = parentMessageSink(pi);

	const letters = () => {
		const send = letterSender();

		if (send === undefined) return undefined;

		return ((letter, signal) => send(ctx, letter, signal)) satisfies JobLetterSend;
	};

	return {
		own: ownJobs,
		members: () => memberJobs(readMemberStates(process.env, ctx.sessionManager.getSessionFile() ?? undefined)),
		log: jobLog,
		stop: (job, reason) => {
			if (job.owner.kind !== "own" || findJob(job.id)?.state !== "running") return "ended";
			stopJob(job.id, reason);

			return "stopping";
		},
		send: (job, text, evidence, signal) =>
			sendJobMessage(job, text, evidence, { sink, letters: letters(), now: Date.now(), signal }),
		move: (job, note, signal) => moveForegroundRow(job, note, { letters: letters(), sink, signal }),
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

function registerOperatorMessageRenderer(pi: ExtensionAPI) {
	pi.registerMessageRenderer(OPERATOR_MESSAGE_TYPE, (message, _options, theme) => {
		const details = Value.Check(OPERATOR_MESSAGE_DETAILS, message.details) ? message.details : undefined;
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

export function registerJobsView(pi: ExtensionAPI, readMemberStates: ReadMemberStates) {
	const mount: OverlayMount = { active: undefined };
	let opening = false;

	registerOperatorMessageRenderer(pi);

	async function open(ctx: ExtensionContext, stopId?: string) {
		if (mount.active || opening) return;
		const data = jobsData(pi, ctx, readMemberStates);

		if (jobGroups(data.own(), data.members()).length === 0) {
			ctx.ui.notify("No background jobs.", "info");

			return;
		}

		if (stopId !== undefined && !data.own().some((job) => job.id === stopId && canStop(job))) {
			ctx.ui.notify(`${stopId} already ended or is stopping.`, "info");

			return;
		}

		opening = true;
		const showPanel = hideJobPanel();

		try {
			await ctx.ui.custom<null>((tui, theme, _keybindings, done) => {
				const overlay = new JobsOverlay(data, {
					tui,
					theme,
					highlight: highlightCode,
					schedule: UNREF_TIMERS,
					done: (notice) => {
						done(null);

						if (notice !== undefined) ctx.ui.notify(`${stopId}: ${notice}`, "info");
					},
				});

				mount.active = overlay;

				if (stopId !== undefined) overlay.openOnlyStop(stopId);

				return overlay;
			});
		} finally {
			unmount(mount)?.close();
			opening = false;
			showPanel();
		}
	}

	openJobStopWith((ctx, id) => void open(ctx, id));

	pi.registerCommand(JOBS_COMMAND, {
		description: "Show the background jobs of this session and its subagents",
		handler: async (_args, ctx) => open(ctx),
	});

	registerActionShortcuts(pi, "jobs.list.toggle", {
		description: "Toggle the background jobs view",
		handler: async (ctx) => {
			if (mount.active) mount.active.close();
			else await open(ctx);
		},
	});

	pi.on("session_shutdown", async () => {
		unmount(mount)?.close();
	});
}
