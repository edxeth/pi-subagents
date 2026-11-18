import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { REPORT_DETAILS_SCHEMA, type ReportDetails } from "./report-details.ts";

type SendMessageFn = ExtensionAPI["sendMessage"];

type SendOptions = Parameters<SendMessageFn>[1];

interface ParentMessage {
	customType: string;
	display: boolean;
	content: string;
	details: ReportDetails;
	options: SendOptions;
}

const MESSAGE_SCHEMA = Type.Object({
	customType: Type.String(),
	display: Type.Boolean(),
	content: Type.String(),
	details: Type.Optional(REPORT_DETAILS_SCHEMA),
});

interface RecordingParent {
	pi: Pick<ExtensionAPI, "sendMessage">;
	sent: ParentMessage[];
}

export function recordingParent() {
	const sent: ParentMessage[] = [];

	const sendMessage: SendMessageFn = (message, options) => {
		if (!Value.Check(MESSAGE_SCHEMA, message)) throw new Error("The runtime sent a malformed parent message.");
		sent.push({
			customType: message.customType,
			display: message.display,
			content: message.content,
			details: message.details ?? {},
			options,
		});
	};

	const built: RecordingParent = { pi: { sendMessage }, sent };

	return built;
}
