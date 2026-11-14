import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * An offline model runtime whose auth and model stores live in a private temp folder, removed when the process
 * exits. Pi's defaults read (and, when missing, create) `~/.pi/agent/auth.json` and read the developer's
 * `models.json`, so a fixture built on them depends on the machine.
 */
export async function createIsolatedModelRuntime(): Promise<ModelRuntime> {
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
