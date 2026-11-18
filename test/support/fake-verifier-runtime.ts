import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LLM_VERIFIER_VERSION } from "../../src/vf/verifier/venv.ts";
import { installFakeLibrary, writeFakeVenv } from "./fake-verifier-python.ts";
import { createTestDir } from "./fixture-kit.ts";

export { writeFakeProvisioners } from "./fake-verifier-python.ts";

let sharedRoot: string | undefined;

export function fakeVerifierRuntimeRoot() {
	if (sharedRoot) return sharedRoot;

	const root = join(createTestDir(), "verifier-runtime");
	const venvDir = join(root, "venv");
	mkdirSync(root, { recursive: true });
	writeFakeVenv(venvDir);
	installFakeLibrary(venvDir, LLM_VERIFIER_VERSION);
	writeFileSync(
		join(root, "marker.json"),
		`${JSON.stringify({ version: LLM_VERIFIER_VERSION, provisioner: "fake", createdAt: new Date(0).toISOString() })}\n`,
	);
	sharedRoot = root;

	return root;
}

export function pointAtFakeVerifierRuntime() {
	const root = fakeVerifierRuntimeRoot();
	process.env.PI_SUBAGENT_LLM_VERIFIER_VENV = root;

	return root;
}
