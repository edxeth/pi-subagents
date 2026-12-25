import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentConfigDir, trustedProjectAgentsDir } from "../agents/config-dir.ts";

export function findAgentAsset(
	kind: "criteria" | "verifiers",
	name: string,
	baseCwd: string,
	trustedProjectCwd: string | null,
) {
	const projectDir = trustedProjectAgentsDir(baseCwd, trustedProjectCwd, kind);
	const globalDir = join(getAgentConfigDir(), "agents", kind);
	const tried = (projectDir === null ? [globalDir] : [projectDir, globalDir]).map((dir) => join(dir, `${name}.md`));

	return { path: tried.find((path) => existsSync(path)), tried };
}
