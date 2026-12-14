import { readFileSync, writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { createPanelCollapse, type PanelName } from "../panel-collapse.ts";
import { assert, describe, it, join, usePrivateAgentDir } from "../../../test/support/index.ts";
import { recordingUi } from "../../../test/support/extension-context.ts";

usePrivateAgentDir();

const KEYS = { agents: "agentsWidgetCollapsed", jobs: "jobsWidgetCollapsed" } as const;

const others = fc.dictionary(
	fc.string({ maxLength: 8 }).filter((name) => name !== KEYS.agents && name !== KEYS.jobs),
	fc.jsonValue({ maxDepth: 2 }),
	{ maxKeys: 5 },
);

const saved = fc.record({
	agents: fc.option(fc.boolean(), { nil: undefined }),
	jobs: fc.option(fc.boolean(), { nil: undefined }),
});

void describe("panel collapse state in pi-subagents.json (properties)", () => {
	void it("keeps every other key of the file, and a new process reads back the state the toggles saved", () => {
		fc.assert(
			fc.property(
				others,
				saved,
				fc.array(fc.constantFrom<PanelName>("agents", "jobs"), { maxLength: 6 }),
				(rest, start, toggles) => {
					const dir = process.env.PI_CODING_AGENT_DIR ?? "";
					const file = join(dir, "pi-subagents.json");
					const ui = recordingUi();

					writeFileSync(file, JSON.stringify({ ...rest, [KEYS.agents]: start.agents, [KEYS.jobs]: start.jobs }));
					const collapse = createPanelCollapse(() => dir);

					collapse.load("agents", ui);
					collapse.load("jobs", ui);

					for (const panel of toggles) collapse.toggle(panel, ui);

					const restarted = createPanelCollapse(() => dir);

					restarted.load("agents", ui);
					restarted.load("jobs", ui);

					for (const panel of ["agents", "jobs"] as const) {
						const flips = toggles.filter((toggled) => toggled === panel).length;

						assert.equal(restarted.isCollapsed(panel), (start[panel] ?? false) !== (flips % 2 === 1), panel);
					}

					const written = JSON.parse(readFileSync(file, "utf8"));

					for (const [name, value] of Object.entries(JSON.parse(JSON.stringify(rest))))
						assert.deepEqual(written[name], value, name);
					assert.deepEqual(ui.notifications, []);
				},
			),
		);
	});
});
