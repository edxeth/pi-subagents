/**
 * Size limits of one tree message (ADR 0006, "Flow control"): refuse, never
 * truncate. The sender refuses a larger body before it writes a letter, and
 * the receiver drops a larger letter at intake. Nothing here counts messages
 * over time: the delivery window (`delivery-window.ts`) and the sender's
 * in-flight limit (`in-flight-letters.ts`) pace them instead.
 */

/** The body cap in UTF-8 bytes: 2 KiB. */
const MESSAGE_BODY_LIMIT_BYTES = 2048;

/** The cap on everything the receiver's runtime writes around the body, in UTF-8 bytes. */
const ENVELOPE_LIMIT_BYTES = 512;

/** Why a body is too large, or undefined when it fits. */
export function bodySizeRefusal(body: string): string | undefined {
	const bytes = Buffer.byteLength(body, "utf8");

	if (bytes <= MESSAGE_BODY_LIMIT_BYTES) return undefined;

	return `the message is ${bytes} bytes; the limit is ${MESSAGE_BODY_LIMIT_BYTES} bytes (2 KiB)`;
}

/**
 * Why a rendered envelope is too large without its body, or undefined when it
 * fits. The sender's name, agent, folder and reply id all count; the body
 * never does, and it is never cut.
 */
export function envelopeSizeRefusal(envelope: string, body: string): string | undefined {
	const bytes = Buffer.byteLength(envelope, "utf8") - Buffer.byteLength(body, "utf8");

	if (bytes <= ENVELOPE_LIMIT_BYTES) return undefined;

	return `the envelope without the body is ${bytes} bytes; the limit is ${ENVELOPE_LIMIT_BYTES} bytes`;
}
