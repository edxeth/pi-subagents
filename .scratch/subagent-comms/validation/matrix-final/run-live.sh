#!/usr/bin/env bash
# Runs one live npm script for the final matrix and keeps its evidence.
#
# Usage: run-live.sh <out-dir> <model-ref> <npm-script> [script args...]
# EXTRA_ENV="NAME=value ..." adds scenario variables (for example
# PI_SUBAGENT_ALLOW_LIVE_WINDOWS=1 for the Herdr scripts).
#
# Every inherited PI_SUBAGENT_* variable is unset. Each run gets its own
# TMPDIR under /home/devkit/tmp-verify (the /tmp quota is nearly exhausted),
# so its temp roots and no-session inboxes are its own. The temp root is kept
# (PI_SUBAGENT_KEEP_E2E_TMP=1) only long enough to copy the session and
# fixture JSONL to <out-dir>/sessions/ and list the `.inbox` folders in it;
# then it is deleted, because it holds a copy of the user's auth.json.
set -u
out=$1
model=$2
script=$3
shift 3
mkdir -p "$out/sessions"
out=$(cd "$out" && pwd)
run_tmp=$(mktemp -d /home/devkit/tmp-verify/final-matrix-XXXXXX)
start=$(date +%s)
# shellcheck disable=SC2046,SC2086
env $(env | grep -o '^PI_SUBAGENT_[A-Z_]*' | sed 's/^/-u /') \
	TMPDIR="$run_tmp" \
	PI_SUBAGENT_LIVE_MODEL="$model" \
	PI_SUBAGENT_LIVE_EVIDENCE_DIR="$out/evidence" \
	PI_SUBAGENT_KEEP_E2E_TMP=1 \
	${EXTRA_ENV:-} \
	npm run --silent "$script" -- "$@" >"$out/run.txt" 2>&1
code=$?
end=$(date +%s)
echo "exit $code seconds $((end - start)) model $model script $script args $*" | tee -a "$out/run.txt"
# Session and fixture JSONL from the kept temp roots (never auth or settings files).
(cd "$run_tmp" && find . -name '*.jsonl' -type f -not -path './jiti/*' -print0 | xargs -0 -r cp --parents -t "$out/sessions")
find "$run_tmp" -name '*.inbox' -type d | sed "s|^$run_tmp/||" >"$out/inboxes-at-end.txt"
echo "inbox folders left in the run's TMPDIR at the end: $(wc -l <"$out/inboxes-at-end.txt")" | tee -a "$out/run.txt"
rm -rf "$run_tmp"
exit "$code"
