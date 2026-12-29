import { type ExtensionAPI, highlightCode } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { streakSign } from "../child-state/child-attention.ts";
import {
	expandableLines,
	getContentText,
	pendingBox,
	subagentHeader,
	type ThemeLike,
} from "../messaging/tool/message-box.ts";
import { untrustedText } from "../text/plain-text.ts";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "./alert-message.ts";
import { formatElapsed } from "../text/elapsed-format.ts";
import { formatAlertSilence } from "./idle-alerts.ts";
import type { OwnJobsAlertDetails } from "./own-job-alerts.ts";
import type { ParkedAlertDetails } from "./parked-child-alerts.ts";
import { jobCount } from "./parked-job-facts.ts";
import type { StreakAlertDetails } from "./repeated-call-alerts.ts";
import { recordedCallText } from "../child-run/recorded-call-text.ts";
import type { SilentCallAlertDetails } from "./silent-call-alerts.ts";
import type { SignOfLifeAlertDetails } from "./sign-of-life-alerts.ts";

const STREAK_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Union([Type.Literal("same-result"), Type.Literal("same-failure")]),
	tool: Type.String(),
	count: Type.Number(),
});

const IDLE_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Literal("idle"),
	tool: Type.String(),
	args: Type.String(),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
});

const PARKED_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Literal("parked"),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
	jobIds: Type.Array(Type.String()),
});

const OWN_JOBS_ALERT_DETAILS_SCHEMA = Type.Object({
	reason: Type.Literal("own-jobs"),
	silenceMs: Type.Number(),
	thresholdMs: Type.Number(),
	jobIds: Type.Array(Type.String()),
});

const SIGN_OF_LIFE_ALERT_DETAILS_SCHEMA = Type.Object({
	name: Type.String(),
	agent: Type.Optional(Type.String()),
	reason: Type.Literal("no-sign-of-life"),
	silenceMs: Type.Number(),
	stopsInMs: Type.Number(),
});

const STREAK_PREVIEW_LINES = 1;

const SILENCE_PREVIEW_LINES = 0;

type Highlight = (code: string, language: string) => string[];

function alertHeader(theme: ThemeLike, name: string, agent: string | undefined, what: string) {
	return subagentHeader(theme, theme.fg("warning", "!"), untrustedText(name), agent && untrustedText(agent), what);
}

function silentCallLines(
	details: Pick<SilentCallAlertDetails, "name" | "agent" | "tool" | "args" | "silenceMs" | "thresholdMs">,
	theme: ThemeLike,
	highlight: Highlight,
) {
	const silence = formatAlertSilence(details.silenceMs, details.thresholdMs);
	const { text, language } = recordedCallText(details.args);
	const line = untrustedText(text.split("\n").find((each) => each.trim() !== "") ?? "");
	const code = language ? (highlight(line, language)[0] ?? line) : theme.fg("muted", line);

	return [
		alertHeader(theme, details.name, details.agent, `no activity ${silence}`),
		`${theme.fg("toolTitle", untrustedText(details.tool))}  ${code}`,
	];
}

function parkedLine(
	name: string,
	agent: string | undefined,
	details: Pick<ParkedAlertDetails | OwnJobsAlertDetails, "silenceMs" | "thresholdMs" | "jobIds">,
	theme: ThemeLike,
) {
	const parked = formatAlertSilence(details.silenceMs, details.thresholdMs);

	return alertHeader(theme, name, agent, `parked ${parked}, waiting for ${jobCount(details.jobIds.length)}`);
}

function signOfLifeLine(
	{ name, agent, silenceMs, stopsInMs }: Pick<SignOfLifeAlertDetails, "name" | "agent" | "silenceMs" | "stopsInMs">,
	theme: ThemeLike,
) {
	const silence = formatElapsed(silenceMs / 1000);

	return alertHeader(theme, name, agent, `no sign of life ${silence}, stops in ${formatElapsed(stopsInMs / 1000)}`);
}

function streakLine(
	{ name, agent, reason, tool, count }: Pick<StreakAlertDetails, "name" | "agent" | "reason" | "tool" | "count">,
	theme: ThemeLike,
) {
	const sign = streakSign({ kind: reason, name: tool, count });

	return subagentHeader(theme, theme.fg("warning", "!"), name, agent, `needs attention: ${sign}`);
}

export function registerAlertRenderer(pi: ExtensionAPI, highlight: Highlight = highlightCode) {
	pi.registerMessageRenderer(ATTENTION_ALERT_MESSAGE_TYPE, (message, options, theme) => {
		const { details } = message;

		const silenceBox = (header: () => string[]) =>
			pendingBox(options, theme, () => [
				...header(),
				...expandableLines(untrustedText(getContentText(message.content)), options, theme, SILENCE_PREVIEW_LINES),
			]);

		if (Value.Check(IDLE_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => silentCallLines(details, theme, highlight));
		}

		if (Value.Check(PARKED_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => [parkedLine(details.name, details.agent, details, theme)]);
		}

		if (Value.Check(SIGN_OF_LIFE_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => [signOfLifeLine(details, theme)]);
		}

		if (Value.Check(OWN_JOBS_ALERT_DETAILS_SCHEMA, details)) {
			return silenceBox(() => [parkedLine("Your background jobs", undefined, details, theme)]);
		}

		if (!Value.Check(STREAK_ALERT_DETAILS_SCHEMA, details)) return undefined;

		return pendingBox(options, theme, () => [
			streakLine(details, theme),
			...expandableLines(getContentText(message.content), options, theme, STREAK_PREVIEW_LINES),
		]);
	});
}
