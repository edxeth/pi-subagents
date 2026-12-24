import { type KeyId, matchesKey } from "@earendil-works/pi-tui";

export function piMatchesKey(input: string, key: string) {
	// WARNING: SAFETY: matchesKey takes any string at run time (parseKeyId returns null for a string that is no key id, and matchesKey then answers false); the tests ask it about strings that may be no key id on purpose.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the oracle must see every string as written.
	return matchesKey(input, key as KeyId);
}
