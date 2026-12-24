import { MESSAGE_RULES_SECTION, topLevelMessageRulesSection } from "../message-rules-section.ts";
import { assert, describe, it } from "../../../../test/support/index.ts";

void describe("top-level message rules section", () => {
	void it("is set for the top-level session, left to the child graph in a spawning subagent that also runs the top-level graph, and absent with messaging off", () => {
		assert.match(topLevelMessageRulesSection({})[MESSAGE_RULES_SECTION] ?? "", /^- Messages from other agents/);
		assert.deepEqual(topLevelMessageRulesSection({ PI_SUBAGENT_SESSION: "/s/child.jsonl" }), {});
		assert.deepEqual(topLevelMessageRulesSection({ PI_SUBAGENT_DISABLE_MESSAGING: "1" }), {});
	});
});
