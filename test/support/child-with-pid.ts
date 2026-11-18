import { ChildProcess } from "node:child_process";

export class ChildWithPid extends ChildProcess {
	override readonly pid: number;

	constructor(pid: number) {
		super();
		this.pid = pid;
	}
}
