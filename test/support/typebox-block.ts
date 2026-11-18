import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDir } from "./fixture-kit.ts";

const run = promisify(execFile);

/**
 * Blocks every first-party resolution of `typebox` in a child process through
 * the real native module loaders (CJS require and ESM import) — no Pi import
 * aliases involved. Resolutions whose importing module is outside this
 * package's own source (SDK dependencies such as pi-ai, which ships its own
 * typebox dependency) still resolve, so the probe exercises exactly the
 * documented boundary: this package's own graph must not require typebox
 * before the optional loader falls back. The failure shape matches what Node
 * itself throws, so the optional loader must classify it as a missing package.
 */
const BLOCK_TYPEBOX_PRELOAD = `
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
const root = process.env.TYPEBOX_BLOCK_ROOT.replace(/\\/+$/, "");
function parentIsFirstParty(parentURL) {
	if (!root || !parentURL || !parentURL.startsWith("file:")) return false;
	const parentPath = fileURLToPath(parentURL);
	return parentPath.startsWith(root + "/") && !parentPath.startsWith(root + "/node_modules/");
}
registerHooks({
	resolve(specifier, context, next) {
		if ((specifier === "typebox" || specifier.startsWith("typebox/")) && parentIsFirstParty(context.parentURL)) {
			const failure = new Error("Cannot find package '" + specifier + "'");
			failure.code = "MODULE_NOT_FOUND";
			throw failure;
		}
		return next(specifier, context);
	},
});
`;

/**
 * Runs one probe script in a child process whose first-party `typebox`
 * resolutions fail like a missing package. The probe receives the repo root
 * URL as its last argument so it can import first-party sources by URL.
 */
export async function runTypeboxBlockedProbe(probe: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
	const dir = createTestDir();
	const preloadPath = join(dir, "preload.mjs");
	const probePath = join(dir, "probe.mjs");
	writeFileSync(preloadPath, BLOCK_TYPEBOX_PRELOAD);
	writeFileSync(probePath, probe);

	const REPO_ROOT = new URL("../..", import.meta.url);
	const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, TYPEBOX_BLOCK_ROOT: REPO_ROOT.pathname };

	try {
		const { stdout } = await run(process.execPath, ["--import", preloadPath, probePath, REPO_ROOT.href], {
			env: childEnv,
			cwd: dir,
		});

		return stdout;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
