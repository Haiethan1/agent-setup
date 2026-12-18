#!/usr/bin/env bash
# Delegate a task to an Antigravity (agy) agent in headless print mode.
#
# Usage:
#   agy-run.sh <read|write> "<prompt>" [extra agy args...]
#   agy-run.sh quota                     # show remaining Gemini quota
#
#   read  : plan mode + sandbox; may run shell commands to inspect, should not edit.
#   write : auto-approves all tools (can edit files / run commands). Use only on a
#           clean git tree or a worktree so the diff can be reviewed afterwards.
#
# Env overrides:
#   AGY_MODEL      model id (default: gemini-4-hydrogen-medium; see `agy models`)
#   AGY_TIMEOUT    print timeout (default: 600s)
#   AGY_FORMAT     text|json (default: json -> includes status, usage, denied_actions)
#   AGY_MIN_QUOTA  refuse to start below this % remaining in any Gemini window (default 10)
#   AGY_WARN_QUOTA warn below this % (default 25)
#
# Exit codes: 0 ok | 1 agy error | 2 usage | 3 model id gone | 4 quota low/exhausted
#             5 non-Gemini model refused
#
# Run from the directory the agent should work in (agy uses cwd as workspace).

set -u
# Git Bash rewrites args starting with "/" into Windows paths (e.g. "/quota").
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

min_quota="${AGY_MIN_QUOTA:-10}"
warn_quota="${AGY_WARN_QUOTA:-25}"

# Prints "Gemini Models<TAB>Window<TAB>NN%<TAB>reset" rows, and records them as limit-history
# samples for the AI dashboard (~/.ai-dashboard/limit-samples.jsonl). Recording never fails the call.
gemini_quota() {
  local rows; rows="$(agy -p /quota --print-timeout 60s 2>/dev/null | grep -i '^Gemini')"
  [[ -n "$rows" ]] && printf '%s\n' "$rows" | node -e '
    const fs = require("fs"), path = require("path"), os = require("os");
    let s = ""; process.stdin.on("data", c => s += c).on("end", () => { try {
      const lines = s.split(/\r?\n/).map(l => l.split("\t")).filter(c => c[3] && /%$/.test(c[2])).map(([, label, pct, reset]) => JSON.stringify({
        ts: Date.now(), host: os.hostname(), src: "agy-run", provider: "gemini",
        window: /five hour/i.test(label) ? "five_hour" : "seven_day",
        used: 100 - parseFloat(pct), resets_at: Date.parse(reset) / 1000 }));
      const dir = process.env.AI_DASH_DATA || path.join(os.homedir(), ".ai-dashboard");
      fs.mkdirSync(dir, { recursive: true });
      if (lines.length) fs.appendFileSync(path.join(dir, "limit-samples.jsonl"), lines.join("\n") + "\n");
    } catch {} });' 2>/dev/null
  printf '%s\n' "$rows" | grep -v '^$'
}

if [[ "${1:-}" == "quota" ]]; then
  q="$(gemini_quota)"; [[ -n "$q" ]] && { echo "$q"; exit 0; }
  echo "could not read quota (agy -p /quota)" >&2; exit 1
fi

mode="${1:-}"; prompt="${2:-}"
if [[ -z "$mode" || -z "$prompt" ]]; then
  echo "usage: agy-run.sh <read|write> \"<prompt>\" [extra agy args] | agy-run.sh quota" >&2; exit 2
fi
shift 2

model="${AGY_MODEL:-gemini-4-hydrogen-medium}"
timeout="${AGY_TIMEOUT:-600s}"
format="${AGY_FORMAT:-json}"

# Policy: Google's own models only. agy also serves third-party models
# (Claude, GPT, ...) - never use those through it.
if grep -qiE 'claude|sonnet|opus|haiku|gpt|oss|llama|mistral|grok|deepseek|qwen' <<<"$model"; then
  echo "AGY_MODEL_REFUSED: '$model' is a third-party model; only Google/Gemini models may be used via agy." >&2
  exit 5
fi

case "$mode" in
  read)  perm=(--mode plan --sandbox --settings '{"permissions":{"allow":["command(*)"]}}') ;;
  write) perm=(--dangerously-skip-permissions) ;;
  *) echo "mode must be read or write" >&2; exit 2 ;;
esac

# Pre-flight quota check (lowest remaining % across the Gemini windows).
q="$(gemini_quota)"
if [[ -n "$q" ]]; then
  low="$(awk -F'\t' '{gsub("%","",$3); if (min=="" || $3+0<min) {min=$3+0; w=$2; r=$4}} END{print min "\t" w "\t" r}' <<<"$q")"
  pct="${low%%$'\t'*}"
  if (( pct < min_quota )); then
    echo "AGY_QUOTA_LOW: Gemini quota at ${pct}% (below ${min_quota}%). Not starting." >&2
    echo "$q" >&2
    exit 4
  elif (( pct < warn_quota )); then
    echo "AGY_QUOTA_WARN: Gemini quota at ${pct}%:" >&2; echo "$q" >&2
  fi
else
  echo "AGY_QUOTA_UNKNOWN: could not read quota; continuing." >&2
fi

out="$(agy -p "$prompt" --model "$model" --output-format "$format" \
          --print-timeout "$timeout" "${perm[@]}" "$@" 2>&1)"
rc=$?

# Log this run for the AI dashboard (~/.ai-dashboard/agy-runs.jsonl). One short line per run,
# appended in a single write, so concurrent wrapper runs don't interleave. Never fails the run.
printf '%s' "$out" | AGY_LOG_MODE="$mode" AGY_LOG_MODEL="$model" AGY_LOG_RC="$rc" AGY_LOG_CWD="$(pwd -W 2>/dev/null || pwd)" node -e '
  const fs = require("fs"), path = require("path"), os = require("os");
  let s = ""; process.stdin.on("data", c => s += c).on("end", () => { try {
    const e = process.env, line = s.split(/\r?\n/).reverse().find(l => l.startsWith("{\"conversation_id\""));
    let j = {}; try { j = JSON.parse(line || "{}"); } catch {}
    const dir = e.AI_DASH_DATA || path.join(os.homedir(), ".ai-dashboard");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "agy-runs.jsonl"), JSON.stringify({
      ts: new Date().toISOString(), mode: e.AGY_LOG_MODE, model: e.AGY_LOG_MODEL, rc: Number(e.AGY_LOG_RC),
      cwd: e.AGY_LOG_CWD, conversation_id: j.conversation_id, status: j.status,
      duration_seconds: j.duration_seconds, num_turns: j.num_turns, usage: j.usage }) + "\n");
  } catch {} });' 2>/dev/null || true

if [[ $rc -ne 0 ]] && grep -q "not recognized as a known model" <<<"$out"; then
  echo "AGY_MODEL_ERROR: model '$model' no longer exists. Current models:" >&2
  agy models 2>&1 | grep -v '^Fetching' >&2
  echo "Pick a replacement Gemini model, re-run with AGY_MODEL=<id>, and update the antigravity skill's model table." >&2
  exit 3
fi

if [[ $rc -ne 0 ]] && grep -qiE 'quota|exhaust|RESOURCE_EXHAUSTED|429|rate.?limit|spend.?cap|credits' <<<"$out"; then
  printf '%s\n' "$out" | tail -5 >&2
  echo "AGY_QUOTA_EXHAUSTED: agy stopped on a quota/rate-limit error. Current quota:" >&2
  gemini_quota >&2
  exit 4
fi

printf '%s\n' "$out"
exit $rc
