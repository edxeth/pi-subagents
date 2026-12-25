import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SubagentContextUsage {
	tokens: number;
	contextWindow: number;
	percent: number;
}

export function usableContextUsage(ctx: Pick<ExtensionContext, "getContextUsage">) {
	const usage = ctx.getContextUsage();

	if (!usage || usage.tokens === null || usage.percent === null) return undefined;
	const { tokens, contextWindow, percent } = usage;

	if (![tokens, contextWindow, percent].every(Number.isFinite) || tokens < 0 || contextWindow <= 0) return undefined;

	return { tokens, contextWindow, percent } satisfies SubagentContextUsage;
}
