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
#   AGY_MODEL      model id (default: gemini-helium-medium; see `agy models`)
#   AGY_ALLOW_OTHER_GEMINI=1  allow other Google models if Helium is unavailable
#   AGY_TIMEOUT    print timeout (default: 600s)
#   AGY_FORMAT     text|json (default: json -> includes status, usage, denied_actions)
#   AGY_MIN_QUOTA  refuse to start below this % remaining in any Gemini window (default 3)
#   AGY_WARN_QUOTA warn below this % (default 25)
#
# Exit codes: 0 ok | 1 agy error/empty response | 2 usage | 3 model id gone | 4 quota low/exhausted
#             5 model refused | 6 limited GitHub login missing
#
# Every read/write run gets the limited GitHub login (~/.config/gh-worker), never the normal one.
# Run from the directory the agent should work in (agy uses cwd as workspace).

set -u
# Git Bash rewrites args starting with "/" into Windows paths.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

# Telemetry settings live outside the repo; load them here because hc and other non-interactive shells never read .zshrc.
[[ -f "$HOME/.config/agy-otel.env" ]] && . "$HOME/.config/agy-otel.env"

min_quota="${AGY_MIN_QUOTA:-3}"
warn_quota="${AGY_WARN_QUOTA:-25}"

# Prints "Gemini Models<TAB>Window<TAB>NN%<TAB>reset" rows.
gemini_quota() {
  agy usage 2>/dev/null | grep -i '^Gemini'
}

if [[ "${1:-}" == "quota" ]]; then
  q="$(gemini_quota)"; [[ -n "$q" ]] && { echo "$q"; exit 0; }
  echo "could not read quota (agy usage)" >&2; exit 1
fi

mode="${1:-}"; prompt="${2:-}"
if [[ -z "$mode" || -z "$prompt" ]]; then
  echo "usage: agy-run.sh <read|write> \"<prompt>\" [extra agy args] | agy-run.sh quota" >&2; exit 2
fi
shift 2

for arg in "$@"; do
  case "$arg" in
    -output-format|--output-format|-output-format=*|--output-format=*) echo "Use AGY_FORMAT instead of --output-format." >&2; exit 2 ;;
  esac
done

model="${AGY_MODEL:-gemini-helium-medium}"
timeout="${AGY_TIMEOUT:-600s}"
format="${AGY_FORMAT:-json}"
[[ "$format" == json || "$format" == text ]] || { echo "AGY_FORMAT must be json or text." >&2; exit 2; }

. "$(dirname "$0")/agy-common.sh" || exit 1
agy_check_model "$model" "$@" || exit $?

case "$mode" in
  read)  perm=(--mode plan --sandbox --settings '{"permissions":{"allow":["command(*)"]}}') ;;
  write) perm=(--dangerously-skip-permissions) ;;
  *) echo "mode must be read or write" >&2; exit 2 ;;
esac
effective_model="$model"
next_model=0
for arg in "$@"; do
  if [[ "$next_model" == 1 ]]; then effective_model="$arg"; next_model=0; continue; fi
  case "$arg" in
    --model|-model) next_model=1 ;;
    --model=*|-model=*) effective_model="${arg#*=}" ;;
  esac
done
call_time="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
call_ok=false
agy_stderr=""
log_call() {
  local status=$?
  local log_status="$status"
  [[ "$status" != 0 || "$call_ok" != false ]] || log_status=""
  [[ -z "$agy_stderr" ]] || rm -f -- "$agy_stderr"
  node "$(dirname "$0")/../../codex/scripts/call-log.js" "$call_time" gemini "$effective_model" "$mode" "$log_status" "$call_ok" || :
  return "$status"
}
trap log_call EXIT
agy_login || exit $?

# Pre-flight quota check (lowest remaining % across the Gemini windows).
q="$(gemini_quota)"
if [[ -n "$q" ]]; then
  low="$(awk -F'\t' '{gsub("%","",$3); if (min=="" || $3+0<min) {min=$3+0; w=$2; r=$4}} END{print min "\t" w "\t" r}' <<<"$q")"
  pct="${low%%$'\t'*}"
  if awk -v p="$pct" -v m="$min_quota" 'BEGIN{exit !(p+0 < m+0)}'; then
    echo "AGY_QUOTA_LOW: Gemini quota at ${pct}% (below ${min_quota}%). Not starting." >&2
    echo "$q" >&2
    exit 4
  elif awk -v p="$pct" -v m="$warn_quota" 'BEGIN{exit !(p+0 < m+0)}'; then
    echo "AGY_QUOTA_WARN: Gemini quota at ${pct}%:" >&2; echo "$q" >&2
  fi
else
  echo "AGY_QUOTA_UNKNOWN: could not read quota; continuing." >&2
fi

agy_stderr="$(mktemp "${TMPDIR:-/tmp}/agy-stderr.XXXXXXXX")" || exit 1

out="$(agy -p "$prompt" --model "$model" --output-format "$format" \
          --print-timeout "$timeout" "${perm[@]}" "$@" 2>"$agy_stderr")"
rc=$?
cat "$agy_stderr" >&2

if [[ $rc -ne 0 ]] && { printf '%s\n' "$out"; cat "$agy_stderr"; } | grep -q "not recognized as a known model"; then
  echo "AGY_MODEL_ERROR: model '$model' no longer exists. Current models:" >&2
  agy models 2>&1 | grep -v '^Fetching' >&2
  echo "Pick a replacement Gemini model, re-run with AGY_MODEL=<id>, and update the antigravity skill's model table." >&2
  exit 3
fi

if [[ $rc -ne 0 ]] && { printf '%s\n' "$out"; cat "$agy_stderr"; } | grep -qiE 'quota|exhaust|RESOURCE_EXHAUSTED|429|rate.?limit|spend.?cap|credits'; then
  printf '%s\n' "$out" | tail -5 >&2
  echo "AGY_QUOTA_EXHAUSTED: agy stopped on a quota/rate-limit error. Current quota:" >&2
  gemini_quota >&2
  exit 4
fi

printf '%s\n' "$out"
if [[ $rc -eq 0 && ( "$format" == json || "$format" == text ) ]]; then
  printf '%s' "$out" | node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      let response = input, denied;
      if (process.argv[1] === "json") {
        try {
          const result = JSON.parse(input);
          response = result && result.response;
          denied = result && result.denied_actions;
        } catch (_) { response = ""; }
      }
      if (typeof response !== "string" || !response.trim()) {
        console.error("AGY_EMPTY_RESPONSE" + (denied != null ? ": " + JSON.stringify(denied) : ""));
        process.exitCode = 1;
      }
    });
  ' "$format" || exit 1
fi
[[ $rc -eq 0 ]] && call_ok=true
exit $rc
