import { fileURLToPath } from "node:url";
import { nodeScriptArgv } from "../../process/script-argv.ts";

const RUN_CHILD_PATH = fileURLToPath(new URL("./run-child.mjs", import.meta.url));

export function runChildArgv(capsulePath: string) {
	return nodeScriptArgv(RUN_CHILD_PATH, [capsulePath]);
}
