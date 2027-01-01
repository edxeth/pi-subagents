import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readJsonString } from "../../session/session-json.ts";
import { type Highlight, registerCommandCard } from "../command-card-render.ts";
import { LIMIT_MESSAGE_TYPE, type LimitMessageDetails } from "./limit-message.ts";

const TITLES: Record<LimitMessageDetails["limit"], string> = {
	idle: "Idle limit",
	warning: "Time limit",
	report: "Report phase",
};

function titleOf(limit: string | undefined) {
	return limit === "warning" || limit === "report" ? TITLES[limit] : TITLES.idle;
}

// WARNING: loads pi-tui, so a child imports this module only when such a message is due or already in its session (src/child/limits/child-limits.ts).
export function registerLimitMessageRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">, highlight?: Highlight) {
	registerCommandCard(pi, LIMIT_MESSAGE_TYPE, (details) => titleOf(readJsonString(details.limit)), highlight);
}
