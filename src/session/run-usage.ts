import { existsSync, readFileSync } from "node:fs";
import type { Usage } from "@earendil-works/pi-ai";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";

export interface ModelUsage {
	provider: string;
	model: string;
	usage: Usage;
}

// WARNING: Pi's /session files usage without a model under "Tools/summaries"; the same key keeps the parent's rows like the child's.
const PI_SUMMARIES_ROW = { provider: "Tools", model: "summaries" } as const;

const OPTIONAL_COUNTERS = ["cacheWrite1h", "reasoning", "imageOutput"] as const;

function count(value: JsonValue | undefined) {
	return readJsonNumber(value) ?? 0;
}

function readUsage(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const cost = isJsonObject(value.cost) ? value.cost : {};
	const totalFromProvider = readJsonBoolean(cost.totalFromProvider);

	const usage: Usage = {
		input: count(value.input),
		output: count(value.output),
		cacheRead: count(value.cacheRead),
		cacheWrite: count(value.cacheWrite),
		totalTokens: count(value.totalTokens),
		cost: {
			input: count(cost.input),
			output: count(cost.output),
			cacheRead: count(cost.cacheRead),
			cacheWrite: count(cost.cacheWrite),
			total: count(cost.total),
		},
	};

	if (totalFromProvider !== undefined) usage.cost.totalFromProvider = totalFromProvider;

	for (const counter of OPTIONAL_COUNTERS) {
		const tokens = readJsonNumber(value[counter]);

		if (tokens !== undefined) usage[counter] = tokens;
	}

	return usage;
}

function addUsage(sum: Usage, part: Usage) {
	const combined: Usage = {
		input: sum.input + part.input,
		output: sum.output + part.output,
		cacheRead: sum.cacheRead + part.cacheRead,
		cacheWrite: sum.cacheWrite + part.cacheWrite,
		totalTokens: sum.totalTokens + part.totalTokens,
		cost: {
			input: sum.cost.input + part.cost.input,
			output: sum.cost.output + part.cost.output,
			cacheRead: sum.cost.cacheRead + part.cost.cacheRead,
			cacheWrite: sum.cost.cacheWrite + part.cost.cacheWrite,
			total: sum.cost.total + part.cost.total,
			totalFromProvider: sum.cost.totalFromProvider === true && part.cost.totalFromProvider === true,
		},
	};

	for (const counter of OPTIONAL_COUNTERS) {
		if (sum[counter] !== undefined || part[counter] !== undefined)
			combined[counter] = (sum[counter] ?? 0) + (part[counter] ?? 0);
	}

	return combined;
}

function name(value: JsonValue | undefined) {
	return readJsonString(value) ?? "unknown";
}

function piCountedUsageOf(entry: JsonObject) {
	const message = entry.type === "message" && isJsonObject(entry.message) ? entry.message : undefined;

	if (message?.role === "assistant") {
		const usage = readUsage(message.usage);

		return usage && { provider: name(message.provider), model: name(message.responseModel ?? message.model), usage };
	}

	if (entry.type === "usage") {
		const usage = readUsage(entry.usage);

		return usage && { provider: name(entry.provider), model: name(entry.model), usage };
	}

	const summarized =
		message?.role === "toolResult"
			? message.usage
			: entry.type === "compaction" || entry.type === "branch_summary"
				? entry.usage
				: undefined;

	const usage = readUsage(summarized);

	return usage && { ...PI_SUMMARIES_ROW, usage };
}

function hasUsage({ usage }: ModelUsage) {
	return usage.cost.total > 0 || usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0;
}

function parseLine(line: string) {
	try {
		return parseJson(line) satisfies JsonValue;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

export function readRunUsage(sessionFile: string, fromLine: number) {
	if (!existsSync(sessionFile)) return undefined;

	const lines = readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter((line) => line.trim());

	const sums = new Map<string, ModelUsage>();

	// WARNING: Pi's session loader skips a malformed line, and launch entry counts count it; skip it here too.
	for (const line of lines.slice(fromLine)) {
		const entry = parseLine(line);
		const source = isJsonObject(entry) ? piCountedUsageOf(entry) : undefined;

		if (!source) continue;
		const key = `${source.provider}/${source.model}`;
		const sum = sums.get(key);
		sums.set(key, sum ? { ...sum, usage: addUsage(sum.usage, source.usage) } : source);
	}

	return { toLine: lines.length, records: [...sums.values()].filter(hasUsage) };
}
