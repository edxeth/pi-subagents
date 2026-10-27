# Defects found by the final live matrix

None. No run contradicted the contract: ADR 0006, the README sections on messaging, questions and observation, and the ticket acceptance criteria.

Every failure in the first runs had a harness cause, recorded in README.md:

- `test:e2e-live-comms-matrix` (a) nested on and (c) standalone on, all three models: the expectations predated ticket 15's durable turn. Fixed in 254d56411. On and the new sync mode pass for all three models.
- `test:e2e-live-child-message` sync-on, glm and opus: same cause. Fixed in 8a31924b3.
- `test:e2e-live-question` on and off, glm and opus: same cause. Fixed in 7dbaa0ebb.
- `test:live-herdr-child-message`, glm, run 1: the parent Pi did not start within the script's 30 s startup wait while the machine was loaded. The rerun alone passed.

There were no provider errors, so no rerun was for a provider error.
