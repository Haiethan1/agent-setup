# Sourced by agy-run.sh and agy-tab.sh: the model check and the limited GitHub login. Keep it bash 3.2.

# Google's own models only. agy also serves third-party models (Claude, GPT, ...) - never use those through it.
# Takes the model, then any extra agy args, where a second --model would win.
agy_check_model() {
  local m="$1" next= a; shift
  for a in "--model=$m" "$@"; do
    case "$a" in
      -model|--model) next=1; continue ;;
      -model=*|--model=*) a="${a#*=}" ;;
      *) [[ -n "$next" ]] || continue ;;
    esac
    next=
    if grep -qiE 'claude|sonnet|opus|haiku|gpt|oss|llama|mistral|grok|deepseek|qwen' <<<"$a"; then
      echo "AGY_MODEL_REFUSED: '$a' is a third-party model; only Google/Gemini models may be used via agy." >&2
      return 5
    fi
    if [[ "${AGY_ALLOW_OTHER_GEMINI:-}" != 1 && "$a" != gemini-helium-* ]]; then
      echo "AGY_MODEL_REFUSED: '$a' is not a Helium model; set AGY_ALLOW_OTHER_GEMINI=1 if Helium is unavailable." >&2
      return 5
    fi
  done
}

# gh and git (over HTTPS) get the limited token and no other login, as in claude/queue (limitedLogin, workerEnv).
# It stops mistakes, not a run that goes looking for the normal login.
agy_login() {
  # A queue worker already has all of this, inside its sandbox.
  if [[ -n "${QUEUE_WORKER:-}" && "${GH_TOKEN:-}" == github_pat_* ]]; then return 0; fi
  # With the GitHub App the worker's login is in GH_CONFIG_DIR, and GH_TOKEN is not set.
  if [[ -n "${QUEUE_WORKER:-}" && "${QUEUE_BOT:-}" == 1 && -z "${GH_TOKEN:-}" && "$(gh auth token 2>/dev/null)" == ghs_* ]]; then return 0; fi
  local dir="$HOME/.config/gh-worker" token=
  unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN SSH_AUTH_SOCK
  # gh falls back to the keychain login when the folder has no usable token, hence the prefix check.
  [[ -d "$dir" ]] && token="$(GH_CONFIG_DIR="$dir" GH_HOST=github.com GH_PROMPT_DISABLED=1 gh auth token 2>/dev/null)"
  if [[ "$token" != github_pat_* ]]; then
    echo "AGY_LOGIN_MISSING: no fine-grained (github_pat_) token under $dir, so Gemini is not started. See docs/queue.md, one-time setup." >&2
    return 6
  fi
  export GH_CONFIG_DIR="$dir" GH_TOKEN="$token" GH_HOST=github.com GH_PROMPT_DISABLED=1
  export GIT_SSH_COMMAND=false GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=4
  export GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git@github.com:
  export GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_1=ssh://git@github.com/
  export GIT_CONFIG_KEY_2=credential.helper GIT_CONFIG_VALUE_2=
  export GIT_CONFIG_KEY_3=credential.helper GIT_CONFIG_VALUE_3='!gh auth git-credential'
}
