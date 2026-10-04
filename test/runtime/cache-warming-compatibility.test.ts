import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";
import { cacheWarmingSession } from "../support/cache-warming-session.ts";

test("missing or mismatched installed cache contracts disable only the supplement", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cache-contract-"));
	const previous = process.env.PI_PACKAGE_DIR;
	try {
		process.env.PI_PACKAGE_DIR = dir;
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ version: "different-runtime" }),
		);
		const mismatch = loadNativeCacheSupport();
		assert.equal(mismatch.kind, "unsupported");
		if (mismatch.kind === "unsupported")
			assert.match(mismatch.reason, /do not match/);
		// A distinct package path avoids Node's package.json require cache.
		const matching = join(dir, "matching");
		mkdirSync(join(matching, "dist/core"), { recursive: true });
		writeFileSync(
			join(matching, "package.json"),
			JSON.stringify({ version: VERSION }),
		);
		writeFileSync(
			join(matching, "dist/core/cache-warmer.js"),
			"module.exports = {};\n",
		);
		process.env.PI_PACKAGE_DIR = matching;
		const missing = loadNativeCacheSupport();
		assert.equal(missing.kind, "unsupported");
		if (missing.kind === "unsupported")
			assert.match(missing.reason, /interfaces are unavailable/);
	} finally {
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(loadNativeCacheSupport().kind, "supported");
});

test("an unavailable runtime interception surface leaves normal Pi requests working and warns once", async (t) => {
	const descriptor = Object.getOwnPropertyDescriptor(
		ModelRuntime.prototype,
		"streamSimple",
	);
	assert.ok(descriptor);
	Object.defineProperty(ModelRuntime.prototype, "streamSimple", {
		...descriptor,
		writable: false,
	});
	try {
		const h = await cacheWarmingSession(t);
		await h.tick(270_000);
		assert.equal(h.calls.length, 1);
		assert.equal(
			h.settings.getCacheWarmingMode(),
			"streaming",
			"do not change Pi's mode on fallback",
		);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0], /native cache warming behavior is unchanged/);
		await h.session.prompt("Another normal parent request.");
		await h.tick(270_000);
		assert.equal(h.calls.length, 2);
		assert.equal(h.notices.length, 1);
	} finally {
		Object.defineProperty(ModelRuntime.prototype, "streamSimple", descriptor);
	}
});
