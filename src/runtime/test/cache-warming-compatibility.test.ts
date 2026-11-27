// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../../../test/support/index.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { loadNativeCacheSupport } from "../cache-warming-runtime.ts";
import { cacheWarmingSession, modelRuntimePrototype } from "../../../test/support/cache-warming-session.ts";

void test("missing or mismatched installed cache contracts disable only the supplement", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cache-contract-"));
	const previous = process.env.PI_PACKAGE_DIR;

	try {
		process.env.PI_PACKAGE_DIR = dir;
		writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "different-runtime" }));
		const mismatch = loadNativeCacheSupport();
		assert.equal(mismatch.kind, "unsupported");

		if (mismatch.kind === "unsupported") assert.match(mismatch.reason, /do not match/);
		const matching = join(dir, "matching");
		mkdirSync(join(matching, "dist/core"), { recursive: true });
		writeFileSync(join(matching, "package.json"), JSON.stringify({ version: VERSION }));
		writeFileSync(join(matching, "dist/core/cache-warmer.js"), "module.exports = {};\n");
		process.env.PI_PACKAGE_DIR = matching;
		const missing = loadNativeCacheSupport();
		assert.equal(missing.kind, "unsupported");

		if (missing.kind === "unsupported") assert.match(missing.reason, /interfaces are unavailable/);
	} finally {
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}

	assert.equal(loadNativeCacheSupport().kind, "supported");
});

void test("the installed Pi is supported and the warm notice follows notices.cacheWarming, not the cache-miss notice", () => {
	const compatibility = loadNativeCacheSupport();
	assert.deepEqual(compatibility.kind === "unsupported" ? compatibility.reason : "supported", "supported");

	if (compatibility.kind !== "supported") return;
	const { native } = compatibility;
	assert.equal(native.showCacheWarmingNotices({ notices: { cacheWarming: true, cacheMisses: false } }), true);
	assert.equal(native.showCacheWarmingNotices({ notices: { cacheWarming: false, cacheMisses: true } }), false);
	assert.equal(native.showCacheWarmingNotices({}), false, "Pi shows no warm notice by default");
});

void test("an unavailable runtime interception surface leaves normal Pi requests working and warns once", async (t) => {
	const h = await cacheWarmingSession(t, { runtimePrototype: modelRuntimePrototype({ writable: false }) });
	await h.tick(270_000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.settings.getCacheWarmingMode(), "streaming", "do not change Pi's mode on fallback");
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0], /native cache warming behavior is unchanged/);
	await h.session.prompt("Another normal parent request.");
	await h.tick(270_000);
	assert.equal(h.calls.length, 2);
	assert.equal(h.notices.length, 1);
});

void test("under Pi's default idle mode, broken helpers are neither loaded nor reported", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cache-idle-"));
	const previous = process.env.PI_PACKAGE_DIR;
	const loads = Symbol.for("pi-subagents/test/cache-warmer-idle-loads");
	const loadCount = () => Object.getOwnPropertyDescriptor(globalThis, loads)?.value ?? 0;

	mkdirSync(join(dir, "dist/core"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ version: VERSION }));
	writeFileSync(
		join(dir, "dist/core/cache-warmer.js"),
		`const key = Symbol.for("pi-subagents/test/cache-warmer-idle-loads");\nglobalThis[key] = (globalThis[key] ?? 0) + 1;\nmodule.exports = {};\n`,
	);

	try {
		process.env.PI_PACKAGE_DIR = dir;
		const h = await cacheWarmingSession(t, { cacheWarming: "unset" });
		await h.tick(270_000);
		assert.equal(loadCount(), 0, "idle mode has no delegated supplement to load helpers for");
		assert.deepEqual(h.notices, []);
	} finally {
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

void test("native cache helpers load on the first parent request, not at extension startup", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cache-lazy-"));
	const previous = process.env.PI_PACKAGE_DIR;
	const loads = Symbol.for("pi-subagents/test/cache-warmer-loads");
	const loadCount = () => Object.getOwnPropertyDescriptor(globalThis, loads)?.value ?? 0;
	let loadsBeforeRequest: number | undefined;

	mkdirSync(join(dir, "dist/core"), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ version: VERSION }));
	writeFileSync(
		join(dir, "dist/core/cache-warmer.js"),
		`const key = Symbol.for("pi-subagents/test/cache-warmer-loads");\nglobalThis[key] = (globalThis[key] ?? 0) + 1;\nmodule.exports = {};\n`,
	);

	try {
		process.env.PI_PACKAGE_DIR = dir;

		const h = await cacheWarmingSession(t, {
			extension: (pi) => {
				pi.on("agent_start", () => {
					loadsBeforeRequest ??= loadCount();
				});
			},
		});

		assert.equal(loadsBeforeRequest, 0, "extension load and session start must not load the helpers");
		assert.equal(loadCount(), 1);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0], /cache helper interfaces are unavailable/);
	} finally {
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
