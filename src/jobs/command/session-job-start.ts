import { join } from "node:path";
import { jobRecordsDir } from "../background-job-records.ts";
import { jobLogFileName, startInJobLogFolder } from "../log/job-log-folders.ts";

interface JobPlace {
	recordsDir: string;
	logPathFor: (id: string) => string;
}

export function startInSessionLogFolder<T>(sessionId: string, cwd: string, start: (place: JobPlace) => T) {
	const recordsDir = jobRecordsDir(cwd);

	return startInJobLogFolder(sessionId, recordsDir, (chosen) =>
		start({ recordsDir, logPathFor: (id) => join(chosen, jobLogFileName(id)) }),
	);
}
