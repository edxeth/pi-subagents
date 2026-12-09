export const MESSAGE_BODY_LIMIT_BYTES = 2048;

export function bodySizeRefusal(body: string) {
	const bytes = Buffer.byteLength(body, "utf8");

	if (bytes <= MESSAGE_BODY_LIMIT_BYTES) return undefined;

	return `the message is ${bytes} bytes; the limit is ${MESSAGE_BODY_LIMIT_BYTES} bytes (2 KiB)`;
}
