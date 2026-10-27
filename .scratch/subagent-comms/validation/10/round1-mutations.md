# Round 1 deliberate mutations of src/runtime/attention-alerts.ts (each reverted)

Command per mutation: `.scratch/subagent-comms/validation/10/run-focused.sh test/runtime/attention-alerts.test.ts test/runtime/attention-alerts-escape.test.ts` (failing test names and totals). The result-content fix (P2) has its red run in round1-red-result-content.txt: the old text-only digest is the mutation.

## M1 reshow before a settle

```
✖ ends the Escape stop at a session boundary: a new session's alerts wake it (64.6359ms)
ℹ fail 6
ℹ pass 8
  ✖ keeps the Escape stop across /reload: the next extension instance wakes no one until the next run (127.508356ms)
  ✖ records a consumed alert once and never shows it again after the run settles (217.604748ms)
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (124.884383ms)
  ✖ records an alert that Escape cleared from the queue after the run settles, without a turn and charged once (316.955236ms)
  ✖ records an alert without a turn after the user stopped the run with Escape, until the next run (129.551381ms)
```

## M2 never confirm recorded alerts

```
ℹ fail 2
ℹ pass 12
  ✖ records a consumed alert once and never shows it again after the run settles (229.194642ms)
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (188.974673ms)
```

## M3 reload ends the Escape stop

```
ℹ fail 2
ℹ pass 12
  ✖ keeps the Escape stop across /reload: the next extension instance wakes no one until the next run (127.175553ms)
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (185.993315ms)
```

## M4 reshow with a wake

```
ℹ fail 2
ℹ pass 12
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (187.09165ms)
  ✖ records an alert that Escape cleared from the queue after the run settles, without a turn and charged once (313.462548ms)
```

## M5 no settle mark

```
ℹ fail 2
ℹ pass 12
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (190.169802ms)
  ✖ records an alert that Escape cleared from the queue after the run settles, without a turn and charged once (382.238544ms)
```

