import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

function isExecutableFile(path: string) {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);

		return true;
	} catch {
		return false;
	}
}

// WARNING: scan PATH, never run `command -v`: roster builds and screen polls ask this, and it must start no process.
export function findOnPath(command: string) {
	return process.env.PATH?.split(delimiter)
		.map((folder) => resolve(folder, command))
		.find(isExecutableFile);
}
