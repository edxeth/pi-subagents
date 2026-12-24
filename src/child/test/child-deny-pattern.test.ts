import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import childExtension from "../subagent-done.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { startSession, stopSession } from "../../../test/support/extension-load.ts";

const otherExtensionTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "lookup_docs",
		label: "Lookup docs",
		description: "Another extension's tool that a deny-tools pattern names.",
		parameters: Type.Object({}),
		execute: () => Promise.resolve({ content: [{ type: "text" as const, text: "ran" }], details: undefined }),
	});
};

void describe("deny-tools * patterns in PI_DENY_TOOLS keep a matched tool out of a child's active tools", () => {
	afterEach(() => {
		delete process.env.PI_DENY_TOOLS;
	});

	for (const pattern of ["lookup_*", "lookup*", "*_docs"]) {
		void it(`keeps a tool named lookup_docs inactive under PI_DENY_TOOLS=${pattern}`, async () => {
			process.env.PI_DENY_TOOLS = pattern;
			const session = await startSession([otherExtensionTool, childExtension], createTestDir());

			try {
				assert.ok(session.getToolDefinition("lookup_docs"), "the other extension's tool is registered");
				assert.equal(session.getActiveToolNames().includes("lookup_docs"), false);
				assert.equal(session.getActiveToolNames().includes("read"), true);
			} finally {
				await stopSession(session);
			}
		});
	}
});
