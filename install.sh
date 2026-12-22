#!/usr/bin/env bash
# Links this repo (and ~/.agents/skills) into the Claude and Antigravity config folders. Safe to re-run.
set -eu
repo="$(cd "$(dirname "$0")" && pwd)"
backup="$HOME/.claude/agent-setup-backup/$(date +%Y%m%d-%H%M%S)"
case "$(uname -s)" in
  MINGW*|MSYS*) win=1; repo_md="$(cygpath -m "$repo")"; machine="Windows 11. Bash (Git Bash) and PowerShell both available." ;;
  *) win=; repo_md="$repo"; machine="macOS on Apple silicon. Shell is zsh; /bin/bash is 3.2." ;;
esac

keep() { # move what is at $1 into the backup folder, under the name $2
  mkdir -p "$backup"
  mv "$1" "$backup/$2"
}

link() { # link <real dir> <path> <backup name>
  [ "$2" -ef "$1" ] && return 0
  if [ -e "$2" ] || [ -L "$2" ]; then keep "$2" "$3"; fi
  if [ -n "$win" ]; then # junction: needs no admin rights
    MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$2")" "$(cygpath -w "$1")" >/dev/null
  else
    ln -s "$1" "$2"
  fi
}

mkdir -p "$HOME/.claude/skills" "$HOME/.gemini/config/skills"
link "$repo/claude/hooks" "$HOME/.claude/hooks" hooks
for d in "$repo"/claude/skills/*; do link "$d" "$HOME/.claude/skills/${d##*/}" "claude-${d##*/}"; done
for s in pr-reply shape-repo; do link "$repo/claude/skills/$s" "$HOME/.gemini/config/skills/$s" "gemini-$s"; done  # skills agy can follow; ship-issue/handoff drive Claude tools
for d in "$HOME"/.agents/skills/*; do
  [ -f "$d/SKILL.md" ] || continue
  link "$d" "$HOME/.claude/skills/${d##*/}" "claude-${d##*/}"
  link "$d" "$HOME/.gemini/config/skills/${d##*/}" "gemini-${d##*/}"
done

md="$HOME/.claude/CLAUDE.md"
if ! grep -qsF "@$repo_md/claude/CLAUDE.md" "$md"; then
  if [ -e "$md" ]; then keep "$md" CLAUDE.md; fi
  if [ -e "$HOME/.claude/RTK.md" ]; then keep "$HOME/.claude/RTK.md" RTK.md; fi
  printf '@%s/claude/CLAUDE.md\n\n## This machine\n- %s\n' "$repo_md" "$machine" > "$md"
fi

agy="$HOME/.gemini/config/AGENTS.md"
[ -e "$agy" ] || printf '# This machine\n\n- %s\n' "$machine" > "$agy"
grep -qsF "$repo_md/agy/AGENTS.md" "$agy" || printf '\n@[Worker rules](%s/agy/AGENTS.md)\n' "$repo_md" >> "$agy"

# queue: review requests (review-pr skill). The job keeps a remote-control server per repo in ~/.config/agent-queue.json.
# It goes through hc because macOS denies launchd jobs the repos on an external drive; the hc core has that access.
if [ -z "$win" ]; then
  mkdir -p "$HOME/.local/bin" "$HOME/Library/LaunchAgents" "$HOME/.claude/review-drafts"
  link "$repo/claude/skills/review-pr/queue.js" "$HOME/.local/bin/queue" queue
  plist="$HOME/Library/LaunchAgents/local.queue-serve.plist"
  cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.queue-serve</string>
  <key>ProgramArguments</key><array>
    <string>$HOME/.local/bin/hc</string><string>run</string><string>--rm</string><string>--no-notify</string><string>--no-parent</string>
    <string>--name</string><string>queue-serve</string><string>--</string><string>$HOME/.local/bin/queue</string><string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$HOME/.claude/review-drafts/serve.log</string>
  <key>StandardErrorPath</key><string>$HOME/.claude/review-drafts/serve.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/local.queue-serve" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
fi

echo "OK"
if [ -d "$backup" ]; then echo "Replaced files are in $backup"; fi
