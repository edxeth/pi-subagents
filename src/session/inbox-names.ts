export const CLAIMED_FOLDER = "claimed";

export const RECEIPTS_FOLDER = "receipts";

export const LETTER_ID_PREFIX = "m-";

export const LETTER_ID_BYTES = 4;

const LETTER_ID_PATTERN = `${LETTER_ID_PREFIX}[0-9a-f]{${LETTER_ID_BYTES * 2}}`;

const LETTER_ID = new RegExp(`^${LETTER_ID_PATTERN}$`);

const ORDER_TIME_DIGITS = 15;

const SEQUENCE_DIGITS = 12;

const LETTER_FILE_NAME = new RegExp(
	String.raw`^(\d{${ORDER_TIME_DIGITS}})-\d{${SEQUENCE_DIGITS}}-(${LETTER_ID_PATTERN})\.json$`,
);

const ACCEPTED_SUFFIX = ".accepted";

const RECEIPT_SUFFIXES = { letter: ".json", move: ".moved.json", interrupt: ".resumed.json" };

const TEMPORARY_FILE_NAME = /^\..+\.\d+\.tmp$/s;

const WITHDRAWN_FILE_NAME = /^\..+\.\d+\.withdrawn$/s;

export type InboxFolder = "inbox" | "claimed" | "receipts";

export function isLetterId(value: string) {
	return LETTER_ID.test(value);
}

export function letterFileName(orderTime: number, sequence: number, id: string) {
	return `${String(orderTime).padStart(ORDER_TIME_DIGITS, "0")}-${String(sequence).padStart(SEQUENCE_DIGITS, "0")}-${id}.json`;
}

export function readLetterFileName(name: string) {
	const [, orderTime, id] = LETTER_FILE_NAME.exec(name) ?? [];

	return id === undefined ? undefined : { orderTime: Number(orderTime), id };
}

// WARNING: this name must never read as a letter file name, or a listing takes the marker for a letter.
export function acceptedMarkerName(letterFile: string) {
	return `${letterFile}${ACCEPTED_SUFFIX}`;
}

export function receiptFileName(of: keyof typeof RECEIPT_SUFFIXES, id: string) {
	return `${id}${RECEIPT_SUFFIXES[of]}`;
}

function isReceiptFileName(name: string) {
	return Object.values(RECEIPT_SUFFIXES).some(
		(suffix) => name.endsWith(suffix) && isLetterId(name.slice(0, -suffix.length)),
	);
}

export function temporaryFileName(name: string) {
	return `.${name}.${process.pid}.tmp`;
}

export function withdrawnFileName(name: string) {
	return `.${name}.${process.pid}.withdrawn`;
}

// WARNING: accepts every file name the inbox writers create in each folder; the orphan sweep removes an inbox only when all its files match.
export function isInboxFileName(folder: InboxFolder, name: string) {
	if (folder === "receipts") return isReceiptFileName(name) || TEMPORARY_FILE_NAME.test(name);

	if (folder === "claimed") {
		return (
			readLetterFileName(name.endsWith(ACCEPTED_SUFFIX) ? name.slice(0, -ACCEPTED_SUFFIX.length) : name) !== undefined
		);
	}

	return readLetterFileName(name) !== undefined || TEMPORARY_FILE_NAME.test(name) || WITHDRAWN_FILE_NAME.test(name);
}
