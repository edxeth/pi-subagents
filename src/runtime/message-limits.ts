export const MESSAGE_BODY_LIMIT_BYTES = 2048;

const ENVELOPE_LIMIT_BYTES = 512;

export function bodySizeRefusal(body: string) {
	const bytes = Buffer.byteLength(body, "utf8");

	if (bytes <= MESSAGE_BODY_LIMIT_BYTES) return undefined;

	return `the message is ${bytes} bytes; the limit is ${MESSAGE_BODY_LIMIT_BYTES} bytes (2 KiB)`;
}

export function envelopeSizeRefusal(envelope: string, body: string) {
	const bytes = Buffer.byteLength(envelope, "utf8") - Buffer.byteLength(body, "utf8");

	if (bytes <= ENVELOPE_LIMIT_BYTES) return undefined;

	return `the envelope without the body is ${bytes} bytes; the limit is ${ENVELOPE_LIMIT_BYTES} bytes`;
}
