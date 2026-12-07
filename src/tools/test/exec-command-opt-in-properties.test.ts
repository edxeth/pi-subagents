import * as fc from "fast-check";
import { assert, describe, it } from "../../../test/support/index.ts";
import { execCommandOptedIn, execCommandOptInEnv } from "../policy.ts";

const NAMES = ["exec_command", "Exec_command", "exec_commands", "exec", "bash", "read", "codemode", "subagent"];

const DENY_ENTRIES = new Map([
	["exec_command", true],
	["exec_*", true],
	["*", true],
	["*_command", true],
	["e*d", true],
	["exec", false],
	["exec_commands", false],
	["Exec_*", false],
	["bash", false],
	["subagent", false],
]);

const padded = (name: string) =>
	fc.tuple(fc.constantFrom("", " ", "  ", "\t"), fc.constantFrom("", " ", "\t")).map(([a, b]) => `${a}${name}${b}`);

const listEntry = fc.oneof(fc.constantFrom(...NAMES), fc.constantFrom("exec_*", "*", "*command", "exec*"));

const modifier = fc.tuple(fc.constantFrom("+", "-"), fc.constantFrom(...NAMES));

const denyList = fc.array(fc.constantFrom(...DENY_ENTRIES.keys()), { maxLength: 4 });

function deniedByOracle(denied: string[]) {
	return denied.some((entry) => DENY_ENTRIES.get(entry) === true);
}

function modifierOracle(entries: Array<[string, string]>) {
	const active = new Set<string>();

	for (const [sign, name] of entries) {
		if (sign === "+") active.add(name);
		else active.delete(name);
	}

	return active.has("exec_command");
}

void describe("exec_command opt-in rule over generated tools: and deny-tools values", () => {
	void it("opts in from an allowlist exactly when one entry is the exact name and no deny entry matches it", () => {
		fc.assert(
			fc.property(fc.array(listEntry, { minLength: 1, maxLength: 6 }), denyList, (entries, denied) => {
				const tools = entries.join(", ");
				const expected = entries.includes("exec_command") && !deniedByOracle(denied);

				assert.equal(execCommandOptedIn(tools, denied), expected, `${tools} / deny ${denied.join(",")}`);
			}),
		);
	});

	void it("reads whitespace around allowlist entries the way the launch does", () => {
		fc.assert(
			fc.property(fc.array(fc.constantFrom(...NAMES).chain(padded), { minLength: 1, maxLength: 6 }), (entries) => {
				const expected = entries.some((entry) => entry.trim() === "exec_command");

				assert.equal(execCommandOptedIn(entries.join(","), []), expected, entries.join(","));
			}),
		);
	});

	void it("opts in from +name/-name entries exactly when exec_command is in the final selection", () => {
		fc.assert(
			fc.property(fc.array(modifier, { minLength: 1, maxLength: 8 }), denyList, (entries, denied) => {
				const tools = entries.map(([sign, name]) => `${sign}${name}`).join(", ");
				const expected = modifierOracle(entries) && !deniedByOracle(denied);

				assert.equal(execCommandOptedIn(tools, denied), expected, `${tools} / deny ${denied.join(",")}`);
			}),
		);
	});

	void it("passes the opt-in only to a child that cannot spawn, and blank otherwise", () => {
		fc.assert(
			fc.property(
				fc.array(listEntry, { minLength: 1, maxLength: 6 }),
				denyList,
				fc.boolean(),
				(entries, denied, spawningAllowed) => {
					const tools = entries.join(", ");
					const spawns = spawningAllowed && !denied.some((entry) => ["*", "subagent"].includes(entry));
					const expected = !spawns && entries.includes("exec_command") && !deniedByOracle(denied) ? "1" : "";

					assert.deepEqual(execCommandOptInEnv(tools, denied, spawningAllowed), { PI_SUBAGENT_EXEC_COMMAND: expected });
				},
			),
		);
	});
});
