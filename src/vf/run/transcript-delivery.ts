import { readFileSync } from "node:fs";

export async function confirmDeliveryInTranscript(sessionFile: string, deliveryId: string) {
	const deadline = Date.now() + 5_000;

	while (Date.now() < deadline) {
		try {
			if (readFileSync(sessionFile, "utf8").includes(deliveryId)) return true;
		} catch {}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous delay so the 5s deadline bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 150));
	}

	return false;
}
