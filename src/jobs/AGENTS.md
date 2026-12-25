# src/jobs/AGENTS.md

- A pid or a process group id alone proves nothing, because the kernel reuses them. Signal a group only while a recorded member (pid and start time, `birthState` in `background-job-group.ts`) is seen in it, and treat a pid listed with another birth as unproven, never as gone (`background-job-sweep.ts`, `started-jobs.ts`, `background-jobs.ts`).
