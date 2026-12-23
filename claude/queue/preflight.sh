#!/usr/bin/env bash
# The worker's first command: proves its shell is sandboxed and uses the limited login. Prints no token.
fail() { echo "PREFLIGHT FAILED: $1"; exit 1; }
ls "$HOME/.ssh" >/dev/null 2>&1 && fail "~/.ssh is readable"
[ -n "$(env -u GH_TOKEN -u GH_CONFIG_DIR gh auth token 2>/dev/null)" ] && fail "gh can reach the owner's login"
/usr/bin/security help >/dev/null 2>&1 && fail "the keychain tool runs"
hc --version >/dev/null 2>&1 && fail "hc runs, which would leave the sandbox"
case "$(gh auth token 2>/dev/null)" in github_pat_*) ;; *) fail "gh is not using the limited token" ;; esac
echo "PREFLIGHT OK"
