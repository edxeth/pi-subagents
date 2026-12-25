import { buildIdentityBlock } from "../prep.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

void describe("buildIdentityBlock", () => {
	void it("joins the agent body and system prompt, dropping blank parts", () => {
		assert.equal(buildIdentityBlock({ body: "BODY" }, "PROMPT"), "BODY\n\nPROMPT");
		assert.equal(buildIdentityBlock({ body: "BODY" }, undefined), "BODY");
		assert.equal(buildIdentityBlock(null, "PROMPT"), "PROMPT");
		assert.equal(buildIdentityBlock({ body: "   " }, "PROMPT"), "PROMPT");
		assert.equal(buildIdentityBlock(null, undefined), "");
	});
});
