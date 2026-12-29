import { encodeProgressStamp, writeSubagentProgressSidecar } from "../session/progress-sidecar.ts";

const PROGRESS_WRITE_INTERVAL_MS = 1000;

export interface SignOfLife {
	activity(): void;
	sign(): void;
}

// WARNING: the parent stops an idle child on the age of this stamp alone (ADR 0012), so whatever restarts the child's idle clock writes one too; without that a long stream or a printing command reads as a frozen child.
export function createSignOfLife(sessionFile: string, now: () => number, withheld: () => boolean) {
	let written = 0;
	let lastWriteAt = Number.NEGATIVE_INFINITY;

	const sign = () => {
		written += 1;
		lastWriteAt = now();
		writeSubagentProgressSidecar(sessionFile, encodeProgressStamp(written, lastWriteAt));
	};

	return {
		activity() {
			if (!withheld() && now() - lastWriteAt >= PROGRESS_WRITE_INTERVAL_MS) sign();
		},
		sign,
	} satisfies SignOfLife;
}
