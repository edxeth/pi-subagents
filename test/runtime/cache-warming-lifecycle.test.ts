import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { cacheWarmingSession } from "../support/cache-warming-session.ts";

void test("SDK settlement with a reconstructed roster warms without another parent turn or tool execution", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.settings.getCacheWarmingMode(), "streaming");
	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 1);
	await h.runtime.setRuntimeApiKey("offline", "fresh-offline-key");
	await h.tick(269_000);
	assert.equal(h.calls.length, 1);
	await h.tick(1000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.calls[1].options.apiKey, "fresh-offline-key");
	assert.deepEqual(h.calls[1].context, h.calls[0].context);
	assert.equal(h.session.isIdle, true);
	assert.equal(h.state.toolExecutions, 1, "a warm-response tool call is never executed");
	assert.equal(
		h.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent_cache_warm_usage")
			.length,
		1,
	);
});

void test("editing an old custom roster invalidates the semantic prefix", async (t) => {
	const h = await cacheWarmingSession(t);
	h.manager.appendContextEdit(h.rosterId, { content: "Changed roster" });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "request-changed",
	});
});

void test("new operator input replaces the old request schedule without blocking the parent", async (t) => {
	const h = await cacheWarmingSession(t);
	await h.tick(200_000);
	await h.session.prompt("New task.");
	assert.equal(h.session.isIdle, true);
	assert.equal(h.calls.length, 2);
	await h.tick(70_000);
	assert.equal(h.calls.length, 2, "old request's deadline was cancelled");
	await h.tick(200_000);
	assert.equal(h.calls.length, 3);
});

void test("Escape cancels the supplemental schedule without consuming the key", async (t) => {
	const h = await cacheWarmingSession(t);
	assert.equal(h.escape(), undefined);
	await h.session.extensionRunner.emit({ type: "agent_settled" });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

for (const type of [
	"session_before_compact",
	"session_compact",
	"session_before_tree",
	"session_tree",
	"session_before_switch",
	"session_before_fork",
	"model_select",
	"thinking_level_select",
] as const) {
	void test(`${type} invalidates capture before a later settlement`, async (t) => {
		const h = await cacheWarmingSession(t);
		// SAFETY: This controlled loader installs only our lifecycle handlers.
		// These cancellation handlers intentionally read no event payload fields,
		// so the minimal payload omits the real event's required data.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the payload-carrying members are unread by these handlers.
		await h.session.extensionRunner.emit({ type } as Extract<ExtensionEvent, { type: typeof type }>);
		await h.session.extensionRunner.emit({ type: "agent_settled" });
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
	});
}

for (const reason of ["quit", "reload", "new", "resume", "fork"] as const) {
	void test(`${reason} shutdown cancels replay even with a stale coordinator stop mark`, async (t) => {
		const h = await cacheWarmingSession(t);
		h.state.legacyStop = true;
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason });
		await h.session.extensionRunner.emit({ type: "agent_settled" });
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
	});
}

void test("legacy coordinator-only shutdown preserves the settled wait", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.legacyStop = true;
	// SAFETY: Older Pi versions omit reason for the coordinator-only stop.
	// The production handler explicitly supports that legacy event shape.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above; the legacy shape predates the required reason field.
	await h.session.extensionRunner.emit({ type: "session_shutdown" } as Extract<
		ExtensionEvent,
		{ type: "session_shutdown" }
	>);
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.state.legacyStop, true, "the main subagents handler owns consuming the stop mark");
});

void test("module replacement cancels replay even without another lifecycle event", async (t) => {
	const h = await cacheWarmingSession(t);
	h.lifetime.abort();
	h.lifetime.abort();
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

void test("an aborted boundary cannot rearm the last captured request", async (t) => {
	const h = await cacheWarmingSession(t);
	await h.session.extensionRunner.emitBoundary({ type: "agent_before_settle", outcome: "aborted" }, () => {
		const projection = h.manager.buildSessionProjection();

		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages: [],
			pendingMessages: [],
			canContinue: false,
		};
	});
	await h.session.extensionRunner.emit({ type: "agent_settled" });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
});

void test("an adapter veto or persisted mode change suppresses the settled replay", async (t) => {
	const h = await cacheWarmingSession(t);
	h.state.veto = true;
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.warmer.status, {
		state: "inactive",
		reason: "provider-veto",
	});
	h.state.veto = false;
	await h.session.prompt("New task.");
	h.settings.setCacheWarmingMode("off");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
});
