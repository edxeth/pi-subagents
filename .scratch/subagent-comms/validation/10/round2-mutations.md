# Round 2 deliberate mutations of src/runtime/attention-alerts.ts (each reverted)

Command per mutation: `.scratch/subagent-comms/validation/10/run-focused.sh test/runtime/attention-alerts.test.ts test/runtime/attention-alerts-escape.test.ts` (failing test names and totals).

## R2-M1 every mode records an aborted run's alerts again

```
ℹ fail 2
ℹ pass 18
  ✖ leaves an alert that a print abort kept in the queue to the next run: recorded once (196.831398ms)
  ✖ leaves an alert that a rpc abort kept in the queue to the next run: recorded once (198.874493ms)
```

## R2-M2 hasUI decides instead of the mode

```
ℹ fail 1
ℹ pass 19
  ✖ leaves an alert that a rpc abort kept in the queue to the next run: recorded once (201.955931ms)
```

## R2-M3 a manual compaction does not take the loss back

```
ℹ fail 2
ℹ pass 18
  ✖ leaves an alert that a manual compaction's abort kept in the queue to the next run: recorded once (284.869718ms)
  ✖ leaves the queued alert alone when a manual compaction aborted the run without clearing the queue (3.639899ms)
```

## R2-M4 records again on the first pass after the settle

```
ℹ fail 2
ℹ pass 18
  ✖ leaves the queued alert alone when a manual compaction aborted the run without clearing the queue (2.578227ms)
  ✖ records an alert Escape cleared again on the second pass after the settle, once and without a turn (5.692074ms)
```

## R2-M5 no re-record in interactive mode

```
ℹ fail 4
ℹ pass 16
  ✖ records again, after a /reload, an alert a settled run lost, never one the session recorded (186.08574ms)
  ✖ records an alert Escape cleared again on the second pass after the settle, once and without a turn (5.142694ms)
  ✖ records an alert once when Escape clears it during the model's open response, also after the next run (189.890396ms)
  ✖ records an alert that Escape cleared from the queue after the run settles, without a turn and charged once (297.523801ms)
```

