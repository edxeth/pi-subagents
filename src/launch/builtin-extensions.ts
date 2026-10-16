import { VERSION } from "@earendil-works/pi-coding-agent";
import { getImpliedBuiltinExtensions, supportsBuiltinToolPolicy } from "../tools/builtin-extension-policy.ts";
import { childRunsParentPi } from "./child-command.ts";

/**
 * Whether the built-in tool policy (implied `builtin:*` extensions and the MCP
 * selection warnings) applies to children. It needs the `--tools` rules of Pi
 * 1.0.4 or later, and it needs the child to run the parent's Pi so the parent's
 * `VERSION` is the child's. Anything else keeps launch arguments exactly as the
 * agent file spells them.
 *
 * `piVersion` is a seam for tests; production callers use the running Pi's `VERSION`.
 */
export function shouldApplyBuiltinToolPolicy(piVersion: string = VERSION): boolean {
	return childRunsParentPi() && supportsBuiltinToolPolicy(piVersion);
}

/**
 * The child's `extensions:` list plus the built-in extensions its effective
 * `tools:` value implies. Only a defined list (`extensions: none` or a list)
 * changes: with `extensions:` omitted or `all`, Pi already loads the built-ins.
 * Explicit entries stay, and implied ones are appended once.
 */
export function addImpliedBuiltinExtensions(
	extensions: string[] | undefined,
	tools: string | undefined,
	denied: ReadonlySet<string>,
	piVersion?: string,
): string[] | undefined {
	if (extensions === undefined || !shouldApplyBuiltinToolPolicy(piVersion)) return extensions;
	const missing = getImpliedBuiltinExtensions(tools, denied).filter((spec) => !extensions.includes(spec));

	return missing.length === 0 ? extensions : [...extensions, ...missing];
}
