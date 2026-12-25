import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ModelLookup = Pick<ExtensionContext["modelRegistry"], "find">;

// WARNING: a transcript can name its model with or without its provider, a launch as provider/model:thinking; an id that holds a colon of its own is looked up whole first.
export function registeredContextWindow(models: ModelLookup | undefined, model: string, statedProvider?: string) {
	const provider = statedProvider || model.slice(0, Math.max(0, model.indexOf("/")));

	if (!provider) return undefined;
	const id = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;

	for (const candidate of new Set([id, id.replace(/:[^:]+$/, "")])) {
		const found = candidate ? models?.find(provider, candidate) : undefined;

		if (found) return found.contextWindow;
	}

	return undefined;
}
