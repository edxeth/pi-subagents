import type { ParentClosePolicy } from "../types.ts";
import { requireMux } from "./core.ts";
import { createHerdrCoreChildSurface } from "./herdr-core-placement.ts";
import type { HerdrPlacementPolicy } from "./herdr-placement-policy.ts";

export interface SurfaceCreationOptions {
	policy?: HerdrPlacementPolicy;
	parentClosePolicy?: ParentClosePolicy;
}

export async function createSurface(name: string, options?: SurfaceCreationOptions) {
	requireMux();

	return createHerdrCoreChildSurface(name, {
		parentClosePolicy: options?.parentClosePolicy ?? "terminate",
		policy: options?.policy,
	});
}
