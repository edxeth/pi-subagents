const ATTEMPTS = 20;

// WARNING: only for a pattern that is not slow: the search skips a piece after 50 ms of real time, which a busy machine can use up on any piece. A pattern that is slow by itself skips on every attempt and throws here.
export async function searchedWhole<T>(search: () => Promise<T>, skippedPiece: (outcome: T) => boolean) {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		// oxlint-disable-next-line no-await-in-loop -- one attempt after the other: a repeat runs only when the one before skipped a piece
		const outcome = await search();

		if (!skippedPiece(outcome)) return outcome;
	}

	throw new Error(`the search skipped a piece as too slow in each of ${ATTEMPTS} attempts`);
}
