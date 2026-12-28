#!/usr/bin/env bash
# Start a Gemini (agy) worker in a background herdr tab (watchable, steerable, no OS console window).
# Usage: agy-tab.sh <name> <folder> "<prompt>"     (run from inside herdr: needs $HC_TERMINAL_ID)
# focus:false keeps the user's current tab. Collect with: hc wait <tab terminal> / hc read.
# agy takes its first prompt via -i (tab.new's task field would be passed as a bare arg and rejected).
# Model: only Gemini ids (see SKILL.md). Folder must be in agy trustedWorkspaces or it blocks on a trust prompt.
set -eu
[[ -n "${QUEUE_WORKER:-}" ]] && { echo "queue workers use agy-hc.sh, not a tab" >&2; exit 2; }
name="$1"; folder="$2"; prompt="$3"
model="${AGY_MODEL:-gemini-helium-medium}"
common="$(cd "$(dirname "$0")" && pwd)/agy-common.sh"
. "$common"
agy_check_model "$model" || exit $?
(agy_login) || exit $? # fail here, where the caller sees it; the tab logs in again for itself
j=$(COMMON="$common" NAME="$name" FOLDER="$folder" MODEL="$model" TASK="$prompt
When done or stuck, report briefly with: hc send $HC_TERMINAL_ID \"<summary>\". No subagents." node -e '
  const e = process.env;
  process.stdout.write(JSON.stringify({ name: e.NAME, folder: e.FOLDER, focus: false,
    argv: [process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash", "-c",
      "f=\"$HOME/.config/agy-otel.env\"; [ -f \"$f\" ] && . \"$f\"; . \"$0\" && agy_login || { sleep 60; exit 6; }; exec agy \"$@\"",
      e.COMMON, "--model", e.MODEL, "-i", e.TASK] }));')
MSYS_NO_PATHCONV=1 herdr-app do tab.new "$j"
