import { eslintCompatPlugin } from "@oxlint/plugins";
import { noFixedSleepAnywhereRule } from "./no-fixed-sleep-anywhere.ts";
import { noReplacedDependenciesRule } from "./no-replaced-dependencies.ts";
import { noTestTimeLimitsRule } from "./no-test-time-limits.ts";

/**
 * Test-honesty rules for this node:test repository: no replaced shared dependencies, no fixed sleeps, no per-test time
 * limits. Each rule checks test code only (`test-code.ts`). `@interfere/landmines` covers similar ground for
 * Vitest and Jest; these rules cover the node:test forms it does not see.
 */
export default eslintCompatPlugin({
	meta: { name: "test-honesty" },
	rules: {
		"no-replaced-dependencies": noReplacedDependenciesRule,
		"no-fixed-sleep-anywhere": noFixedSleepAnywhereRule,
		"no-test-time-limits": noTestTimeLimitsRule,
	},
});
