import { mkdirSync, writeFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { assert, createTestDir, join } from "../../../test/support/index.ts";
import type { JsonObject } from "../../session/session-json.ts";
import { normalizeVerifierModelRef } from "../../agents/verifier-model-ref.ts";
import { VERIFIER_INTERFACE_VARS } from "../verifier/bridge-contract.ts";
import {
	parseVerifierProfile,
	resolveVerifierModel,
	resolveVerifierProfile,
	VerifierProfileError,
} from "../verifier-profile.ts";

const EMPTY_ENV: NodeJS.ProcessEnv = {};

function resolveModelWithEnv(options: Parameters<typeof resolveVerifierModel>[0] & { env: NodeJS.ProcessEnv }) {
	const { env, ...request } = options;

	for (const name of VERIFIER_INTERFACE_VARS) delete process.env[name];
	Object.assign(process.env, env);

	return resolveVerifierModel(request);
}

interface ProfileDirsFixture {
	baseCwd: string;
	configDir: string;
}

function withProfileDirs(setup: {
	project?: string;
	global?: string;
	modelsJson?: JsonObject;
	modelsStore?: JsonObject;
	auth?: JsonObject;
}) {
	const dir = createTestDir();
	const baseCwd = join(dir, "project");
	const configDir = join(dir, "config");
	mkdirSync(baseCwd, { recursive: true });
	mkdirSync(configDir, { recursive: true });

	if (setup.project) {
		mkdirSync(join(baseCwd, ".pi", "agents", "verifiers"), { recursive: true });
		writeFileSync(join(baseCwd, ".pi", "agents", "verifiers", "default.md"), setup.project);
	}

	if (setup.global) {
		mkdirSync(join(configDir, "agents", "verifiers"), { recursive: true });
		writeFileSync(join(configDir, "agents", "verifiers", "default.md"), setup.global);
	}

	if (setup.modelsJson) writeFileSync(join(configDir, "models.json"), JSON.stringify(setup.modelsJson));

	if (setup.modelsStore) writeFileSync(join(configDir, "models-store.json"), JSON.stringify(setup.modelsStore));

	if (setup.auth) writeFileSync(join(configDir, "auth.json"), JSON.stringify(setup.auth));
	process.env.PI_CODING_AGENT_DIR = configDir;

	return { baseCwd, configDir } satisfies ProfileDirsFixture;
}

function writeProfile(roots: ProfileDirsFixture, scope: "project" | "global", name: string, content: string) {
	const dir =
		scope === "project"
			? join(roots.baseCwd, ".pi", "agents", "verifiers")
			: join(roots.configDir, "agents", "verifiers");

	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.md`), content);
}

afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
});

void describe("verifier profile resolution", () => {
	void it("resolves the project profile over the global one", () => {
		const roots = withProfileDirs({
			project: "---\nmodel: deepseek/proj-model\n---\n",
			global: "---\nmodel: deepseek/global-model\n---\n",
		});

		assert.equal(resolveVerifierProfile("default", roots.baseCwd, roots.baseCwd).model, "proj-model");
	});

	void it("ignores the project profile when the parent does not trust the project", () => {
		const roots = withProfileDirs({
			project: "---\nmodel: deepseek/proj-model\n---\n",
			global: "---\nmodel: deepseek/global-model\n---\n",
		});

		assert.equal(resolveVerifierProfile("default", roots.baseCwd, null).model, "global-model");
	});

	void it("resolves a profile that only exists globally", () => {
		const roots = withProfileDirs({ global: "---\nmodel: deepseek/global-model\n---\n" });
		assert.equal(resolveVerifierProfile("default", roots.baseCwd, roots.baseCwd).model, "global-model");
	});

	void it("fails closed for an unknown profile name with the searched paths", () => {
		const roots = withProfileDirs({});
		assert.throws(
			() => resolveVerifierProfile("nope", roots.baseCwd, roots.baseCwd),
			(error: Error) => {
				assert.ok(error instanceof VerifierProfileError);
				assert.match(error.message, /"nope" was not found/);
				assert.match(error.message, /nope\.md/);

				return true;
			},
		);
	});
});

void describe("verifier profile strictness (profile, not agent)", () => {
	void it("accepts only model, thinking, and env", () => {
		assert.throws(() => parseVerifierProfile("---\nmodel: m\ntools: bash\n---\n", "x.md"), /unknown field\(s\) tools/);
		assert.throws(
			() => parseVerifierProfile('---\nmodel: m\nspawning: "true"\n---\n', "x.md"),
			/unknown field\(s\) spawning/,
		);
	});

	void it("rejects a thinking value outside the documented words", () => {
		assert.throws(
			() => parseVerifierProfile("---\nmodel: m\nthinking: banana\n---\n", "x.md"),
			/thinking must be one of off, low, high, max \(got "banana"\)/,
		);
	});

	void it("wraps a malformed provider/model through the profile path", () => {
		assert.throws(
			() => parseVerifierProfile("---\nmodel: deepseek/m:medium\n---\n", "x.md"),
			(error: Error) => {
				assert.ok(error instanceof VerifierProfileError);
				assert.match(error.message, /verifier profile x\.md: Verifier model ref/);

				return true;
			},
		);
	});

	void it("ends the env block at the first dedented key line", () => {
		const parsed = parseVerifierProfile("---\nmodel: m\nenv: |\n  A=1\n  B=2\nthinking: high\n---\n", "x.md");

		assert.deepEqual(parsed.env, { A: "1", B: "2" });
		assert.equal(parsed.thinking, "high");
	});

	void it("parses cleanly past comments, blank lines, and stray indented lines", () => {
		const parsed = parseVerifierProfile(
			"---\n# note: hello\njustword\n: ghost\nmodel: m\n\n\n  stray: x\n---\n",
			"x.md",
		);

		assert.equal(parsed.model, "m");
	});

	void it("parses a duplicate key without crashing and still names a model", () => {
		const parsed = parseVerifierProfile("---\nmodel: a\nmodel: b\n---\n", "x.md");

		assert.ok(parsed.model.length > 0);
	});

	void it("passes a bare model through without inventing a provider", () => {
		const parsed = parseVerifierProfile("---\nmodel: m\n---\n", "x.md");

		assert.equal(parsed.model, "m");
		assert.equal(parsed.provider, null);
	});

	void it("keeps a bare model's :thinking suffix in the model id, unparsed", () => {
		const parsed = parseVerifierProfile("---\nmodel: m:high\n---\n", "x.md");

		assert.equal(parsed.model, "m:high");
		assert.equal(parsed.provider, null);
		assert.equal(parsed.thinking, null);
	});

	void it("fails closed on content without frontmatter", () => {
		assert.throws(
			() => parseVerifierProfile("no fences here", "x.md"),
			(error: Error) => {
				assert.ok(error instanceof VerifierProfileError);
				assert.match(error.message, /must set model/);

				return true;
			},
		);
	});

	void it("requires a model and parses env + thinking + provider refs", () => {
		assert.throws(() => parseVerifierProfile("---\nthinking: low\n---\n", "x.md"), /must set model/);

		const parsed = parseVerifierProfile(
			"---\nmodel: deepseek/m:high\nthinking: low\nenv: |\n  OPENAI_BASE_URL=http://e/v1\n---\n",
			"x.md",
		);

		assert.equal(parsed.model, "m");
		assert.equal(parsed.provider, "deepseek");
		assert.equal(parsed.thinking, "low");
		assert.deepEqual(parsed.env, { OPENAI_BASE_URL: "http://e/v1" });
	});
});

void describe("verifier model ref normalization", () => {
	void it("keeps the canonical ref a faithful round-trip of provider, model, and thinking", () => {
		assert.equal(normalizeVerifierModelRef("m").normalizedRef, "m");
		assert.equal(normalizeVerifierModelRef("deepseek/m:high").normalizedRef, "deepseek/m:high");
	});

	void it("rejects an empty provider slot and degenerate bare refs", () => {
		assert.throws(() => normalizeVerifierModelRef("/model"), /empty provider or model id/);
		assert.throws(() => normalizeVerifierModelRef(""), /is empty/);
		assert.throws(() => normalizeVerifierModelRef(":high"), /empty model id/);
	});

	void it("splits the provider at the first slash and keeps the rest as the model id", () => {
		assert.equal(normalizeVerifierModelRef("deepseek/m").normalizedRef, "deepseek/m");
		assert.equal(normalizeVerifierModelRef("deepseek/m:high").modelId, "m");
		assert.deepEqual(normalizeVerifierModelRef("vllm/Qwen/Qwen3-32B:max"), {
			provider: "vllm",
			modelId: "Qwen/Qwen3-32B",
			thinking: "max",
			normalizedRef: "vllm/Qwen/Qwen3-32B:max",
		});
		assert.throws(() => normalizeVerifierModelRef("nonsense/"), /empty provider or model id/);
	});

	void it("keeps a colon tag that is not a thinking word in the model id", () => {
		const cases: Array<[string, { provider: string; modelId: string; thinking: string | null }]> = [
			["ollama/qwen3:32b", { provider: "ollama", modelId: "qwen3:32b", thinking: null }],
			["ollama/qwen3:latest", { provider: "ollama", modelId: "qwen3:latest", thinking: null }],
			["openrouter/org/model:free", { provider: "openrouter", modelId: "org/model:free", thinking: null }],
			["ollama/qwen3:32b:high", { provider: "ollama", modelId: "qwen3:32b", thinking: "high" }],
			["vllm/model:1017:DISABLED", { provider: "vllm", modelId: "model:1017", thinking: "off" }],
		];

		for (const [ref, expected] of cases) {
			const normalized = normalizeVerifierModelRef(ref);
			assert.deepEqual(
				{ provider: normalized.provider, modelId: normalized.modelId, thinking: normalized.thinking },
				expected,
				ref,
			);
			assert.deepEqual(normalizeVerifierModelRef(normalized.normalizedRef), normalized, ref);
		}
	});

	void it("accepts only the documented thinking words, never an inherited object property", () => {
		assert.equal(normalizeVerifierModelRef("deepseek/m:DISABLED").thinking, "off");
		assert.deepEqual(normalizeVerifierModelRef("deepseek/m:constructor").thinking, null);
		assert.equal(normalizeVerifierModelRef("deepseek/m:toString").modelId, "m:toString");
	});

	void it("rejects a Pi thinking level the verifier library cannot use, and an empty suffix", () => {
		for (const level of ["minimal", "medium", "xhigh", "MEDIUM"]) {
			assert.throws(
				() => normalizeVerifierModelRef(`ollama/qwen3:32b:${level}`),
				/invalid :thinking suffix\. Use one of off, low, high, max/,
				level,
			);
		}

		assert.throws(() => normalizeVerifierModelRef("ollama/qwen3:"), /invalid :thinking suffix/);
	});
});

void describe("verifier model selection (deterministic doors)", () => {
	void it("omission with no default profile fails closed without file instructions", () => {
		const roots = withProfileDirs({});
		assert.throws(
			() => resolveModelWithEnv({ baseCwd: roots.baseCwd, trustedProjectCwd: roots.baseCwd, env: EMPTY_ENV }),
			(error: Error) => {
				assert.ok(error instanceof VerifierProfileError);
				assert.match(error.message, /verifier model is not configured/);
				assert.doesNotMatch(error.message, /create|\.md|verifiers\//);

				return true;
			},
		);
		assert.throws(
			() =>
				resolveModelWithEnv({
					baseCwd: roots.baseCwd,
					trustedProjectCwd: roots.baseCwd,
					env: { DEEPSEEK_API_KEY: "sk" },
				}),
			/verifier model is not configured/,
		);
	});

	void it("a malformed default profile propagates its real error, not 'not configured'", () => {
		const roots = withProfileDirs({ project: "---\nthinking: low\n---\n" });
		assert.throws(
			() => resolveModelWithEnv({ baseCwd: roots.baseCwd, trustedProjectCwd: roots.baseCwd, env: EMPTY_ENV }),
			/must set model/,
		);
	});

	void it("a profile env block is the complete door and beats shell exports", () => {
		const roots = withProfileDirs({
			project: "---\nmodel: qwen3-32b\nenv: |\n  OPENAI_BASE_URL=http://lab:8000/v1\n  OPENAI_API_KEY=k\n---\n",
		});

		const resolved = resolveModelWithEnv({
			baseCwd: roots.baseCwd,
			trustedProjectCwd: roots.baseCwd,
			env: { OPENAI_BASE_URL: "https://shell.example/v1", OPENAI_API_KEY: "sk-shell", DEEPSEEK_API_KEY: "sk" },
		});

		assert.deepEqual(resolved.env, { OPENAI_BASE_URL: "http://lab:8000/v1", OPENAI_API_KEY: "k" });
	});

	void it("a key without a URL is an incomplete door, and two families are ambiguous", () => {
		const keyOnly = withProfileDirs({
			project: "---\nmodel: qwen3-32b\nenv: |\n  OPENAI_API_KEY=k\n---\n",
		});

		assert.throws(
			() => resolveModelWithEnv({ baseCwd: keyOnly.baseCwd, trustedProjectCwd: keyOnly.baseCwd, env: EMPTY_ENV }),
			/without OPENAI_BASE_URL/,
		);

		const both = withProfileDirs({
			project: "---\nmodel: deepseek/m\nenv: |\n  OPENAI_BASE_URL=http://a/v1\n  DEEPSEEK_API_KEY=sk\n---\n",
		});

		assert.throws(
			() => resolveModelWithEnv({ baseCwd: both.baseCwd, trustedProjectCwd: both.baseCwd, env: EMPTY_ENV }),
			/more than one backend door/,
		);
	});

	void it("a profile model without a provider never guesses one from the id", () => {
		const roots = withProfileDirs({ project: "---\nmodel: gemini-2.5-flash\n---\n" });
		assert.throws(
			() =>
				resolveModelWithEnv({
					baseCwd: roots.baseCwd,
					trustedProjectCwd: roots.baseCwd,
					env: { VERTEX_API_KEY: "vtx" },
				}),
			/names the model without a provider/,
		);
		const named = withProfileDirs({ project: "---\nmodel: gemini/gemini-2.5-flash\n---\n" });
		assert.deepEqual(
			resolveModelWithEnv({
				baseCwd: named.baseCwd,
				trustedProjectCwd: named.baseCwd,
				env: { VERTEX_API_KEY: "vtx", DEEPSEEK_API_KEY: "sk" },
			}).env,
			{ VERTEX_API_KEY: "vtx" },
		);
	});

	void it("a direct ref binds to its provider and never inherits profile env", () => {
		const roots = withProfileDirs({
			project: "---\nmodel: qwen3-32b\nenv: |\n  OPENAI_BASE_URL=http://other/v1\n  OPENAI_API_KEY=k\n---\n",
			modelsStore: {
				deepseek: { models: [{ id: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com", provider: "deepseek" }] },
			},
			auth: { deepseek: { key: "sk-auth" } },
		});

		const resolved = resolveModelWithEnv({
			override: "deepseek/deepseek-v4-flash:high",
			baseCwd: roots.baseCwd,
			trustedProjectCwd: roots.baseCwd,
			env: { OPENAI_BASE_URL: "https://unrelated.example/v1", OPENAI_API_KEY: "x" },
		});

		assert.equal(resolved.model, "deepseek-v4-flash");
		assert.equal(resolved.thinking, "high");
		assert.deepEqual(resolved.env, { OPENAI_BASE_URL: "https://api.deepseek.com", OPENAI_API_KEY: "sk-auth" });
		assert.deepEqual(
			resolveModelWithEnv({
				override: "deepseek/deepseek-v4-flash",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: { DEEPSEEK_API_KEY: "sk-mine" },
			}).env,
			{ OPENAI_BASE_URL: "https://api.deepseek.com", OPENAI_API_KEY: "sk-mine" },
		);
	});

	void it("a direct ref with a tagged, slashed model id finds its exact pi endpoint", () => {
		const roots = withProfileDirs({
			modelsJson: {
				providers: {
					vllm: {
						baseUrl: "http://vllm-default/v1",
						models: [{ id: "Qwen/Qwen3-32B:latest", baseUrl: "http://vllm-qwen/v1", apiKey: "k" }],
					},
				},
			},
		});

		const resolved = resolveModelWithEnv({
			override: "vllm/Qwen/Qwen3-32B:latest:low",
			baseCwd: roots.baseCwd,
			trustedProjectCwd: roots.baseCwd,
			env: EMPTY_ENV,
		});

		assert.equal(resolved.model, "Qwen/Qwen3-32B:latest");
		assert.equal(resolved.thinking, "low");
		assert.deepEqual(resolved.env, { OPENAI_BASE_URL: "http://vllm-qwen/v1", OPENAI_API_KEY: "k" });
	});

	void it("a pi-defined endpoint beats the provider-specific export; the export supplies the key", () => {
		const roots = withProfileDirs({
			modelsJson: { providers: { deepseek: { baseUrl: "https://my-deepseek-proxy.example/v1" } } },
		});

		assert.deepEqual(
			resolveModelWithEnv({
				override: "deepseek/deepseek-v4-flash",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: { DEEPSEEK_API_KEY: "sk-mine" },
			}).env,
			{ OPENAI_BASE_URL: "https://my-deepseek-proxy.example/v1", OPENAI_API_KEY: "sk-mine" },
		);
	});

	void it("a fixed-provider ref never falls through to an unrelated generic export", () => {
		const roots = withProfileDirs({});
		assert.throws(
			() =>
				resolveModelWithEnv({
					override: "deepseek/deepseek-v4-flash",
					baseCwd: roots.baseCwd,
					trustedProjectCwd: roots.baseCwd,
					env: { OPENAI_BASE_URL: "https://unrelated.example/v1", OPENAI_API_KEY: "x" },
				}),
			(error: Error) => {
				assert.ok(error instanceof VerifierProfileError);
				assert.match(error.message, /provider "deepseek"/);
				assert.match(error.message, /DEEPSEEK_API_KEY/);

				return true;
			},
		);
	});

	void it("resolves the exact model's endpoint and never borrows another model's URL", () => {
		const roots = withProfileDirs({
			modelsJson: {
				providers: {
					acme: {
						baseUrl: "https://provider-default.example/v1",
						apiKey: "provider-key",
						models: [{ id: "model-a", baseUrl: "https://a.example/v1" }],
					},
					opencode: { models: [{ id: "free", baseUrl: "https://free.example/v1" }] },
				},
			},
			modelsStore: {
				opencode: { models: [{ id: "other", baseUrl: "https://other.example/v1" }] },
			},
		});

		assert.deepEqual(
			resolveModelWithEnv({
				override: "acme/model-a",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: EMPTY_ENV,
			}).env,
			{
				OPENAI_BASE_URL: "https://a.example/v1",
				OPENAI_API_KEY: "provider-key",
			},
		);
		assert.deepEqual(
			resolveModelWithEnv({
				override: "acme/model-z",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: EMPTY_ENV,
			}).env,
			{
				OPENAI_BASE_URL: "https://provider-default.example/v1",
				OPENAI_API_KEY: "provider-key",
			},
		);
		assert.deepEqual(
			resolveModelWithEnv({
				override: "opencode/free",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: EMPTY_ENV,
			}).env,
			{
				OPENAI_BASE_URL: "https://free.example/v1",
			},
		);
		assert.throws(
			() =>
				resolveModelWithEnv({
					override: "opencode/missing",
					baseCwd: roots.baseCwd,
					trustedProjectCwd: roots.baseCwd,
					env: EMPTY_ENV,
				}),
			/no usable endpoint/,
		);
	});

	void it("an unknown provider uses the exported generic door; nothing exported fails closed", () => {
		const roots = withProfileDirs({});
		assert.deepEqual(
			resolveModelWithEnv({
				override: "vllm/qwen-logprob",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: { OPENAI_BASE_URL: "http://localhost:8000/v1" },
			}).env,
			{ OPENAI_BASE_URL: "http://localhost:8000/v1" },
		);
		assert.throws(
			() =>
				resolveModelWithEnv({
					override: "madeup/foo",
					baseCwd: roots.baseCwd,
					trustedProjectCwd: roots.baseCwd,
					env: EMPTY_ENV,
				}),
			/no usable endpoint/,
		);
	});

	void it("a provider entry with an empty baseUrl is not a usable door", () => {
		const roots = withProfileDirs({
			project: "---\nmodel: acme/m\n---\n",
			modelsJson: { providers: { acme: { baseUrl: "" } } },
		});

		assert.deepEqual(
			resolveModelWithEnv({
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: { OPENAI_BASE_URL: "http://generic/v1" },
			}).env,
			{ OPENAI_BASE_URL: "http://generic/v1" },
		);
	});

	void it("$ENV and !command apiKeys are not passed through raw; the auth-store key is used instead", () => {
		const roots = withProfileDirs({
			modelsJson: { providers: { acme: { baseUrl: "https://acme/v1", apiKey: "$ACME_SECRET" } } },
			auth: { acme: { key: "sk-authstore" } },
		});

		assert.deepEqual(
			resolveModelWithEnv({
				override: "acme/anything",
				baseCwd: roots.baseCwd,
				trustedProjectCwd: roots.baseCwd,
				env: EMPTY_ENV,
			}).env,
			{
				OPENAI_BASE_URL: "https://acme/v1",
				OPENAI_API_KEY: "sk-authstore",
			},
		);
	});

	void it("skips malformed pi config entries instead of failing, and still finds the valid one", () => {
		const roots = withProfileDirs({
			modelsJson: {
				providers: {
					acme: {
						apiKey: 7,
						models: [
							null,
							"junk",
							{ id: "m", baseUrl: 5 },
							{ id: "m", baseUrl: "" },
							{ id: "m", baseUrl: "https://good/v1" },
						],
					},
					broken: { models: "not-an-array", baseUrl: "https://broken-default/v1" },
				},
			},
			modelsStore: { acme: { models: [{ id: "only-in-store", baseUrl: "https://store/v1" }] } },
		});

		const resolve = (override: string) =>
			resolveModelWithEnv({ override, baseCwd: roots.baseCwd, trustedProjectCwd: roots.baseCwd, env: EMPTY_ENV }).env;

		assert.deepEqual(resolve("acme/m"), { OPENAI_BASE_URL: "https://good/v1" });
		assert.deepEqual(resolve("broken/x"), { OPENAI_BASE_URL: "https://broken-default/v1" });
		assert.deepEqual(resolve("acme/only-in-store"), { OPENAI_BASE_URL: "https://store/v1" });
	});

	void it("a bare value names a profile (project over global)", () => {
		const roots = withProfileDirs({ global: "---\nmodel: deepseek/global-fast\n---\n" });
		writeProfile(roots, "project", "fast", "---\nmodel: deepseek/proj-fast\nthinking: low\n---\n");

		const resolved = resolveModelWithEnv({
			override: "fast",
			baseCwd: roots.baseCwd,
			trustedProjectCwd: roots.baseCwd,
			env: { DEEPSEEK_API_KEY: "sk" },
		});

		assert.equal(resolved.model, "proj-fast");
		assert.equal(resolved.thinking, "low");
		assert.deepEqual(resolved.env, { DEEPSEEK_API_KEY: "sk" });
	});
});
