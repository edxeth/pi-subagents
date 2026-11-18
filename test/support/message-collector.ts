import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SendMessage = ExtensionAPI["sendMessage"];

interface SentCustomMessage {
	message: Parameters<SendMessage>[0];
	options: Parameters<SendMessage>[1];
}

interface SendMessageCollector {
	pi: Pick<ExtensionAPI, "sendMessage">;
	sent: SentCustomMessage[];
}

export function createSendMessageCollector() {
	const sent: SentCustomMessage[] = [];

	const collector: SendMessageCollector = {
		sent,
		pi: {
			sendMessage(message, options) {
				sent.push({ message, options });
			},
		},
	};

	return collector;
}
