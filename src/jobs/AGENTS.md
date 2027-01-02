# src/jobs/AGENTS.md

- A pid or a process group id alone proves nothing, because the kernel reuses them. Signal a group only while the job's guard holds it (`guardHoldsGroup`, `job-guard.ts`) or, without a guard, while a recorded member (pid and start time, `birthState` in `background-job-group.ts`) is seen in it, and treat a pid listed with another birth as unproven, never as gone (`background-job-sweep.ts`, `started-jobs.ts`, `background-jobs.ts`).
