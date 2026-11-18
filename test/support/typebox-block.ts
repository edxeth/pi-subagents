import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestDir } from "./fixture-kit.ts";

const run = promisify(execFile);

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

export async function runTypeboxBlockedProbe(probe: string, env: NodeJS.ProcessEnv = {}) {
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
