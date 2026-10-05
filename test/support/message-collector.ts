import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SendMessage = ExtensionAPI["sendMessage"];

/** One `sendMessage` call exactly as the extension made it. `details` stays `unknown`, as in the SDK contract. */
export interface SentCustomMessage {
	message: Parameters<SendMessage>[0];
	options: Parameters<SendMessage>[1];
}

/** An `ExtensionAPI` sender that records each custom message instead of delivering it. */
export interface SendMessageCollector {
	pi: Pick<ExtensionAPI, "sendMessage">;
	sent: SentCustomMessage[];
}

export function createSendMessageCollector(): SendMessageCollector {
	const sent: SentCustomMessage[] = [];

	return {
		sent,
		pi: {
			sendMessage(message, options) {
				sent.push({ message, options });
			},
		},
	};
}
