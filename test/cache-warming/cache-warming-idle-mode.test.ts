// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheWarmingSession } from "../support/cache-warming-session.ts";

const REFRESH_MS = 270_000;

for (const cacheWarming of ["unset", "idle", "off"] as const) {
	void test(`with cacheWarming ${cacheWarming}, a settled parent waiting on an async child gets no delegated refresh and no warning`, async (t) => {
		const h = await cacheWarmingSession(t, { cacheWarming });

		if (cacheWarming === "unset") assert.equal(h.settings.getCacheWarmingMode(), "idle", "Pi's default");
		await h.tick(REFRESH_MS);
		assert.deepEqual(h.recordedWarms(), { native: 0, delegated: 0, undrawn: 0 });
		assert.deepEqual(h.notices, [], "nothing is disabled, so nothing is reported");
		assert.equal(h.warmer.status.state, "inactive");
	});
}
