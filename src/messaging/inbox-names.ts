export const LETTER_FILE_NAME = /^(\d{15})-\d{12}-(m-[0-9a-f]{8})\.json$/;

export const ACCEPTED_SUFFIX = ".accepted";

const RECEIPT_FILE_NAME = /^m-[0-9a-f]{8}(?:\.moved|\.resumed)?\.json$/;

const TEMPORARY_FILE_NAME = /^\..+\.\d+\.tmp$/s;

const WITHDRAWN_FILE_NAME = /^\..+\.\d+\.withdrawn$/s;

export type InboxFolder = "inbox" | "claimed" | "receipts";

// WARNING: lists every file name the inbox writers create in each folder; the orphan sweep removes an inbox only when all its files match.
export function isInboxFileName(folder: InboxFolder, name: string) {
	if (folder === "receipts") return RECEIPT_FILE_NAME.test(name) || TEMPORARY_FILE_NAME.test(name);

	if (folder === "claimed") {
		const letter = name.endsWith(ACCEPTED_SUFFIX) ? name.slice(0, -ACCEPTED_SUFFIX.length) : name;

		return LETTER_FILE_NAME.test(letter);
	}

	return LETTER_FILE_NAME.test(name) || TEMPORARY_FILE_NAME.test(name) || WITHDRAWN_FILE_NAME.test(name);
}
