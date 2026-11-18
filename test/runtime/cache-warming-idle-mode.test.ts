// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheWarmingSession } from "../support/cache-warming-session.ts";

const REFRESH_MS = 270_000;

for (const cacheWarming of ["unset", "idle", "off"] as const) {
	void test(`with cacheWarming ${cacheWarming}, a settled parent waiting on an async child gets no delegated refresh and no warning`, async (t) => {
		const h = await cacheWarmingSession(t, { cacheWarming });

		if (cacheWarming === "unset") assert.equal(h.settings.getCacheWarmingMode(), "idle", "Pi 1.5.1's default");
		await h.tick(REFRESH_MS);
		assert.equal(
			h.manager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage").length,
			0,
		);
		assert.deepEqual(h.notices, [], "nothing is disabled, so nothing is reported");
		assert.equal(h.warmer.status.state, "inactive");
	});
}

void test("with cacheWarming streaming, the same wait gets the delegated refresh and Pi 1.5.1's helpers load", async (t) => {
	const h = await cacheWarmingSession(t, { cacheWarming: "streaming" });

	await h.tick(REFRESH_MS);
	assert.equal(h.calls.length, 2, "one delegated refresh");
	assert.deepEqual(h.notices, []);
});
