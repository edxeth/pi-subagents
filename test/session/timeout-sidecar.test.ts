import { join } from "node:path";
import { describe, it } from "node:test";
import {
	clearSubagentTimeoutSidecar,
	readSubagentTimeoutSidecar,
	writeSubagentTimeoutSidecar,
} from "../../src/session/timeout-sidecar.ts";
import { assert, createTestDir, rmSync, writeFileSync } from "../support/index.ts";

/** Writes the sidecar text the parent would have written, byte for byte, next to a fresh session path. */
interface SidecarFixture {
	sessionFile: string;
	cleanup: () => void;
}

function sidecarFor(raw: string): SidecarFixture {
	const dir = createTestDir();
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(`${sessionFile}.timeout`, raw);

	return { sessionFile, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

void describe("timeout sidecar reader", () => {
	void it("keeps a blocking verdict and the idle budget when the wall-clock budget is invalid", () => {
		const { sessionFile, cleanup } = sidecarFor(
			JSON.stringify({
				kind: "timeout",
				blocksResume: true,
				budget: { timeoutSeconds: -1, idleTimeoutSeconds: 15 },
			}),
		);

		try {
			assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
				kind: "timeout",
				blocksResume: true,
				budget: { idleTimeoutSeconds: 15 },
			});
		} finally {
			cleanup();
		}
	});

	void it("keeps the wall-clock budget when the idle budget is invalid", () => {
		const { sessionFile, cleanup } = sidecarFor(
			JSON.stringify({
				kind: "idle-timeout",
				blocksResume: true,
				budget: { timeoutSeconds: 90, idleTimeoutSeconds: "15" },
			}),
		);

		try {
			assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
				kind: "idle-timeout",
				blocksResume: true,
				budget: { timeoutSeconds: 90 },
			});
		} finally {
			cleanup();
		}
	});

	void it("keeps the verdict and records no budget when every budget field is invalid", () => {
		for (const budget of [{ timeoutSeconds: 0, idleTimeoutSeconds: -5 }, "ten minutes", [30], null]) {
			const { sessionFile, cleanup } = sidecarFor(JSON.stringify({ kind: "timeout", blocksResume: true, budget }));

			try {
				assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), { kind: "timeout", blocksResume: true });
			} finally {
				cleanup();
			}
		}
	});

	void it("treats a record without the blocksResume flag as not blocking", () => {
		for (const flag of [{}, { blocksResume: "true" }, { blocksResume: 1 }, { blocksResume: false }]) {
			const { sessionFile, cleanup } = sidecarFor(JSON.stringify({ kind: "timeout", ...flag }));

			try {
				assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), { kind: "timeout", blocksResume: false });
			} finally {
				cleanup();
			}
		}
	});

	void it("returns no verdict for an unknown kind, malformed JSON or a non-object record", () => {
		for (const raw of [
			JSON.stringify({ kind: "killed", blocksResume: true }),
			JSON.stringify({ blocksResume: true }),
			"{not json",
			"null",
			"[]",
			'"timeout"',
		]) {
			const { sessionFile, cleanup } = sidecarFor(raw);

			try {
				assert.equal(readSubagentTimeoutSidecar(sessionFile), null, raw);
			} finally {
				cleanup();
			}
		}
	});

	void it("round-trips a written verdict and clears it", () => {
		const { sessionFile, cleanup } = sidecarFor("");

		try {
			const verdict = {
				kind: "idle-timeout",
				blocksResume: false,
				budget: { timeoutSeconds: 60, idleTimeoutSeconds: 20 },
			} as const;

			writeSubagentTimeoutSidecar(sessionFile, verdict);
			assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), verdict);
			clearSubagentTimeoutSidecar(sessionFile);
			assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
		} finally {
			cleanup();
		}
	});

	void it("swallows write and clear failures on unwritable sidecar paths", () => {
		const unwritable = join(createTestDir(), "missing-dir", "child.jsonl");

		// A kill that cannot record its verdict must not crash the parent.
		writeSubagentTimeoutSidecar(unwritable, { kind: "timeout", blocksResume: true });
		assert.equal(readSubagentTimeoutSidecar(unwritable), null);

		clearSubagentTimeoutSidecar(unwritable);
	});
});
