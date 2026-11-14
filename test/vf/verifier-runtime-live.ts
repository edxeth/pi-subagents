import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { parseJson, readJsonBoolean, readJsonString } from "../../src/session/session-json.ts";
import { getPackagedCriteriaDir } from "../../src/vf/criteria.ts";
import { runVerifierProbe } from "../../src/vf/verifier/bridge.ts";
import {
	ensureVerifierRuntime,
	LLM_VERIFIER_VERSION,
	RUNNER_SCRIPT_PATH,
	VerifierRuntimeError,
} from "../../src/vf/verifier/venv.ts";
import { assert, createTestDir, join, removeCreatedTestDir } from "../support/index.ts";
import {
	describeVerifierBridgeContract,
	describeVerifierCapabilityContract,
	minimalVerifierEnv,
	runtimePython,
} from "../support/verifier-runtime-contract.ts";

/**
 * The verifier runtime with the real library: provisioning from PyPI (uv, or
 * python3 -m venv), the runner contract that the unit suites run on the fake
 * runtime, and the runner's own cache inspection. Needs network, python3, and
 * uv or the venv module; every venv goes under a temp dir, never under the
 * developer's agent config. Run by `npm run test:live-verifier-runtime`
 * (`scripts/test-live-verifier-runtime.mjs`), never by `npm test`.
 */
export function registerVerifierRuntimeLiveSuites(): void {
	const runtimeRoot = createTestDir();
	const realRoot = join(runtimeRoot, "verifier-runtime");

	after(() => {
		// The provisioned venvs are large; remove them instead of waiting for the process-exit sweep.
		removeCreatedTestDir(runtimeRoot);
	});

	void describe("managed verifier venv", () => {
		const savedRoot = process.env.PI_SUBAGENT_LLM_VERIFIER_VENV;
		const root = createTestDir();

		after(() => {
			if (savedRoot === undefined) delete process.env.PI_SUBAGENT_LLM_VERIFIER_VENV;
			else process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = savedRoot;
			// The provisioned venvs are large; remove the suite's fixture root
			// instead of waiting for the process-exit sweep.
			removeCreatedTestDir(root);
		});

		void it("provisions a pinned, validated venv (uv preferred, python3-venv fallback) and reports repair steps on failure", () => {
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-a");
			const info = ensureVerifierRuntime();
			assert.strictEqual(info.version, LLM_VERIFIER_VERSION);
			assert.ok(info.provisioner === "uv" || info.provisioner === "python3-venv");
			assert.strictEqual(info.reused, false);
			assert.ok(existsSync(join(info.root, "marker.json")));

			const probe = spawnSync(info.python, ["-c", "import llm_verifier; print(llm_verifier.__version__)"], {
				env: minimalVerifierEnv(),
			});

			assert.strictEqual(probe.status, 0, probe.stderr?.toString());
			assert.strictEqual(probe.stdout.toString().trim(), LLM_VERIFIER_VERSION);
		});

		void it("reuses the existing venv without reinstalling", () => {
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-a");
			const info = ensureVerifierRuntime();
			assert.strictEqual(info.reused, true);
		});

		void it("re-provisions on version drift (stale marker)", () => {
			const driftRoot = join(root, "venv-drift");
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = driftRoot;
			mkdirSync(driftRoot, { recursive: true });
			writeFileSync(
				join(driftRoot, "marker.json"),
				JSON.stringify({ version: "0.0.0", provisioner: "uv", createdAt: "x" }),
			);
			const info = ensureVerifierRuntime();
			assert.strictEqual(info.reused, false);
			assert.strictEqual(info.version, LLM_VERIFIER_VERSION);
		});

		void it("reports exact repair steps when install fails", () => {
			const badRoot = join(root, "venv-bad");
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = badRoot;
			mkdirSync(badRoot, { recursive: true });
			// No interpreter on PATH: neither uv nor python3 can be found, so
			// provisioning must fail closed with actionable repair steps.
			const savedPath = process.env.PATH;
			process.env.PATH = "";
			assert.throws(
				() => ensureVerifierRuntime(),
				(error: Error) => {
					assert.ok(error instanceof VerifierRuntimeError);
					assert.ok(error.repairSteps.length >= 1);
					assert.match(error.message, /venv/);
					assert.match(error.repairSteps.join("\n"), /python3-venv|venv|uv/);

					return true;
				},
			);
			process.env.PATH = savedPath;
		});
	});

	describeVerifierBridgeContract("real runtime", () => realRoot);
	describeVerifierCapabilityContract("real runtime", () => realRoot);

	void describe("verifier runner internals on the real runtime", () => {
		const dir = createTestDir();
		let python: string;

		before(() => {
			python = runtimePython(realRoot);
		});

		after(() => {
			removeCreatedTestDir(dir);
		});

		void it("cache assertion halts on missing/empty/garbage caches (upstream issue #14 shape)", () => {
			// Drive the runner's cache validator directly through the real
			// interpreter: a silent cache-write failure must read as a halt,
			// never as a completed selection.
			const good = join(dir, "cache-good.json");
			writeFileSync(good, JSON.stringify({ "k|task|0,1|0": { score_A: 1, score_B: 0 } }));
			const empty = join(dir, "cache-empty.json");
			writeFileSync(empty, "");
			const garbage = join(dir, "cache-garbage.json");
			writeFileSync(garbage, "{not json");
			const runnerDir = RUNNER_SCRIPT_PATH.slice(0, RUNNER_SCRIPT_PATH.lastIndexOf("/"));

			const script = `import json,sys
sys.path.insert(0, ${JSON.stringify(runnerDir)})
import runner
cases = [${JSON.stringify(good)}, ${JSON.stringify(empty)}, ${JSON.stringify(garbage)}, ${JSON.stringify(join(dir, "cache-absent.json"))}]
print(json.dumps([runner.inspect_cache(path) for path in cases]))
`;

			const probe = spawnSync(python, ["-c", script], {
				encoding: "utf8",
				env: { ...minimalVerifierEnv(), PYTHONDONTWRITEBYTECODE: "1" },
			});

			assert.strictEqual(probe.status, 0, probe.stderr);
			// The runner prints an array of [healthy, label] pairs; read the wire
			// values instead of trusting a cast so garbage output fails here.
			const parsed = parseJson(probe.stdout.trim());
			assert.ok(Array.isArray(parsed), "cache inspection returned a JSON array");

			const results = parsed.map((entry) => {
				assert.ok(Array.isArray(entry), "each inspect_cache result is a pair");
				const healthy = readJsonBoolean(entry[0]);
				assert.ok(healthy !== undefined, "first pair element is a boolean");
				const label = readJsonString(entry[1]);
				assert.ok(label !== undefined, "second pair element is a string");

				return [healthy, label] as const;
			});

			assert.strictEqual(results[0][0], true);
			assert.match(results[0][1], /1 entries/);
			assert.strictEqual(results[1][0], false);
			assert.strictEqual(results[1][1], "empty");
			assert.strictEqual(results[2][0], false);
			assert.match(results[2][1], /unreadable/);
			assert.strictEqual(results[3][0], false);
			assert.strictEqual(results[3][1], "missing");
		});

		const maybeLiveIt = process.env.DEEPSEEK_API_KEY ? it : it.skip;
		void maybeLiveIt("probes the real DeepSeek backend: A-T coverage + canary pass (live)", async () => {
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = realRoot;
			const criteriaPath = join(getPackagedCriteriaDir(), "generic.md");
			const probe = await runVerifierProbe({ model: "deepseek-v4-flash", criteriaPath, env: {} });
			assert.ok(probe.coverage.scoreA.length >= 3, `score_A covers ${probe.coverage.scoreA.length} A-T letters`);
			assert.ok(probe.coverage.scoreB.length >= 3);
			assert.ok(probe.canary.goodScore > probe.canary.badScore, "obviously-good outranks obviously-bad");
			assert.equal(probe.usage.calls, 1);
		});
	});
}
