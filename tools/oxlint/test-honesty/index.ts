import { eslintCompatPlugin } from "@oxlint/plugins";
import { noFixedSleepAnywhereRule } from "./no-fixed-sleep-anywhere.ts";
import { noReplacedDependenciesRule } from "./no-replaced-dependencies.ts";
import { noTestTimeLimitsRule } from "./no-test-time-limits.ts";

export default eslintCompatPlugin({
	meta: { name: "test-honesty" },
	rules: {
		"no-replaced-dependencies": noReplacedDependenciesRule,
		"no-fixed-sleep-anywhere": noFixedSleepAnywhereRule,
		"no-test-time-limits": noTestTimeLimitsRule,
	},
});
