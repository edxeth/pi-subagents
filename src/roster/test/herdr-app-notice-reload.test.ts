import { assert, describe, it } from "../../../test/support/index.ts";
import { noticeHiddenInteractiveAgents } from "../herdr-app-notice.ts";

type NoticeModule = typeof import("../herdr-app-notice.ts");

const reloaded: NoticeModule = await import(new URL("../herdr-app-notice.ts?after-reload", import.meta.url).href);

void describe("Herdr app notice across /reload", () => {
	void it("is not shown again by a fresh copy of the module for the same session", () => {
		const shown: string[] = [];

		const notify = (message: string) => {
			shown.push(message);

			return true;
		};

		assert.notEqual(reloaded.noticeHiddenInteractiveAgents, noticeHiddenInteractiveAgents, "a separate module copy");
		noticeHiddenInteractiveAgents("session-a", ["worker"], notify);
		reloaded.noticeHiddenInteractiveAgents("session-a", ["worker"], notify);
		reloaded.noticeHiddenInteractiveAgents("session-b", ["worker"], notify);

		assert.equal(shown.length, 2);
		assert.match(shown[0] ?? "", /to use worker\./);
	});
});
