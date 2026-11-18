import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as TypeboxValue from "typebox/value";

import subagentsExtension from "./subagents.ts";
import { provideHostTypebox } from "./tools/optional-dependency.ts";

export default function combinedExtension(pi: ExtensionAPI) {
	provideHostTypebox({ Type, Value: TypeboxValue });
	subagentsExtension(pi);
}
