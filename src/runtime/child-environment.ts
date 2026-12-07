const CHILD_IDENTITY_KEYS = [
	"PI_SUBAGENT_AGENT",
	"PI_SUBAGENT_PARENT_SESSION",
	"PI_SUBAGENT_NAME",
	"PI_SUBAGENT_SESSION",
	"PI_SUBAGENT_SURFACE",
] as const;

export function isSubagentChildEnvironment(env: Readonly<Record<string, string | undefined>> = process.env) {
	return CHILD_IDENTITY_KEYS.some((key) => (env[key]?.trim() ?? "") !== "");
}
