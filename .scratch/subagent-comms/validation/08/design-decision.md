# Ticket 08: two design decisions, re-checked against ADR 0006

## 1. How a child's question finds its path (ADR 0006, "Questions", check 4)

ADR text: "the path, from the parent's state": a print-mode parent, a parent in a sync wait for this child, or a parent with no running process takes the ask-and-end path; otherwise the live path. "Heartbeats: presence comes from process liveness and the `.exit` sidecar" ("Out of scope").

Previous design (commit 9939124c3): the child wrote the question as a letter and waited 2 s for a receipt. `declined` meant ask-and-end; no receipt within 2 s meant "no running process", and the child took the letter back and ended its run. A parent that is alive but busy without a run (a compaction, or a session that holds letters while it is not idle and has no run) writes no receipt for longer than 2 s, so its child's run ended. That violates the contract: a live parent that is busy must not end its child. Evidence: `red-previous-design.txt` (the busy-parent test fails on 9939124c3: the result is the ask-and-end text "your parent has no running process that reads its messages").

What the child knows about its parent: `PI_SUBAGENT_PARENT_INBOX`, `PI_SUBAGENT_PARENT_AGENT`, `PI_SUBAGENT_PARENT_SESSION` (not for `standalone` children), the rules. No pid was passed. `process.ppid` is not the parent for an interactive child (the mux shell is), so it is no evidence. The parent's `.exit` sidecar exists only when the parent is itself a child, and it is not cleared reliably across a resume.

Decision:
- The launching process passes its pid in `PI_SUBAGENT_PARENT_PID` (`src/runtime/parent-process.ts`, added to `parentIdentityEnv`, so launch, resume and the timeout wrap-up restart all set it). The child takes the ask-and-end path for "no running process" only on positive evidence: `process.kill(pid, 0)` fails with ESRCH. Then no letter is written; the question travels only in the outcome. EPERM counts as alive; a missing or malformed value is no evidence.
- The receipt round trip stays for the two states only the parent's receiver knows: it waits for this child (`awaited`) or runs in print mode. It declines the question unshown (`src/runtime/question-intake.ts`).
- No receipt within the wait, parent alive: the live path. The letter waits in the parent's inbox, the question is open, and the child keeps working. If the parent later declines it or never answers, the open-question check at the normal end of the run records "needs input" with the question, so the question is never lost.
- The parent's exit sidecar is not used: the pid covers the parent that exited, and a parent resumed by the grandparent runs in a new process whose receiver does not know this child (it would drop the letter), so the old pid being dead correctly selects ask-and-end.
- Withdraw race: the child takes a letter back only by the same atomic rename a claim uses. When the call is stopped (abort) before any receipt, the child withdraws; if the parent claimed first, the child waits for the receipt that follows the claim: "accepted" (or none yet) keeps the question open, "declined" records nothing (the operator stopped the call). When the parent's pid dies during the wait, the child withdraws and takes the ask-and-end path, unless the parent claimed first (then live). A late "accepted" after a lost withdraw is therefore never treated as ask-and-end, and a withdrawn letter is never shown.
- Limit: a reused pid reads as alive; the question then waits in the inbox and still reaches the parent through the open-question check at the end of the run.

Tests: `test/tools/child-question.test.ts` (live; declined awaited and print with the real parent receiver; no running process; busy parent; stop before and after the parent's claim; second question; dropped; unsupported targets), `test/launch/parent-inbox-env.test.ts` (the pid at launch, resume and wrap-up).

## 2. Ask-and-end while the operator holds the pane

ADR "Operator takeover" rows: while the operator holds the pane there is no automatic outcome; the forced exit and the open-question check do not run; `/auto-exit` re-arms both. "Questions": "An operator takeover suppresses the forced exit; `/auto-exit` re-arms it."

Kept: ask-and-end records the "needs input" outcome (so a later close or kill reports it, row 2) but neither requests a shutdown nor arms the forced exit while the operator holds the pane; an attended interactive child (no auto-exit) is the operator's from the start. `caller_ping` called `ctx.shutdown` even then; the ADR rows support the change. `/auto-exit` re-arms the forced exit when an outcome is recorded.

Tests: `test/tools/question-outcome.test.ts` ("with the operator holding the pane, records the outcome but neither shuts down nor exits; /auto-exit re-arms", "in an attended interactive child ...", "does not run while the operator holds the pane; /auto-exit brings it back").

## 3. A reply answers the question when it is shown, not when it is claimed

ADR "Questions": "A reply marks its question answered when the receiver claims the reply letter." The brief asks for "when shown, not when dropped". A claimed letter that the receiver's intake drops (a budget, the size) is claimed but never reaches the model, so counting it as an answer would end the run as "completed" without the answer. The child's receiver marks the question answered after it shows the reply (`noteShownLetter` in `message-receiver.ts`). Tests: the two reply cases in `test/tools/question-outcome.test.ts`. The ADR line should say "shows" instead of "claims"; I did not edit the ADR's decision text.

## 4. The question is reserved before anything is awaited (repair round 1)

Review finding (P1): the child recorded its open question only after the receipt wait. Pi runs the tool calls of one response in parallel, so two questions in one batch both saw no open question and both went out (the later one overwrote the earlier), and a reply the child's receiver showed before the call returned was undone when the call then recorded the question.

Kept: `src/tools/child-question.ts` creates the letter id and records the open question synchronously, before any await; the letter goes out under that id (`OutgoingMessage.id` in `message-sender.ts`, `askParent` in `question-sender.ts`). The call never records the question again, so a reply shown during the wait stays an answer. A refused path or a thrown error withdraws the reservation (`withdrawOpenQuestion`, which clears only that id). A `subagent_done` in the same batch as a pending question now sees the question open, which is the ADR's "needs input". Tests: test/tools/question-batch-session.test.ts "two questions in one batch: ..." (real Pi SDK session, parallel tool execution), test/tools/question-outcome.test.ts "a reply the child shows before its question call returns closes the question, ...".

## 5. Recovery decides an unprocessed question; it replays an accepted one (repair round 1)

Review finding (P1): a question claimed by a parent's receiver that crashed before its intake was taken over at receiver start by `claimed-letter-recovery.ts` and shown, without the decline. A print-mode or awaited parent then showed it as a letter, and the child, which got no receipt, stayed on the live path and ended with the same question in "needs input".

The two states differ only in whether intake accepted the letter before the crash, and the receipt cannot tell (the sender deletes it when it reads it). Kept: intake marks a question's claim as accepted before it shows it (`claimed/<file>.accepted`, `markClaimAccepted` in `src/session/inbox.ts`; its name matches no letter pattern, and `deleteClaimedLetter` removes it with the letter). At recovery, `recoveredLetter` in `question-intake.ts` declines an unmarked question with the intake rule (delete, `declined` receipt), and lets every other letter through, an accepted question included, which is shown again as before (no new receipt). Only questions are marked: no other kind has a path decision at intake. ADR 0006 "Recover" names the exception. Tests: test/tools/child-question.test.ts "ask and end after a crash: a parent in a sync wait for this child ..." and "... in print mode ..." (the child's outcome is "needs input", the parent shows no letter), "after a crash, a question the parent had already accepted is shown again, not declined", "a parent that accepts a question marks its claim accepted ...".

## 6. No property-based test

The repository declares no property-testing library (`package.json` devDependencies), and a new testing dependency is not added unilaterally. The state with invariants here (one open question per member; the reservation; the accepted mark on a claim; the precedence rows) is covered by deterministic regressions at the public boundaries: the real child extension, the real parent receiver, a real Pi SDK session for the parallel batch, and the background watcher, with one deliberate mutation per fix in `mutations.txt` (round 1).
