import { traceSubagentLaunch } from "../trace.ts";
import { isJsonObject } from "../session/session-json.ts";
import { runCliAsync, runCliJsonAsync, stringField } from "./herdr-cli.ts";
import { findOnPath } from "./runtime-probe.ts";

const TAB_RENAME_WAIT_MS = 3000;

const TAB_RENAME_POLL_MS = 200;

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

async function showsAppTab(tab: string) {
	const reply = await runCliJsonAsync("herdr-app", "ls", ["ls"]);
	const spaces = Array.isArray(reply.spaces) ? reply.spaces : [];

	return spaces.some(
		(space) =>
			isJsonObject(space) &&
			Array.isArray(space.tabs) &&
			space.tabs.some((candidate) => isJsonObject(candidate) && stringField(candidate, "id") === tab),
	);
}

export async function nameHerdrAppTabWhenShown(tab: string, title: string) {
	if (!findOnPath("herdr-app")) {
		traceSubagentLaunch("herdr-core.tab-title-skipped", { tab, reason: "herdr-app is not on PATH" });

		return;
	}

	try {
		const deadline = Date.now() + TAB_RENAME_WAIT_MS;

		// oxlint-disable-next-line no-await-in-loop -- each look follows the previous one: the app adopts the tab asynchronously.
		while (!(await showsAppTab(tab))) {
			if (Date.now() >= deadline) throw new Error(`the app did not show tab ${tab} within ${TAB_RENAME_WAIT_MS} ms`);
			// oxlint-disable-next-line no-await-in-loop -- the poll interval itself.
			await sleep(TAB_RENAME_POLL_MS);
		}

		await runCliAsync("herdr-app", "do tab.rename", ["do", "tab.rename", "--id", tab, "--name", title]);
	} catch (error) {
		traceSubagentLaunch("herdr-core.tab-title-failed", {
			tab,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
