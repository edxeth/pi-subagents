import { describe, it } from "node:test";
import * as fc from "fast-check";
import type { Usage } from "@earendil-works/pi-ai";
import { billedUsage, sumPiCountedUsage } from "../run-usage.ts";
import type { JsonValue } from "../session-json.ts";
import { assert } from "../../../test/support/index.ts";

const piUsageTotals: {
	getUsageCostBreakdown(entries: readonly object[]): Array<{ key: string; cost: number; tokens: number }>;
	combineUsage(first: Usage, second: Usage): Usage;
} = await import(new URL("./core/usage-totals.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);

const counter = fc.integer({ min: 0, max: 50_000 });
const price = fc.double({ min: 0, max: 5, noNaN: true, noDefaultInfinity: true });

const spentUsage: fc.Arbitrary<Usage> = fc
	.record(
		{
			input: counter,
			output: counter,
			cacheRead: counter,
			cacheWrite: counter,
			cacheWrite1h: counter,
			reasoning: counter,
			imageOutput: counter,
			totalTokens: counter,
			cost: fc.record(
				{
					input: price,
					output: price,
					cacheRead: price,
					cacheWrite: price,
					total: price,
					totalFromProvider: fc.boolean(),
				},
				{ requiredKeys: ["input", "output", "cacheRead", "cacheWrite", "total"] },
			),
		},
		{ requiredKeys: ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] },
	)
	.map((value) => value satisfies Usage);

const freeUsage = fc.boolean().map(
	(totalFromProvider) =>
		({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider },
		}) satisfies Usage,
);

const usage = fc.oneof(spentUsage, freeUsage);

const provider = fc.constantFrom("anthropic", "openai");
const model = fc.constantFrom("m1", "m2");

const entry = fc.oneof(
	fc.record({
		type: fc.constant("message"),
		message: fc.record(
			{ role: fc.constant("assistant"), provider, model, responseModel: model, usage, content: fc.constant([]) },
			{ requiredKeys: ["role", "provider", "model", "usage", "content"] },
		),
	}),
	fc.record({
		type: fc.constant("usage"),
		kind: fc.constantFrom("cache_warm", "subagent"),
		provider,
		model,
		usage,
	}),
	fc.record({
		type: fc.constant("message"),
		message: fc.record({ role: fc.constant("toolResult"), usage }, { requiredKeys: ["role"] }),
	}),
	fc.record({ type: fc.constantFrom("compaction", "branch_summary"), usage }, { requiredKeys: ["type"] }),
	fc.record({
		type: fc.constant("message"),
		message: fc.record({ role: fc.constant("user"), content: fc.constant("hi") }),
	}),
	fc.record({ type: fc.constant("custom"), customType: fc.constant("state"), data: fc.constant({}) }),
);

interface StoredEntry {
	type: string;
	provider?: string;
	model?: string;
	usage?: Usage;
	message?: { role: string; provider?: string; model?: string; responseModel?: string; usage?: Usage };
}

function piKey(value: StoredEntry) {
	if (value.type === "usage") return `${value.provider}/${value.model}`;

	if (value.type === "message" && value.message?.role === "assistant")
		return `${value.message.provider}/${value.message.responseModel ?? value.message.model}`;

	return value.usage || value.message?.usage ? "Tools/summaries" : undefined;
}

function sourceUsage(value: StoredEntry) {
	return value.type === "message" ? value.message?.usage : value.usage;
}

void describe("a child run's usage, summed per provider and model", () => {
	void it("gives Pi's per-model breakdown and totals of the run, field by field, also when summed in parts", () => {
		fc.assert(
			fc.property(fc.array(entry, { maxLength: 25 }), fc.nat(), (generated, cut) => {
				const run: StoredEntry[] = JSON.parse(JSON.stringify(generated));
				const stored: JsonValue[] = JSON.parse(JSON.stringify(generated));
				const at = run.length === 0 ? 0 : cut % (run.length + 1);
				const records = billedUsage(sumPiCountedUsage(stored.slice(at), sumPiCountedUsage(stored.slice(0, at))));

				const recorded = records.map((record) => ({ type: "usage", kind: "subagent", ...record }));
				assert.deepEqual(piUsageTotals.getUsageCostBreakdown(recorded), piUsageTotals.getUsageCostBreakdown(run));

				const expected = new Map<string, Usage>();

				for (const value of run) {
					const key = piKey(value);
					const part = sourceUsage(value);

					if (!key || !part) continue;
					const sum = expected.get(key);
					expected.set(key, sum ? piUsageTotals.combineUsage(sum, part) : part);
				}

				const kept = [...expected].filter(
					([, sum]) => sum.cost.total > 0 || sum.input + sum.output + sum.cacheRead + sum.cacheWrite > 0,
				);

				assert.deepEqual(
					records.map((record) => [`${record.provider}/${record.model}`, record.usage]),
					kept,
				);
			}),
		);
	});
});
