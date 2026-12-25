import { assert, describe, it } from "../../../test/support/index.ts";
import {
	DEFAULT_VERIFIER_CANDIDATES,
	resolveVerifierCandidateCount,
	VERIFIER_CANDIDATES_ENV_VAR,
} from "../verifier-candidates.ts";

void describe("verifier candidate count", () => {
	void it("resolves the candidate count as explicit > env > default, validating the env value", () => {
		assert.equal(resolveVerifierCandidateCount(undefined), DEFAULT_VERIFIER_CANDIDATES);
		assert.equal(resolveVerifierCandidateCount(7), 7);
		process.env[VERIFIER_CANDIDATES_ENV_VAR] = "5";
		assert.equal(resolveVerifierCandidateCount(undefined), 5);
		assert.equal(resolveVerifierCandidateCount(7), 7);

		for (const bad of ["1", "0", "-2", "2.5", "three"]) {
			process.env[VERIFIER_CANDIDATES_ENV_VAR] = bad;
			assert.throws(
				() => resolveVerifierCandidateCount(undefined),
				/PI_SUBAGENT_LLM_VERIFIER_CANDIDATES must be an integer >= 2/,
			);
		}
	});

	void it("candidate count keeps the >= 2 boundary on both the explicit and env paths", () => {
		assert.equal(resolveVerifierCandidateCount(2), 2);
		assert.throws(() => resolveVerifierCandidateCount(1), /must be an integer >= 2/);
		process.env[VERIFIER_CANDIDATES_ENV_VAR] = "2";
		assert.equal(resolveVerifierCandidateCount(undefined), 2);

		for (const bad of ["1a", "0", "+2"]) {
			process.env[VERIFIER_CANDIDATES_ENV_VAR] = bad;
			assert.throws(() => resolveVerifierCandidateCount(undefined), /must be an integer >= 2/);
		}
	});
});
