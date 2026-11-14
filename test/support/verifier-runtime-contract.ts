import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { isJsonObject, parseJson, readJsonString } from "../../src/session/session-json.ts";
import {
	BUILTIN_VERIFIER_CRITERIA_NAMES,
	getPackagedCriteriaDir,
	resolveVerifierCriteria,
} from "../../src/vf/criteria.ts";
import type { RunBridgeOptions } from "../../src/vf/verifier/bridge.ts";
import { previewVerifierCriteria, runVerifierProbe, runVerifierSelect } from "../../src/vf/verifier/bridge.ts";
import { type MockVerifierConfig, VerifierBridgeError } from "../../src/vf/verifier/bridge-contract.ts";
import { ensureVerifierRuntime } from "../../src/vf/verifier/venv.ts";
import { assert, createTestDir, removeCreatedTestDir } from "./index.ts";

/**
 * The runner contract of the verifier runtime, as the bridge sees it: one set
 * of cases that the unit suites run against the fake runtime
 * (`fake-verifier-runtime.ts`) and `npm run test:live-verifier-runtime` runs
 * against the real managed venv with the pinned llm-verifier library. The
 * cases pin what the code depends on (response mapping, error kinds, the mock
 * backend's grading, cache reuse, deadlines, cancellation); passing on both
 * runtimes is what keeps the fake faithful.
 *
 * `runtimeRoot` returns the `PI_SUBAGENT_LLM_VERIFIER_VENV` root to use; it is
 * called once, in the suite's `before`.
 */

export const CONTRACT_CRITERIA = `# Test rubric

## Ground Truth Note

Do NOT trust the agent's self-assessment or claims of success.

## Criteria

### Correctness {#correctness}

Does the trace show the task actually completed?

### Verification {#verification}

Did the agent verify the result with a real command?
`;

const TRACES = [
	"[Command] echo done-marker-good\n[Output] done-marker-good\n✅ verified",
	"[Command] echo mid\n[Output] mid-marker",
	"[Command] false\n[Output] crashed",
];

export function minimalVerifierEnv(): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		LANG: "C.UTF-8",
	};
}

function mockConfig(extra: MockVerifierConfig = {}): MockVerifierConfig {
	return { goodMarker: "done-marker-good", midMarker: "mid-marker", ...extra };
}

/** Provision (or reuse) the runtime at `root` and return its interpreter, leaving the process env as it was. */
export function runtimePython(root: string): string {
	const saved = process.env.PI_SUBAGENT_LLM_VERIFIER_VENV;
	process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = root;

	try {
		return ensureVerifierRuntime().python;
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_LLM_VERIFIER_VENV;
		else process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = saved;
	}
}

export function describeVerifierBridgeContract(label: string, runtimeRoot: () => string): void {
	void describe(`verifier bridge (NDJSON one-shot) on the ${label}`, () => {
		const dir = createTestDir();
		let python: string;
		const criteriaPath = join(dir, "criteria.md");

		before(() => {
			writeFileSync(criteriaPath, CONTRACT_CRITERIA);
			python = runtimePython(runtimeRoot());
		});

		function options(extra: RunBridgeOptions = {}): RunBridgeOptions {
			return { python, cwd: dir, baseEnv: minimalVerifierEnv(), ...extra };
		}

		function cachePath(name: string): string {
			return join(dir, `cache-${name}.json`);
		}

		void it("maps a select result to winner index + ranking + usage and echoes the model", async () => {
			const response = await runVerifierSelect(
				{
					problem: "finish the task",
					candidates: TRACES,
					criteriaPath,
					model: "deepseek-v4-flash",
					thinking: "high",
					cachePath: cachePath("select"),
					mockVerifier: mockConfig({ logFile: join(dir, "calls-select.jsonl") }),
				},
				options(),
			);

			assert.strictEqual(response.ok, true);
			assert.strictEqual(response.model, "deepseek-v4-flash");
			assert.strictEqual(response.thinking, "high");
			assert.strictEqual(response.winnerIndex, 0);
			assert.strictEqual(response.ranking[0], 0);
			assert.strictEqual(response.ranking.length, 3);
			assert.deepStrictEqual(response.criteria, ["correctness", "verification"]);
			// SPEC cost formula: N + k(N-k) + C(k,2) = 3 + 2·1 + 1 = 6.
			assert.strictEqual(response.nComparisons, 6);
			assert.strictEqual(response.expectedComparisons, 6);
			assert.ok(response.usage.calls > 0);
			assert.ok(response.cache && response.cache.bytes > 0);
			// The trace with the failure marker must rank last.
			assert.strictEqual(response.ranking[response.ranking.length - 1], 2);
			assert.ok(response.scores[0] > response.scores[2]);
		});

		void it("sends the configured model to every backend call and honors n_evaluations", async () => {
			const log = join(dir, "calls-model.jsonl");
			await runVerifierSelect(
				{
					problem: "p",
					candidates: TRACES.slice(0, 2),
					criteriaPath,
					model: "test-model-x",
					cachePath: cachePath("model-k4"),
					mockVerifier: mockConfig({ logFile: log }),
				},
				options(),
			);

			const callsK4 = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const value = parseJson(line);
					assert.ok(isJsonObject(value), "backend call log line is a JSON object");
					const model = readJsonString(value.model);
					assert.ok(model !== undefined, "each logged call records its model");

					return { model };
				});

			// n=2: ring = 2 directed pairs; the pivot-round pair (0,1) is already
			// a ring cache key, so only the ring pair (1,0) spends calls — plus
			// its swapped reps. Cached directed pairs never re-call.
			assert.strictEqual(callsK4.length, 16);

			for (const call of callsK4) assert.strictEqual(call.model, "test-model-x");

			const log8 = join(dir, "calls-model-8.jsonl");
			await runVerifierSelect(
				{
					problem: "p",
					candidates: TRACES.slice(0, 2),
					criteriaPath,
					model: "test-model-x",
					benchmark: true,
					cachePath: cachePath("model-k8"),
					mockVerifier: mockConfig({ logFile: log8 }),
				},
				options(),
			);
			const callsK8 = readFileSync(log8, "utf8").trim().split("\n");
			assert.strictEqual(callsK8.length, 32);
		});

		void it("reuses the score cache across runs (second run makes zero calls)", async () => {
			const log = join(dir, "calls-cache.jsonl");
			const shared = cachePath("shared");

			const request = {
				problem: "p",
				candidates: TRACES.slice(0, 2),
				criteriaPath,
				model: "deepseek-v4-flash",
				cachePath: shared,
				mockVerifier: mockConfig({ logFile: log }),
			} as const;

			const first = await runVerifierSelect({ ...request }, options());
			assert.ok(first.cache);
			const sizeAfterFirst = first.cache.bytes;
			const second = await runVerifierSelect({ ...request }, options());
			assert.strictEqual(second.cache?.bytes, sizeAfterFirst);
			// No new backend calls: the log still holds only the first run's lines.
			const calls = readFileSync(log, "utf8").trim().split("\n");
			assert.strictEqual(calls.length, 16);
			assert.deepStrictEqual(second.ranking, first.ranking);
		});

		void it("fails closed with a typed error when no credentials are configured", async () => {
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: TRACES,
						criteriaPath,
						model: "deepseek-v4-flash",
						cachePath: cachePath("nocreds"),
					},
					options(),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "credentials");
					assert.match(error.message, /DEEPSEEK_API_KEY/);

					return true;
				},
			);
		});

		void it("probe fails with the same typed credentials error before any client is built", async () => {
			// Found live: the probe built the library client before the backend
			// check, so a missing key surfaced as a raw Python traceback
			// (verifier-failed) instead of the clean credentials failure.
			await assert.rejects(
				runVerifierProbe(
					{
						model: "deepseek-v4-flash",
						thinking: null,
						criteriaPath,
						env: {},
						mockVerifier: null,
					},
					options(),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "credentials");
					assert.match(error.message, /no verifier credentials/);
					assert.match(error.message, /DEEPSEEK_API_KEY/);

					return true;
				},
			);
		});

		void it("propagates backend failures (on_error=raise) as verifier errors, never a winner", async () => {
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: TRACES,
						criteriaPath,
						model: "deepseek-v4-flash",
						cachePath: cachePath("failing"),
						mockVerifier: mockConfig({ failCalls: true }),
					},
					options(),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "verifier-error");
					assert.match(error.message, /mock verifier backend failure/);

					return true;
				},
			);
		});

		void it("aborts before any spend on a missing or malformed criteria file (typed criteria error)", async () => {
			for (const [name, content] of [
				["missing.md", null],
				["empty.md", "# nothing here\n"],
			] as const) {
				const path = join(dir, name);

				if (content !== null) writeFileSync(path, content);
				// oxlint-disable-next-line no-await-in-loop -- sequential: each case spawns the interpreter; keep the order deterministic.
				await assert.rejects(
					runVerifierSelect(
						{
							problem: "p",
							candidates: TRACES,
							criteriaPath: path,
							model: "deepseek-v4-flash",
							cachePath: cachePath(name),
							mockVerifier: mockConfig(),
						},
						options(),
					),
					(error: Error) => {
						assert.ok(error instanceof VerifierBridgeError);
						assert.strictEqual(error.kind, "criteria");

						return true;
					},
				);
			}
		});

		void it("rejects malformed requests before starting the interpreter", async () => {
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: ["", "x"],
						criteriaPath,
						model: "m",
						mockVerifier: mockConfig(),
					},
					options({ python: "/nonexistent/interpreter" }),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "malformed-request");

					return true;
				},
			);
			await assert.rejects(
				runVerifierSelect({ problem: "", candidates: ["a"], criteriaPath, model: "m" }, options()),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "malformed-request");

					return true;
				},
			);
		});

		void it("halts without a winner on comparison-count or cache assertions", async () => {
			// A single candidate never writes a cache file and reports zero
			// comparisons against a nonzero expectation — the runner must halt
			// (exit 5) instead of fabricating a winner.
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: ["only one trace"],
						criteriaPath,
						model: "deepseek-v4-flash",
						cachePath: cachePath("single"),
						mockVerifier: mockConfig(),
					},
					options(),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.ok(error.kind === "comparison-count" || error.kind === "cache");
					assert.match(error.message, /halting without a winner/);

					return true;
				},
			);
		});

		void it("enforces the deadline with process-group kill", async () => {
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: TRACES.slice(0, 2),
						criteriaPath,
						model: "deepseek-v4-flash",
						cachePath: cachePath("slow"),
						maxWorkers: 1,
						mockVerifier: mockConfig({ sleepSeconds: 30 }),
					},
					options({ timeoutMs: 2000 }),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "timeout");

					return true;
				},
			);
		});

		void it("supports cancellation via AbortSignal (process group killed)", async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 1500);
			await assert.rejects(
				runVerifierSelect(
					{
						problem: "p",
						candidates: TRACES.slice(0, 2),
						criteriaPath,
						model: "deepseek-v4-flash",
						cachePath: cachePath("cancel"),
						maxWorkers: 1,
						mockVerifier: mockConfig({ sleepSeconds: 30 }),
					},
					options({ signal: controller.signal }),
				),
				(error: Error) => {
					assert.ok(error instanceof VerifierBridgeError);
					assert.strictEqual(error.kind, "cancelled");

					return true;
				},
			);
		});

		void it("previews a criteria file (parsed ids + ground-truth note) and fails typed on a bad one", async () => {
			const preview = await previewVerifierCriteria(criteriaPath, options());
			assert.strictEqual(preview.kind, "preview");
			assert.deepStrictEqual(
				preview.criteria.map((c) => c.id),
				["correctness", "verification"],
			);
			assert.match(preview.groundTruthNote, /Do NOT trust/);
			await assert.rejects(previewVerifierCriteria(join(dir, "nope.md"), options()), (error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "criteria");

				return true;
			});
		});

		void it("packaged rubrics pass the criteria preview (no API key)", async () => {
			// A clean cwd: no project criteria file may shadow a built-in name here.
			const cleanCwd = join(dir, "no-project-files");
			mkdirSync(cleanCwd, { recursive: true });

			for (const name of BUILTIN_VERIFIER_CRITERIA_NAMES) {
				const { path } = resolveVerifierCriteria(name, cleanCwd);

				// oxlint-disable-next-line no-await-in-loop -- sequential: each preview spawns the verifier interpreter.
				const preview = await previewVerifierCriteria(path, {
					python,
					cwd: dir,
					baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" },
				});

				assert.strictEqual(preview.kind, "preview");
				assert.match(preview.groundTruthNote, /Do NOT trust the agent's self-assessment or claims of success/);
				assert.ok(preview.criteria.length >= 2, `${name} must carry at least two narrow criteria`);
				assert.ok(
					preview.criteria.every((criterion) => criterion.id && criterion.description),
					`${name} criteria must all parse with ids and instructions`,
				);
			}
		});

		after(() => {
			removeCreatedTestDir(dir);
		});
	});
}

/** Capability probe and degenerate-score halt through the managed runtime (no interpreter override). */
export function describeVerifierCapabilityContract(label: string, runtimeRoot: () => string): void {
	void describe(`verifier capability probe (bridge) on the ${label}`, () => {
		const criteriaPath = join(getPackagedCriteriaDir(), "generic.md");
		let root = "";

		before(() => {
			root = runtimeRoot();
		});

		// test/support/env.ts restores the variable after every test.
		beforeEach(() => {
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = root;
		});

		void it("passes a discriminating logprob-capable backend and reports coverage + canary", async () => {
			const probe = await runVerifierProbe({
				model: "deepseek-v4-flash",
				thinking: null,
				criteriaPath,
				mockVerifier: { goodMarker: "CANARY-GOOD" },
			});

			assert.equal(probe.kind, "probe");
			assert.equal(probe.model, "deepseek-v4-flash", "model echo");
			assert.ok(probe.coverage.scoreA.length >= 3, `score_A covers ${probe.coverage.scoreA.length} A-T letters`);
			assert.ok(probe.coverage.scoreB.length >= 3, `score_B covers ${probe.coverage.scoreB.length} A-T letters`);
			assert.ok(probe.canary.goodScore > probe.canary.badScore, "good trace outranks bad trace");
			assert.ok(probe.canary.margin > 0.5);
			assert.equal(probe.usage.calls, 1, "exactly one backend call");
		});

		void it("fails a logprob-less backend before any candidate launches", async () => {
			await assert.rejects(
				runVerifierProbe({
					model: "deepseek-v4-flash",
					criteriaPath,
					mockVerifier: { goodMarker: "CANARY-GOOD", stripLogprobs: true },
				}),
				(error: VerifierBridgeError) => {
					assert.equal(error.kind, "capability");
					assert.match(error.message, /no A-T score-token logprobs/);
					assert.equal(error.exitCode, 6);

					return true;
				},
			);
		});

		void it("fails a flat backend: the canary cannot rank good over bad", async () => {
			await assert.rejects(
				runVerifierProbe({ model: "deepseek-v4-flash", criteriaPath, mockVerifier: { flatScores: true } }),
				(error: VerifierBridgeError) => {
					assert.equal(error.kind, "capability");
					assert.match(error.message, /canary failed/);

					return true;
				},
			);
		});

		void it("halts selection on a flat score distribution without a winner", async () => {
			const dir = createTestDir();
			await assert.rejects(
				runVerifierSelect({
					problem: "probe problem",
					candidates: ["[Command] echo VF-GOOD\n[Output] VF-GOOD", "[Command] echo mid\n[Output] mid"],
					criteriaPath,
					model: "deepseek-v4-flash",
					cachePath: join(dir, "cache.json"),
					mockVerifier: { goodMarker: "VF-GOOD", flatScores: true },
				}),
				(error: VerifierBridgeError) => {
					assert.equal(error.kind, "degenerate-scores");
					assert.match(error.message, /flat score distribution/);

					return true;
				},
			);
		});
	});
}
