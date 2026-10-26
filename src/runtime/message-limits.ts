/**
 * Size limits of tree messages (ADR 0006, "Budgets"): refuse, never truncate.
 * The sender refuses a larger body before it writes a letter, and the receiver
 * drops a larger letter at intake. Ticket 06 adds the per-task budgets here.
 */

/** The body cap in UTF-8 bytes: 2 KiB. */
const MESSAGE_BODY_LIMIT_BYTES = 2048;

/** Why a body is too large, or undefined when it fits. */
export function bodySizeRefusal(body: string): string | undefined {
	const bytes = Buffer.byteLength(body, "utf8");

	if (bytes <= MESSAGE_BODY_LIMIT_BYTES) return undefined;

	return `the message is ${bytes} bytes; the limit is ${MESSAGE_BODY_LIMIT_BYTES} bytes (2 KiB)`;
}
