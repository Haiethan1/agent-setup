#!/usr/bin/env bash
# Run agy-run.sh through herdr-core (hc exec) so agy.exe/node never open console windows.
# Same args/output/exit codes as agy-run.sh. hc exec caps at 600s; for longer jobs use hc run --bg.
# On Windows bash must be Git's: plain "bash" resolves to WSL inside the core.
# A queue worker's shell is sandboxed with the limited login; hc would run agy outside both.
[[ -n "${QUEUE_WORKER:-}" ]] && exec /bin/bash "$(dirname "$0")/agy-run.sh" "$@"
case "$(uname -s)" in
  MINGW*|MSYS*) cwd="$(pwd -W)"; sh="C:\\Program Files\\Git\\bin\\bash.exe" ;;
  *) cwd="$PWD"; sh=/bin/bash ;;
esac
exec hc exec --timeout "${AGY_HC_TIMEOUT:-600}" \
  --env AGY_MODEL="${AGY_MODEL:-}" --env AGY_ALLOW_OTHER_GEMINI="${AGY_ALLOW_OTHER_GEMINI:-}" --env AGY_TIMEOUT="${AGY_TIMEOUT:-}" --env AGY_FORMAT="${AGY_FORMAT:-}" \
  --env AGY_MIN_QUOTA="${AGY_MIN_QUOTA:-}" --env AGY_WARN_QUOTA="${AGY_WARN_QUOTA:-}" \
  --env CLAUDE_CODE_SESSION_ID="${CLAUDE_CODE_SESSION_ID:-}" \
  --cwd "$cwd" -- "$sh" "$(dirname "$0")/agy-run.sh" "$@"
