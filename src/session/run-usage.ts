import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";
import { sessionSidecarPath } from "./session-sidecars.ts";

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

export const PI_SUBAGENT_RUN_USAGE_FILE = "PI_SUBAGENT_RUN_USAGE_FILE";

// WARNING: one file per launched process (ADR 0010): a report of an earlier or overlapping process never matches this one.
export function newRunUsageFile(sessionFile: string) {
	return `${sessionSidecarPath(sessionFile, "run-usage")}-${randomUUID()}`;
}

export function runUsageFilesOf(launchEnv: Readonly<Record<string, string>>) {
	const file = launchEnv[PI_SUBAGENT_RUN_USAGE_FILE];

	return file ? [file] : [];
}

// WARNING: a report that a process wrote after its parent stopped watching it is never collected; the next launch of the session removes it.
export function removeRunUsageFiles(sessionFile: string) {
	const prefix = basename(sessionSidecarPath(sessionFile, "run-usage"));
	let names: string[];

	try {
		names = readdirSync(dirname(sessionFile));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}

	for (const file of names) {
		if (file.startsWith(prefix)) rmSync(join(dirname(sessionFile), file), { force: true });
	}
}

export function sumPiCountedUsage(entries: readonly JsonValue[], earlier: readonly ModelUsage[] = []) {
	const sums = new Map(earlier.map((sum) => [`${sum.provider}/${sum.model}`, sum]));

	for (const entry of entries) {
		const source = isJsonObject(entry) ? piCountedUsageOf(entry) : undefined;

		if (!source) continue;
		const key = `${source.provider}/${source.model}`;
		const sum = sums.get(key);
		sums.set(key, sum ? { ...sum, usage: addUsage(sum.usage, source.usage) } : source);
	}

	return [...sums.values()];
}

// WARNING: filter only the final sums: a dropped zero sum would change the totalFromProvider of a later one.
export function billedUsage(sums: readonly ModelUsage[]) {
	return sums.filter(hasUsage);
}
