import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { assert, createTestDir, join, removeCreatedTestDir, writeExecutable } from "../support/index.ts";
import { isolateAmbientSpawnGrant } from "../support/ambient-spawn-grant.ts";
import { fakeVerifierRuntimeRoot, writeFakeProvisioners } from "../support/fake-verifier-runtime.ts";
import {
	CONTRACT_CRITERIA,
	describeVerifierBridgeContract,
	minimalVerifierEnv,
} from "../support/verifier-runtime-contract.ts";
import type { RunBridgeOptions } from "../../src/vf/verifier/bridge.ts";
import { type MockVerifierConfig, VerifierBridgeError } from "../../src/vf/verifier/bridge-contract.ts";
import { defaultVerifierCachePath, runVerifierSelect, verifierBridgeBaseEnv } from "../../src/vf/verifier/bridge.ts";
import { ensureVerifierRuntime, LLM_VERIFIER_VERSION, VerifierRuntimeError } from "../../src/vf/verifier/venv.ts";

isolateAmbientSpawnGrant();

/**
 * The verifier bridge and its managed runtime, offline: the runner contract
 * runs on the fake runtime (`test/support/fake-verifier-runtime.ts`), and
 * provisioning runs against fake `uv` and `python3` installers. The same
 * contract and the real PyPI provisioning run on demand in
 * `npm run test:live-verifier-runtime` (`test/vf/verifier-runtime-live.ts`).
 */

/** A fake "interpreter": an executable Node script standing in for the venv python. */
function writeFake(dir: string, name: string, body: string): string {
	return writeExecutable(dir, name, `#!${process.execPath}\n${body}`);
}

function mockConfig(extra: MockVerifierConfig = {}): MockVerifierConfig {
	return { goodMarker: "done-marker-good", midMarker: "mid-marker", ...extra };
}

describeVerifierBridgeContract("fake runtime", fakeVerifierRuntimeRoot);

void describe("managed verifier venv (fake installers)", () => {
	const root = createTestDir();
	const installers = join(root, "installers");
	const python3Only = join(root, "python3-only");

	before(() => {
		writeFakeProvisioners(installers);
		writeFakeProvisioners(python3Only);
		rmSync(join(python3Only, "uv"));
	});

	after(() => {
		removeCreatedTestDir(root);
	});

	void it("provisions a pinned, validated venv with uv (preferred) and reports repair steps on failure", () => {
		process.env.PATH = `${installers}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-a");
		const info = ensureVerifierRuntime();
		assert.strictEqual(info.version, LLM_VERIFIER_VERSION);
		assert.strictEqual(info.provisioner, "uv");
		assert.strictEqual(info.reused, false);
		assert.ok(existsSync(join(info.root, "marker.json")));

		const probe = spawnSync(info.python, ["-c", "import llm_verifier; print(llm_verifier.__version__)"], {
			env: minimalVerifierEnv(),
		});

		assert.strictEqual(probe.status, 0, probe.stderr?.toString());
		assert.strictEqual(probe.stdout.toString().trim(), LLM_VERIFIER_VERSION);
	});

	void it("reuses the existing venv without reinstalling", () => {
		process.env.PATH = `${installers}:${process.env.PATH ?? ""}`;
		process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-a");
		const info = ensureVerifierRuntime();
		assert.strictEqual(info.reused, true);
	});

	void it("re-provisions on version drift (stale marker)", () => {
		process.env.PATH = `${installers}:${process.env.PATH ?? ""}`;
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

	void it("falls back to python3 -m venv and pip when uv is absent", () => {
		process.env.PATH = python3Only;
		process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-python3");
		const info = ensureVerifierRuntime();
		assert.strictEqual(info.provisioner, "python3-venv");
		assert.strictEqual(info.version, LLM_VERIFIER_VERSION);
		assert.strictEqual(info.reused, false);
		assert.ok(existsSync(join(info.root, "marker.json")));
	});

	// Requirement: the default runtime lives in the agent cache folder, and the
	// venv of the old default location is deleted once the new one is ready.
	void it("uses the agent cache folder by default and removes the old default venv", () => {
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = join(root, "agent-default");
		const legacy = join(agentDir, "llm-verifier-venv");
		const userFolder = join(root, "agent-unmarked");

		try {
			process.env.PATH = `${installers}:${process.env.PATH ?? ""}`;
			delete process.env.PI_SUBAGENT_LLM_VERIFIER_VENV;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			mkdirSync(join(legacy, "venv"), { recursive: true });
			writeFileSync(join(legacy, "marker.json"), JSON.stringify({ version: "0.2.0", provisioner: "uv" }));

			const info = ensureVerifierRuntime();
			assert.strictEqual(info.root, join(agentDir, "cache", "pi-subagents", "llm-verifier"));
			assert.ok(existsSync(join(info.root, "marker.json")));
			assert.ok(!existsSync(legacy), "the old default venv must be removed");

			// A folder at the old path without a marker is not ours: it stays.
			process.env.PI_CODING_AGENT_DIR = userFolder;
			mkdirSync(join(userFolder, "llm-verifier-venv"), { recursive: true });
			ensureVerifierRuntime();
			assert.ok(existsSync(join(userFolder, "llm-verifier-venv")));
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});

	void it("leaves the old default venv alone when PI_SUBAGENT_LLM_VERIFIER_VENV is set", () => {
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = join(root, "agent-override");
		const legacy = join(agentDir, "llm-verifier-venv");

		try {
			process.env.PATH = `${installers}:${process.env.PATH ?? ""}`;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = join(root, "venv-a");
			mkdirSync(legacy, { recursive: true });
			writeFileSync(join(legacy, "marker.json"), JSON.stringify({ version: "0.2.0", provisioner: "uv" }));

			ensureVerifierRuntime();
			assert.ok(existsSync(legacy));
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});

	void it("reports exact repair steps when install fails", () => {
		const badRoot = join(root, "venv-bad");
		process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = badRoot;
		mkdirSync(badRoot, { recursive: true });
		// No interpreter on PATH: neither uv nor python3 can be found, so
		// provisioning must fail closed with actionable repair steps.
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
	});
});

void describe("verifier bridge protocol guards", () => {
	const dir = createTestDir();
	const criteriaPath = join(dir, "criteria.md");

	before(() => {
		writeFileSync(criteriaPath, CONTRACT_CRITERIA);
	});

	after(() => {
		removeCreatedTestDir(dir);
	});

	void it("strips the library control vars from the inherited environment", () => {
		const env = verifierBridgeBaseEnv({
			PATH: "/usr/bin",
			OPENAI_BASE_URL: "https://openrouter.ai/api/v1",
			OPENAI_API_KEY: "sk-or",
			DEEPSEEK_API_KEY: "sk-ds",
			VERTEX_API_KEY: "vtx",
			DEEPSEEK_EFFORT: "max",
			DEEPSEEK_MAX_TOKENS: "1",
		});

		assert.equal(env.PATH, "/usr/bin");

		for (const name of [
			"OPENAI_BASE_URL",
			"OPENAI_API_KEY",
			"DEEPSEEK_API_KEY",
			"VERTEX_API_KEY",
			"DEEPSEEK_EFFORT",
			"DEEPSEEK_MAX_TOKENS",
		]) {
			assert.equal(name in env, false, name);
		}
	});

	function options(extra: RunBridgeOptions = {}): RunBridgeOptions {
		return { cwd: dir, baseEnv: minimalVerifierEnv(), ...extra };
	}

	void it("surfaces protocol violations from a broken bridge as typed errors", async () => {
		const fakeDir = join(dir, "fakes");
		mkdirSync(fakeDir, { recursive: true });
		const garbage = writeFake(fakeDir, "garbage.cjs", 'process.stdout.write("this is not json\\n");\n');
		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: garbage }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "verifier-error");
				assert.match(error.message, /code 0/);
				const protocol = error.detail?.protocol;
				assert.ok(protocol, "protocol violation detail recorded");
				assert.match(protocol, /not one JSON line/);

				return true;
			},
		);

		const multiLine = writeFake(fakeDir, "multi.cjs", 'process.stdout.write("{}\\n{}\\n");\n');
		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: multiLine }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "verifier-error");
				const protocol = error.detail?.protocol;
				assert.ok(protocol, "protocol violation detail recorded");
				assert.match(protocol, /got 2/);

				return true;
			},
		);

		const haltResponse = writeFake(
			fakeDir,
			"halt.cjs",
			'require("node:fs").writeSync(1, JSON.stringify({"ok": false, "error": {"kind": "cache", "message": "halt: cache empty"}}) + "\\n");\nprocess.exit(5);\n',
		);

		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: haltResponse }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "cache");
				assert.strictEqual(error.exitCode, 5);

				return true;
			},
		);

		// A kind outside the bridge's vocabulary is not trusted: the exit code decides the kind.
		const unknownKind = writeFake(
			fakeDir,
			"unknown-kind.cjs",
			'require("node:fs").writeSync(1, JSON.stringify({"ok": false, "error": {"kind": "made-up", "message": "x"}}) + "\\n");\nprocess.exit(3);\n',
		);

		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: unknownKind }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "credentials");
				assert.strictEqual(error.exitCode, 3);

				return true;
			},
		);

		// An ok response that fails select validation is a protocol error, not a winner.
		const badSelect = writeFake(
			fakeDir,
			"bad-select.cjs",
			'require("node:fs").writeSync(1, JSON.stringify({"ok": true, "kind": "select", "model": "m", "winnerIndex": 9, "ranking": [0, 1], "scores": [0.1, 0.2], "criteria": ["c"], "nComparisons": 1, "expectedComparisons": 1, "usage": {"calls": 1}}) + "\\n");\nprocess.exit(0);\n',
		);

		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: badSelect }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "protocol");
				assert.match(error.message, /winnerIndex is not a valid candidate index/);

				return true;
			},
		);

		await assert.rejects(
			runVerifierSelect(
				{ problem: "p", candidates: ["a", "b"], criteriaPath, model: "m", mockVerifier: mockConfig() },
				options({ python: join(fakeDir, "does-not-exist.cjs") }),
			),
			(error: Error) => {
				assert.ok(error instanceof VerifierBridgeError);
				assert.strictEqual(error.kind, "spawn");

				return true;
			},
		);
	});

	void it("defaults the score cache to <run-dir>/cache.json", () => {
		assert.strictEqual(defaultVerifierCachePath("/runs/r1"), join("/runs/r1", "cache.json"));
	});
});
