// Resolve hook for round-2 evidence: run a suite against the installed Pi 1.4.0 instead of the checkout's Pi.
// It maps @earendil-works/* and typebox imports from outside the global install to the global install.
import { pathToFileURL } from "node:url";

const GLOBAL_MODULES = "/home/devkit/.bun/install/global/node_modules/";

const globalParent = pathToFileURL(`${GLOBAL_MODULES}_resolve-from-global.js`).href;

export async function resolve(specifier, context, next) {
	const piImport = specifier.startsWith("@earendil-works/") || specifier === "typebox" || specifier.startsWith("typebox/");

	if (piImport && !context.parentURL?.startsWith(`file://${GLOBAL_MODULES}`)) {
		return next(specifier, { ...context, parentURL: globalParent });
	}

	return next(specifier, context);
}
