import { readFileSync } from "node:fs";

/**
 * The send is async in Pi; poll our own transcript until the deliveryId entry
 * lands, then the receipt may be written. Bounded so a never-flushed
 * transcript cannot hang the adopter.
 */
export async function confirmDeliveryInTranscript(sessionFile: string, deliveryId: string): Promise<boolean> {
	const deadline = Date.now() + 5_000;

	while (Date.now() < deadline) {
		try {
			if (readFileSync(sessionFile, "utf8").includes(deliveryId)) return true;
		} catch {
			// not flushed yet
		}

		// oxlint-disable-next-line no-await-in-loop -- poll: each read must follow the previous delay so the 5s deadline bounds the wait.
		await new Promise((resolve) => setTimeout(resolve, 150));
	}

	return false;
}
