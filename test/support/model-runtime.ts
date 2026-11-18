import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export async function createIsolatedModelRuntime() {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-test-models-"));

	process.on("exit", () => {
		rmSync(dir, { recursive: true, force: true });
	});

	return ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
}
