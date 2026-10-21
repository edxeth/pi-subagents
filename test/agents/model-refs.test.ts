import { assertModelAllowed, buildModelRef, splitModelRef } from "../../src/agents/model-refs.ts";
import { assert, describe, it } from "../support/index.ts";

/**
 * Pi's thinking levels as of Pi 1.2: `ModelThinkingLevelSchema` in pi-ai and
 * `VALID_THINKING_LEVELS` in pi-coding-agent's CLI argument parser. A colon
 * suffix is a thinking level only when it is one of these words.
 */
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Colon tags that real model IDs carry (Ollama, OpenRouter, dated builds) plus near-misses of level words. */
const NON_LEVEL_SUFFIXES = ["latest", "32b", "free", "exacto", "1017", "High", "ultra", "none", ""];

/** Model IDs, each without a trailing thinking level. */
const UNSUFFIXED_MODEL_IDS = [
	"provider/model",
	"provider/model:32b",
	"openrouter/org/model:free",
	"bare-model",
	"bare:latest",
];

/** A resolved model and its separate thinking level. */
const parts = (model: string, thinking?: string) => ({ model, thinking });

/** A registry that holds one model whose ID ends with a thinking word. */
const isRegistered = (ref: string) => ref === "synthetic/engine:high" || ref === "engine:high";

void describe("model refs with tagged model IDs", () => {
	void it("splits off a suffix only when it is a Pi thinking level", () => {
		for (const model of UNSUFFIXED_MODEL_IDS) {
			for (const thinking of PI_THINKING_LEVELS) {
				assert.deepEqual(splitModelRef(`${model}:${thinking}`), { model, thinking }, `${model}:${thinking}`);
			}

			for (const suffix of NON_LEVEL_SUFFIXES) {
				const ref = `${model}:${suffix}`;
				assert.deepEqual(splitModelRef(ref), { model: ref }, ref);
			}

			assert.deepEqual(splitModelRef(model), { model }, model);
		}
	});

	void it("keeps an exact registered model ID whole even when it ends with a thinking word", () => {
		assert.deepEqual(splitModelRef("synthetic/engine:high", isRegistered), { model: "synthetic/engine:high" });
		assert.deepEqual(splitModelRef("engine:high", isRegistered), { model: "engine:high" });
		assert.deepEqual(splitModelRef("synthetic/engine:high:low", isRegistered), {
			model: "synthetic/engine:high",
			thinking: "low",
		});
		assert.deepEqual(splitModelRef("synthetic/other:high", isRegistered), {
			model: "synthetic/other",
			thinking: "high",
		});
	});

	void it("appends a separate thinking level to a tagged model and round-trips through the split", () => {
		for (const model of UNSUFFIXED_MODEL_IDS) {
			for (const thinking of PI_THINKING_LEVELS) {
				const ref = buildModelRef(model, thinking);
				assert.equal(ref, `${model}:${thinking}`);
				assert.deepEqual(splitModelRef(ref ?? ""), { model, thinking });
			}
		}
	});

	void it("lets a final thinking suffix on the model win over the separate thinking value", () => {
		assert.equal(buildModelRef("synthetic/engine:1017:low", "high"), "synthetic/engine:1017:low");
		assert.equal(buildModelRef("synthetic/engine:latest", "low"), "synthetic/engine:latest:low");
		assert.equal(buildModelRef("synthetic/engine:high", "low", isRegistered), "synthetic/engine:high:low");
	});

	void it("compares allowlist entries as exact model identities", () => {
		// README "allowed-models": `provider/model` admits any thinking level of that model only; a tag names a different model.
		assert.doesNotThrow(() => assertModelAllowed(parts("ollama/qwen3", "high"), "ollama/qwen3", "agent"));
		assert.throws(
			() => assertModelAllowed(parts("ollama/qwen3:32b"), "ollama/qwen3", "agent"),
			/Model 'ollama\/qwen3:32b' is not allowed for agent 'agent'/,
		);
		assert.throws(
			() => assertModelAllowed(parts("ollama/qwen3:32b", "high"), "ollama/qwen3", "agent"),
			/is not allowed/,
		);
		assert.doesNotThrow(() => assertModelAllowed(parts("ollama/qwen3:32b"), "ollama/qwen3:32b", "agent"));
		assert.doesNotThrow(() => assertModelAllowed(parts("ollama/qwen3:32b", "high"), "ollama/qwen3:32b", "agent"));
		assert.doesNotThrow(() => assertModelAllowed(parts("ollama/qwen3:32b", "low"), "ollama/qwen3:32b:low", "agent"));
		assert.throws(
			() => assertModelAllowed(parts("ollama/qwen3:32b", "high"), "ollama/qwen3:32b:low", "agent"),
			/Model 'ollama\/qwen3:32b:high' is not allowed/,
		);
	});

	void it("reads registered model IDs in the allowlist through the registry", () => {
		assert.doesNotThrow(() =>
			assertModelAllowed(parts("synthetic/engine:high", "low"), "synthetic/engine:high", "agent", [], isRegistered),
		);
		assert.doesNotThrow(() =>
			assertModelAllowed(parts("synthetic/engine:high"), "synthetic/engine:high", "agent", [], isRegistered),
		);
		assert.throws(
			() => assertModelAllowed(parts("synthetic/engine", "low"), "synthetic/engine:high", "agent", [], isRegistered),
			/is not allowed/,
		);
	});

	void it("keeps an untagged model at a thinking level apart from a registered tag with the same text", () => {
		// `synthetic/engine` at level `high` and the registered model `synthetic/engine:high` join to the same text.
		assert.doesNotThrow(() =>
			assertModelAllowed(parts("synthetic/engine", "high"), "synthetic/engine", "agent", [], isRegistered),
		);
		assert.throws(
			() => assertModelAllowed(parts("synthetic/engine:high"), "synthetic/engine", "agent", [], isRegistered),
			/Model 'synthetic\/engine:high' is not allowed/,
		);

		const implicitDefault = [parts("synthetic/engine", "high")];
		assert.doesNotThrow(() =>
			assertModelAllowed(parts("synthetic/engine", "high"), "other/model", "agent", implicitDefault, isRegistered),
		);
		assert.throws(
			() => assertModelAllowed(parts("synthetic/engine:high"), "other/model", "agent", implicitDefault, isRegistered),
			/Allowed models: synthetic\/engine:high, other\/model\./,
		);
	});
});
