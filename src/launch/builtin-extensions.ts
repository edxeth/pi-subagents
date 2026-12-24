import { VERSION } from "@earendil-works/pi-coding-agent";
import { getImpliedBuiltinExtensions, supportsBuiltinToolPolicy } from "../tools/builtin-extension-policy.ts";
import { childRunsParentPi } from "./process/child-command.ts";

export function shouldApplyBuiltinToolPolicy(piVersion: string = VERSION) {
	return childRunsParentPi() && supportsBuiltinToolPolicy(piVersion);
}

export function addImpliedBuiltinExtensions(
	extensions: string[] | undefined,
	tools: string | undefined,
	denied: ReadonlySet<string>,
	piVersion?: string,
) {
	if (extensions === undefined || !shouldApplyBuiltinToolPolicy(piVersion)) return extensions;
	const missing = getImpliedBuiltinExtensions(tools, denied).filter((spec) => !extensions.includes(spec));

	return missing.length === 0 ? extensions : [...extensions, ...missing];
}
