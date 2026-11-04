#!/usr/bin/env bash
# Usage: run.sh <label> <n>   env: SUPPRESS=0|1 (drop only the root's reaper SIGTERM), DEFS=defs-obs
set -euo pipefail
LABEL="$1"; N="$2"; BASE=/tmp/verify-this/issue17-recheck
RUN="$BASE/runs/$LABEL-$N"; SB="$RUN/sandbox"; DEFS_DIR="$BASE/${DEFS:-defs-obs}"
if [ -e "$RUN" ]; then echo "exists: $RUN" >&2; exit 2; fi
mkdir -p "$SB/.pi/agents"; cd "$SB"; git init -q; echo "# lr" > README.md; git add README.md
git -c user.email=probe@example.invalid -c user.name=probe commit -qm init
cp "$DEFS_DIR/probe-parent.md" "$DEFS_DIR/probe-kid.md" "$SB/.pi/agents/"
PROMPT='Call the subagent tool exactly once with agent "probe-parent", name "probe-parent", title "Lost report probe", task "Run your steps." Do not call any other tool. When its result arrives, reply with its last 2 lines and stop.'
set +e
date -u +%FT%T.%3NZ > "$RUN/start.txt"
ISSUE17_OBS_LOG="$RUN/obs.jsonl" ISSUE17_SUPPRESS_REAPER="${SUPPRESS:-0}" PI_SUBAGENT_TRACE_LOG="$RUN/trace.jsonl" \
  timeout 900 pi -p --model anthropic/claude-haiku-5-5 --thinking low -e "$BASE/observer/obs.js" "$PROMPT" > "$RUN/root-output.txt" 2>&1
echo $? > "$RUN/exit.txt"
date -u +%FT%T.%3NZ > "$RUN/end.txt"
echo "done $LABEL-$N"
