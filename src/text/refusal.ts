const LEAD = "Refused: ";

// WARNING: what the model reads when a call did nothing. The type keeps the lead on every refusal, so a caller with its own words takes the reason from refusalReason and never searches the text.
export type Refusal = `${typeof LEAD}${string}`;

export function refused(reason: string) {
	return `${LEAD}${reason}` satisfies Refusal;
}

export function refusalReason(refusal: Refusal) {
	return refusal.slice(LEAD.length);
}
