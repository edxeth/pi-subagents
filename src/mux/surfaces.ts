import type { ParentClosePolicy } from "../types.ts";
import { requireMux } from "./core.ts";
import { createHerdrCoreChildSurface } from "./herdr-core-placement.ts";
import type { HerdrPlacementPolicy } from "./herdr-placement-policy.ts";

export interface SurfaceCreationOptions {
	/** Where the child opens; the parent's PI_SUBAGENT_HERDR_PLACEMENT when absent. */
	policy?: HerdrPlacementPolicy;
	/** Without a policy from the caller, the child ends with its parent: the default parent-close-policy. */
	parentClosePolicy?: ParentClosePolicy;
}

/** Start a child's herdr-core terminal; throws the setup hint outside a herdr-core terminal. */
export async function createSurface(name: string, options?: SurfaceCreationOptions): Promise<string> {
	requireMux();

	return createHerdrCoreChildSurface(name, {
		parentClosePolicy: options?.parentClosePolicy ?? "terminate",
		policy: options?.policy,
	});
}
