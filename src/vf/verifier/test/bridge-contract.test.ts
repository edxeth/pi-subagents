import { describe, it } from "node:test";
import { assert } from "../../../../test/support/index.ts";
import {
	readVerifierBridgeErrorKind,
	validatePreviewResponse,
	validateProbeResponse,
	validateSelectResponse,
	VerifierBridgeError,
} from "../bridge-contract.ts";
import type { JsonValue } from "../../../session/session-json.ts";

const CANDIDATE_COUNT = 3;

function selectResponse(overrides: Record<string, JsonValue> = {}) {
	return {
		ok: true,
		kind: "select",
		model: "m",
		winnerIndex: 1,
		ranking: [1, 0, 2],
		scores: [0.1, 0.9, 0.5],
		criteria: ["correctness"],
		nComparisons: 3,
		expectedComparisons: 3,
		usage: { calls: 2 },
		...overrides,
	} satisfies JsonValue;
}

function probeResponse(overrides: Record<string, JsonValue> = {}) {
	return {
		ok: true,
		kind: "probe",
		model: "m",
		coverage: { scoreA: ["A"], scoreB: ["B"] },
		canary: { goodScore: 1, badScore: 0, margin: 1 },
		usage: { calls: 1 },
		...overrides,
	} satisfies JsonValue;
}

function protocolFailure(run: () => object | undefined) {
	let failure: VerifierBridgeError | undefined;

	try {
		run();
	} catch (error) {
		if (!(error instanceof VerifierBridgeError)) throw error;
		failure = error;
	}

	assert.ok(failure, "expected a protocol error");
	assert.equal(failure.kind, "protocol");

	return failure.message;
}

void describe("select response validation", () => {
	void it("accepts a response whose only usage field is the call count, and keeps extra fields", () => {
		const response = validateSelectResponse(selectResponse({ extra: { kept: true } }), CANDIDATE_COUNT);
		assert.equal(response.winnerIndex, 1);
		assert.equal(response.usage.calls, 2);
		assert.deepEqual("extra" in response ? response.extra : undefined, { kept: true });
	});

	void it("names each first-order fault with its own message", () => {
		const cases: Array<[Record<string, JsonValue>, string]> = [
			[{ ok: false }, "response is not an ok select result"],
			[{ kind: "probe" }, "response is not an ok select result"],
			[{ winnerIndex: 3 }, "winnerIndex is not a valid candidate index"],
			[{ winnerIndex: -1 }, "winnerIndex is not a valid candidate index"],
			[{ winnerIndex: 0.5 }, "winnerIndex is not a valid candidate index"],
			[{ winnerIndex: "1" }, "winnerIndex is not a valid candidate index"],
			[{ ranking: [1, 1, 2] }, "ranking is not a permutation of the candidate indices"],
			[{ ranking: [1, 0] }, "ranking is not a permutation of the candidate indices"],
			[{ scores: [1, "x", 2] }, "scores must be one number per candidate"],
			[{ scores: [1] }, "scores must be one number per candidate"],
			[{ criteria: [] }, "criteria must be a non-empty string array"],
			[{ criteria: [""] }, "criteria must be a non-empty string array"],
			[{ nComparisons: "3" }, "comparison counts missing"],
			[{ model: "" }, "model echo missing"],
			[{ usage: { calls: "2" } }, "usage block missing"],
		];

		for (const [overrides, problem] of cases) {
			assert.equal(
				protocolFailure(() => validateSelectResponse(selectResponse(overrides), CANDIDATE_COUNT)),
				`select response failed validation: ${problem}`,
			);
		}
	});

	void it("treats a non-object response as the same not-ok fault, never a crash", () => {
		for (const response of [null, "text", 5, []]) {
			assert.match(
				protocolFailure(() => validateSelectResponse(response, CANDIDATE_COUNT)),
				/^select response failed validation: response is not an ok select result/,
			);
		}
	});

	void it("rejects a ranking of non-numbers as a typed-shape fault", () => {
		assert.equal(
			protocolFailure(() => validateSelectResponse(selectResponse({ ranking: ["a", "b", "c"] }), CANDIDATE_COUNT)),
			"select response failed validation: response fields have the wrong types",
		);
	});
});

void describe("probe and preview response validation", () => {
	void it("accepts a probe that carries the required blocks", () => {
		assert.equal(validateProbeResponse(probeResponse()).canary.margin, 1);
	});

	void it("names each probe fault", () => {
		const cases: Array<[Record<string, JsonValue>, string]> = [
			[{ ok: false }, "response is not an ok probe result"],
			[{ model: "" }, "model echo missing"],
			[{ coverage: { scoreA: [], scoreB: ["B"] } }, "coverage block missing"],
			[{ canary: { goodScore: "1", badScore: 0, margin: 1 } }, "canary block missing"],
			[{ usage: {} }, "usage block missing"],
		];

		for (const [overrides, problem] of cases) {
			assert.equal(
				protocolFailure(() => validateProbeResponse(probeResponse(overrides))),
				`probe response failed validation: ${problem}`,
			);
		}
	});

	void it("recognizes a preview, ignores other responses, and rejects an empty criteria list", () => {
		const preview = {
			ok: true,
			kind: "preview",
			criteriaPath: "/c.md",
			groundTruthNote: "note",
			criteria: [{ id: "a", name: "A", description: "d" }],
		};

		assert.equal(validatePreviewResponse(preview)?.criteria.length, 1);
		assert.equal(validatePreviewResponse({ ok: false }), undefined);
		assert.equal(validatePreviewResponse(null), undefined);
		assert.equal(
			protocolFailure(() => validatePreviewResponse({ ...preview, criteria: [] })),
			"preview response carried no criteria",
		);
	});
});

void describe("runner error kinds", () => {
	void it("maps only known kinds", () => {
		assert.equal(readVerifierBridgeErrorKind("degenerate-scores"), "degenerate-scores");
		assert.equal(readVerifierBridgeErrorKind("constructor"), undefined);
		assert.equal(readVerifierBridgeErrorKind("made-up"), undefined);
	});
});
