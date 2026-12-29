import { holdInterrupt } from "../../src/messaging/run-interrupt.ts";

export function holdTestInterrupt(letterId = "m-0000a1b2") {
	holdInterrupt({
		by: "parent",
		letterId,
		at: Date.now(),
		stopped: [],
		message: {
			customType: "subagent_message",
			content: "Check the lint output.",
			display: true,
			details: {
				letterId,
				kind: "interrupt",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: undefined,
			},
		},
	});
}
