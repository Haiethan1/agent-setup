# Unattended Issue Queue

A Node.js CLI (`claude/queue/queue.js`, linked into `~/.local/bin` by `install.sh`) that plans approved GitHub issues, launches sandboxed Claude workers, and performs the only allowed agent merge (the `merge-gate` hook blocks direct merges). Everything runs with a limited `gh` login. All results and reasons are appended as JSON lines to `~/.claude/queue/queue.log`.

## One-time setup

1. Run `bash install.sh` to link `queue` into `~/.local/bin` (macOS only).
2. Create a fine-grained GitHub personal access token (`github_pat_...`) and log in under `~/.config/gh-worker`:
   Copy the token, then run `pbpaste | GH_CONFIG_DIR=~/.config/gh-worker gh auth login --with-token --insecure-storage`. Give it only the queue repos, with rights to push branches, work with PRs and issues, and read CI.
   Never print, commit, or share the token. `queue` pins `GH_TOKEN` from that directory and refuses anything that does not start with `github_pat_`.
3. Keep `hc`, `claude`, and each repo's quick-check tools on `PATH` (`python3` for `ValorantApp`, `pnpm` for `party-games`).
4. Use any normal Claude session once so its status line writes usage data under `~/.ai-dashboard` (or `$AI_DASH_DATA`). Without it, `queue start` refuses.

The queue script runs `claude/queue/preflight.sh` under the worker's sandbox before starting Claude, and starts nothing if it fails; the worker runs it again first. It checks that `~/.ssh` is unreadable, the owner's default `gh` login is unreachable, `/usr/bin/security` and `hc` cannot run, and `gh` uses a `github_pat_` token without printing it. For a worker using the GitHub App it checks instead for the bot's `ghs_` token and that the old login is unreadable.

## Workers as the bot (GitHub App)

With `"app": true` in `~/.claude/queue/settings.json`, workers in the built-in repos push, open PRs and comment as `sw-factory-worker[bot]` (App ID `6434079`) and no longer as you. Off (the default), and in repos joined with `queue add`, workers use the token above.

- **Key:** `~/.ssh/agent-app.pem`, mode 600. Workers cannot read `~/.ssh`. Never print, commit or share it. If it leaks, make a new one in the App's settings, then delete the old one there.
- **Login:** before a worker starts, the queue makes an installation token for that one repo and writes it to `~/.claude/queue/logins/<worker>.<start time>`, which that run may read and not write and which is removed when it ends. A helper outside the sandbox replaces it while the worker runs, with 30 minutes to spare. `gh` and `git` read the file on every call, so no `GH_TOKEN` is set. A token stops working an hour after it was made. A renewal that fails is logged and tried again each minute.
- **No fallback:** with the App on, a missing key or a refused request stops the worker from starting, and such a worker cannot read `~/.config/gh-worker`.
- **What the queue trusts:** a PR opened and pushed by the bot or by you; "finished" comments from either. Approvals, labels, the roadmap and the comments in a worker's brief count only from you.
- **What keeps your login:** the queue's own commands (`merge`, `status`, the timer, the page) and Gemini runs you start yourself use the token in `~/.config/gh-worker`, so do not delete it yet.
- **CI:** the App can only read Actions, so a worker cannot rerun a failed job.

To set it up:

1. Install the App on `ValorantApp` and `party-games` only, with the permissions in issue #114 and neither Administration nor Workflows.
2. Add rulesets on both repos so the bot cannot change `main` or `master` and cannot push to `develop` without a pull request, and check that it has no bypass on any ruleset.
3. With no worker running, add `"app": true` to `settings.json`. To go back, remove it.
4. Start one issue. Check that its PR and "finished" comment come from the bot, and that it can still push after more than an hour.

## Codex workers

The two built-in public repos, `ValorantApp` and `party-games`, can use Codex for read and write jobs through `claude/skills/codex/scripts/codex-run.js`. Run `install.sh` with Codex already installed to link the worker profiles. Codex uses its own login and sandbox, with no network access for its commands.

The queue starts a helper outside Claude's sandbox and gives the worker its socket in `QUEUE_CODEX`. Each worker's sandbox can connect only to its own helper socket. The helper accepts one job at a time for the original issue worktree. Each request is limited to 200 KB, and each job has a 30-minute limit. The helper terminates the job's process group if the worker ends or the client disconnects. It requires at least 20% left in each reported Codex quota window. If it cannot read quota, it refuses the job.

To turn this off, set `CODEX.repos` to an empty list in `claude/queue/codex-helper.js`; `CODEX.write` set to `false` leaves reading only. A command Codex starts with `setsid` can outlive its job and keep editing the worktree (the owner accepted this, 2026-12-24). It stays in Codex's sandbox with no network. The helper records each write job in `~/.claude/queue/codex/<worker>.jsonl` before it starts.

Codex helper jobs and calls through `codex-run.js` and `agy-run.sh` get one line saying who ran them: time, model, read or write, session, worktree, issue, exit code and success, never prompts or output. The queue's own reviews (`claude/queue/reviews.js`) and `agy-tab.sh` sessions are not recorded. The helper writes its jobs to `~/.claude/queue/calls/<worker>.jsonl`, and `codex-run.js` and `agy-run.sh` run by you write to `~/.claude/queue/calls/attended.jsonl`; workers cannot write either. Gemini worker calls are self-reported in `~/.claude/agent-calls/worker.jsonl` and can be forged by the worker. A missing call record means the outcome is unknown, not zero calls or a failure.

When Codex has at least 30% left in each window, new workers in these repos are told that Codex writes the code, except on `gemini-best` issues, and except when Gemini has more left than Codex, comparing each one's tightest window (then Gemini writes).

## Preparing an existing repo

### Labels
- **Approval:** `agent:ready`, added with the owner's (`Haiethan1`) login: by the owner, or by the `ready-release` skill once they approve. The label itself must not have been updated or renamed after it was added.
- **Urgent bug:** both `bug` and `urgent`, owner-added and unchanged. These run even if not in the active release.
- **Busy:** `agent:developing` (added by `queue start`) and `agent:reviewing`.
- **Hold:** `needs-owner`, `needs-human`, `agent:waiting`, `blocked`, `decision`. The first three also block `queue merge`.
- **Umbrella:** `umbrella` (or GitHub sub-issues). Umbrella issues are skipped; their sub-issues run instead.
- **Stacking:** an approved issue can start with exactly one open blocker in the same repo. The blocker must have no hold labels and a finished worker that did not fail, stop or report blocked. It must have exactly one open PR, from the same repo, by you or the worker bot, out of draft, targeting `develop` from a branch named for the blocker (`PG-12`, `VAL-12-...`). The worker starts its branch from that PR's branch and targets it. A blocker closed without completing its work still holds the issue. Nothing is stacked on a branch that changes `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.claude` or `.codex`, and the stacked PR merges only after the blocker's PR has.

A worker is given only the approved title and body and the owner's own unedited comments, in `~/.claude/queue/workers/q-<repo>-<number>.issue.md`, written as it starts. Everything else is untrusted data to it, so to add an instruction, post a new comment (an edited one is left out).

A worker without the GitHub App posts with your login, and the queue does not record which login a run had, so comments posted while one of the issue's workers ran or in the minute after, and comments starting with the queue's own marker (`<!-- queue-done`, `<!-- queue-handoff` or `<!-- queue-status`), are left out of later briefs too. That includes your own comments from that time. When the next worker starts, the queue sends you links to the ones without a marker. If one is yours, run `queue stop <repo>#<number>`, wait a minute, post it again, then `queue start <repo>#<number>`.

If an issue's title or body changes after `agent:ready` was added, it is held until `agent:ready` is removed and added again, after the owner approves the new text.

### Roadmap issue format
- Each repo has one roadmap issue number, in `REPOS` or `~/.claude/queue/repos.json` (`179` for `ValorantApp`, `1` for `party-games`).
- The roadmap and active release issues must be written (and last edited, if edited) only by `Haiethan1`.
- The roadmap must contain a `## Releases` heading with lines like `1. #123`. Every list-like line must be readable.
- The first open issue listed is the active release; any earlier closed ones must have been closed by `Haiethan1`.
- The active release must contain a `## Up next` heading with `1. #123` lines.
- If the roadmap, active release or its issues cannot be read or verified, `queue start` and the timer skip that repo when choosing work and continue with the others. Existing workers still get their usual checks.

### Protected and high-impact path files
Both files are read from `develop`, never from the PR, and both must exist and list at least one glob:
- `.github/protected-paths.txt` — any matching changed or renamed file refuses `queue merge`.
- `.github/high-impact-paths.txt` — required to exist and be non-empty; a PR touching one always needs both reviews.

### CI job names
Every listed job must succeed in the newest `pull_request` run on the PR head:
- `ValorantApp`: `build-and-test`, `linked-issue`, `docker`, `digest-tools`, `test-guard`, `replay`. Its logs for `test-guard` and `replay` are also parsed (`--base "origin/develop"`, zero guard findings, one `IDENTICAL:` or `DIFFERENT:` replay verdict; `SKIPPED` refuses). A `DIFFERENT` replay can merge only if the PR has a `## Check before release` section: the reviews judge the change, and the owner checks it before releasing.
- `party-games`: `build-and-test`, `branch-and-commit-names`, `linked-issue`, `e2e`, `images`, `test-guard` (its log must show no findings).

`queue merge` also checks that the PR is open, non-draft, not from a fork, opened by `Haiethan1` or the workers' bot, targets `develop`, has pushes from only those two, has no `CHANGES_REQUESTED` review, and has green CI. It then reviews the head itself (see below); both reviews must end `VERDICT: ok`, and for `ValorantApp` both must say `MERGE: claude`. It then merges the PR into `develop` in a temp clone and runs the repo's quick check before merging that exact commit. The check runs the PR's code, so it runs in the worker sandbox, without `GH_TOKEN` and also unable to read `~/.config/gh-worker`.

**The reviews `queue merge` trusts are its own.** A worker can write anything in a comment, so written reviews in PR comments carry no weight. The queue runs Claude (Opus when the PR touches a high-impact path or it or an issue it closes is labelled `high-impact`, otherwise Sonnet) plus one second reviewer, Gemini or Codex, and records their verdicts by commit in `~/.claude/queue/reviews/<repo>-<commit>.json`, which workers cannot write. Codex reviews in an empty Git repository with tools disabled. A recorded objection stays with that commit. If the second reviewer fails to return a verdict, the queue tries the other eligible reviewer with quota. Push a fix after "changes needed", or delete the record to review the same commit again. The owner merges diffs with binary files or over 120000 characters. One exception: in `party-games`, PNGs under `apps/web/e2e/__screenshots__/` may merge although the reviewers cannot see them. When a merge is refused, the recorded reviews of that commit are also posted on the PR, once, for you to read.

In `CODEX.repos`, the PR's `Written by:` line identifies the writer. A PR without that line is treated as written by Gemini. A logged Codex write job for one of the PR's own issues also makes Codex ineligible: those GitHub says it closes, those after "Closes", "Fixes", "Resolves" or "Part of" in its title or body, and the number at the start of its branch name (any mentioned issue counts when there is none of the first two), as does an unreadable or malformed write log. If Gemini and Codex both wrote, the owner merges. Among eligible reviewers, the queue picks the one with more quota left in its lower window, giving ties to Gemini. Repos outside `CODEX.repos` keep the Claude and Gemini rule. Set `CODEX.repos` to an empty list to use that rule everywhere.

For `ship-issue` and `shape-repo`, repos are also expected to state commands, naming, merge policy, and hard stops in `AGENTS.md`, plus a `REVIEW.md` ending in `VERDICT: ok` or `VERDICT: changes needed`.

## Adding a repo

Run `queue add <path>` while no worker is running. It takes a real checkout (not a link or worktree) beside the other queue repos, with a name of at most 23 letters, digits or `-`, and `origin` on your GitHub. It needs, on GitHub:

- a `develop` branch with `AGENTS.md`, `REVIEW.md` and workflows
- the labels `agent:ready`, `agent:developing`, `agent:reviewing`, `agent:waiting`, `needs-owner`, `bug` and `urgent`
- your open roadmap issue with a `## Releases` list
- access for the limited login: add the repo to its token first

It says everything that is missing; the `shape-repo` skill proposes the fixes. An added repo runs one worker and `queue merge` refuses it, so you merge its PRs. To remove one, delete it from `~/.claude/queue/repos.json`. To give one agent merging, move it into `REPOS` in `claude/queue/queue.js` with `port`, `jobs` and `check`, and add both path files.

An empty repo, in order: agree what v1.0 is and which tools; a minimal app or template with one real test and CI; `AGENTS.md` and `REVIEW.md`; `develop`; the labels and roadmap; then `queue add`.

## Broken develop

develop is broken when a workflow's newest push run on it failed, timed out or was cancelled after a rerun. The queue stops starting work there at once and reruns the failed jobs once; `queue merge` never reruns. While it is broken, that repo starts nothing but fixes for bugs you labelled `bug` and `urgent`, and merges only those and PRs that prove they fix it: CI that ran after the failure, with the same workflow succeeding and every job that failed on develop passing; a typed `queue start <repo>#<n>` still starts.

## Morning summary

While the timer is on, its first run after 7:00 sends the last day's numbers, new approvals, issues waiting for you, held, in review or blocked, and any repos skipped because their queue data could not be read. A summary with skipped repos keeps the prior approval cutoff for the next summary. If it does not arrive, check the Mac.

## Damaged state

If `state.json` cannot be parsed, it is renamed to `state.json.damaged-<time>` and the queue comes back paused. Issues already started are not run again (their labels stop them). Taken and held issues are forgotten, so check those before `queue resume` and `queue start`. A worker still running is closed when it next reports; one that had already reported stays until `queue stop <repo>#<n>`.

## Commands

- `queue add <path>` — add a repo, see above.
- `queue status` — print focus, paused repos, usage stops, which approved issues would run, in what order, and why the others would not; starts nothing. If settings cannot be read or are invalid, the queue refuses to start work.
- `queue status --comment` — same as above, and update the `<!-- queue-status -->` comment on each active release issue.
- `queue start` — close finished workers, then fill free worker slots once from the plan (respecting pause state, caps, and Claude usage). There are 2 slots by default, 4 at most, and 1 for `party-games`. Each worker gets a sibling worktree, an `hc` terminal and Claude with Remote Control; its shell commands run sandboxed with the limited login (no SSH key, normal `gh` login or `hc`; macOS only). An issue started once is not picked again from the plan unless `agent:ready` is removed and added again after its worker ends; otherwise start it by name (retries and handoffs are described below).
- `queue start <repo>#<number>` — start or continue one specific issue, clearing `taken` and reusing its saved approval if busy.
- `queue logs [<repo>[#<n>]]`: the last 50 log lines, for everything, one repo or one issue. Lines older than 90 days are dropped.
- `queue stats [days]`: started, finished, held and merged per repo, over 7 days unless you say.
- `queue undo <repo>#<pr>`: GitHub opens a PR reverting that merged PR. Its issue is reopened and held until `queue retry`. You review and merge the revert.
- `queue stop` — stop all running worker terminals and their marked process groups, and stop the timer starting more.
- `queue stop <repo>#<number>` — stop that issue's worker terminal and its marked process groups.
- `queue handoff [<repo>#<number>]` — ask running workers to save their work and close.
- `queue tick` — what the background job runs, see below.
- `queue retry <repo>#<number> [--fresh]` — start a held issue (also one held by `queue undo`) again from its saved work. `--fresh` renames the old worktree, branch and handoff note and starts from `develop`.
- `queue pause` — set `paused` in `~/.claude/queue/state.json` so no new workers start (running ones continue).
- `queue resume` — clear `paused` in `~/.claude/queue/state.json`.
- `queue pause <repo>` / `queue resume <repo>` — stop or allow new workers for that repo; running workers continue and other repos can still start. This also applies to explicitly named starts.
- `queue set focus <repo>` — put that repo's ready issues first, keeping the usual ordering within each repo; other repos fill spare slots. `queue set focus none` clears it.
- `queue take <repo>#<number>` — mark the issue as taken and stop its worker so the queue leaves it alone until named in `queue start`.
- `queue file <repo>#<number> [<n>]` — with no `<n>`, list unfiled findings for that issue (index, private mark, title, details, command) after reading the local leftovers file. With `<n>`, file that finding as a GitHub issue labelled `found-by-agent` (never `agent:ready`). Nothing is filed unless GitHub confirms the repo is private, ordinary bugs included: a worker's tag can be wrong or late. For a public repo, write the issue yourself. Nothing is filed unless the leftovers file, read again, still lists the item with the same title and details, since a tag may have changed.
- `queue set max_workers 1|2|3|4` — set max concurrent workers in `~/.claude/queue/settings.json` (default `2`).
- `queue set five_hour_stop 1..80` and `queue set weekly_stop 1..90` — persist lower Claude usage stops (defaults 80% and 90%). Restore the defaults by setting 80 and 90. The 5-hour stop includes the existing allowance for running workers. Lowering a stop affects new workers; it does not stop running ones.
- `queue set <repo> permissions auto|skip` — set `--permission-mode auto` or `--dangerously-skip-permissions` for new workers.
- `queue set weekly_stop 90..100 --until-reset` — explicitly raise the weekly Claude usage stop until the current week resets (workers still hand off at 97%, so 98–100 act as 97). Restore a lowered weekly stop to 90 first. Setting a persistent weekly stop removes any previous temporary increase.
- `queue worker <repo>#<number>` — internal entrypoint run inside the worker's `hc` terminal.
- `queue together <repo>` — merge every open queue PR into `develop` in a throwaway clone and run the repo's quick check, to catch PRs that pass alone but not together (`0` they pass, `1` a conflict or failure, naming the PRs, `2` could not check). Included: non-draft PRs by you or the bot, pushed only by you or the bot, onto `develop` or stacked on an included one, in number order (a stacked PR after its base). A conflicting PR is left out and the rest are checked. A failing check runs a second time before a PR is blamed. Git and the check run in the worker sandbox without a login; GitHub is only read. It holds the repo's merge lock, so no `queue merge` runs beside it. The queue also runs it when included heads or develop change; clashes appear in `queue waiting` and Discord. It is not a condition of `queue merge`. The sandbox limits below apply.
- `queue waiting` — print one merge-day summary of open PRs in queue repos (merge order including stacks, why each waits, QA, deploy steps, known limits). It ends with an ordered merge list and one command for the owner, or says nothing is ready. Readiness requires a PR by you or the bot, from the same repo, not a draft, based on `develop`, mergeable according to GitHub, with no recorded review requiring changes, pushed only by you or the bot, and with CI that passes the same rules `queue merge` uses (newest runs, every expected job, not from before a change of base). A person's "Request changes" and the `blocked` or `decision` label also keep a PR out. Repos with `merge: false` are never listed. A missing recorded review, and one that says `MERGE: owner`, is flagged for the owner to read. `test-guard` findings and a replay difference are shown beside the PR, for you to judge. If anything could not be read, the list says it is incomplete. `party-games` PRs are listed as links, because its branch rules ask for an approval, which you can give only on a PR the bot opened. The command stops on the first refusal and pins each head; GitHub branch rules still apply. The base was checked when the list was printed. Agents cannot run the command because the merge-gate hook blocks `gh pr merge`. Terminal only; nothing is sent to Discord, and it covers queue repos only.
- `queue automerge` — what the timer runs after each tick, see "Automatic merge".
- `queue set <repo> automerge on|off` — default `on`.
- `queue merge <repo>#<number>` — run all checks and the quick check, then merge that exact commit (`0` merged, `1` refused, `2` unknown).
- `node claude/queue/agents-view.js [--json]` — print instruction files, skills, and `MODEL` settings each agent sees on disk, flagging overrides, non-`gemini-helium-*` `AGY_MODEL`, missing instruction files, and skill mismatches.

## Automatic merge

After each timer run, `queue tick` starts `queue automerge` as its own process. It runs `queue merge`, with every check that has, on the open PR of each finished queue worker. It is on by default; `queue set <repo> automerge on|off` changes it per repo, and nothing is merged while the queue is stopped or paused. Turning it off, stopping or pausing also stops a merge that is still being checked.

- **Only queue work:** the issue has a finished worker (not one that reported blocked, was taken or is held), and it has exactly one open PR: by you or the bot, from this repo, not a draft, onto `develop`, on a branch named for the issue (`PG-12`, `VAL-12-...`). Any other PR is left for you, stacked ones included.
- **Order:** automerge waits for all blockers to close as completed and for the PR to target `develop`. When GitHub retargets a stack after the base branch is merged and deleted, CI from the old base cannot pass the merge checks. If stale CI is the refusal, automerge closes and reopens the PR once per head to trigger fresh CI and alerts you if that fails.
- **Refusals:** reported once, then tried again only when the PR, its CI result or `develop` changes. "could not check" and a reviewer with no verdict are tried again after an hour, and so is a broken `develop`, or at once when `develop` moves. After an unknown result only a new commit is tried.
- **One fix round:** when the only thing in the way is the queue's own review asking for changes (not one that says `MERGE: owner`), the issue goes back to a worker once, with the reviews in `~/.claude/queue/workers/<name>.findings.md`. It waits for the same limits, slots and holds as any handed-off issue. If the review still asks for changes after that, nothing more starts: the PR is yours, and `queue waiting` says the round is used.

## Web page

`node ~/path/to/agent-setup/claude/queue/ui.js --lan` (from the main checkout) serves one page on port `47620`: on or paused, the settings, each worker with its issue, PR and stage, the `queue status` text, how much of the Claude, Codex and Gemini limits is used and which one new issues wait on, and the controls (start, stop, pause, resume, settings). It runs the `queue` commands above; `merge`, `add`, `undo` and `retry` are not offered. Without `--lan` only this Mac can open it. Run it by hand (ctrl+c to stop), or keep it running with launchd (below).

- **Sign in** with the token in `~/.claude/queue/ui-token` (`pbcopy < ~/.claude/queue/ui-token`; Universal Clipboard carries it to an iPhone). Another device keeps it until "Forget the token"; a browser on this Mac keeps it only until the tab is reloaded or closed, because workers can read browser files. To log every device out, delete the file and restart the page.
- **Plain HTTP:** anyone who can read your network's traffic can take the token and control the queue. Use it only on a network you trust, until Tailscale. Never forward the port on the router.
- **Workers:** their sandbox cannot read the token or the clipboard, connect to the port or listen on it, so they cannot imitate the page either. It also blocks port `9229`, where Node opens a debugger for any of your programs a worker signals; a program you gave another debugger port is not covered. The same limits as below apply (a local daemon such as Docker is outside the sandbox). The page refuses to start beside a worker whose sandbox is older than this rule; a worker started by an older copy of the queue while the page runs is not noticed.
- **Stages** are worked out from the worker's branch, PR and review comments: reading the issue, developing (verifying looks the same), in review, fixing review findings, review ok, then finished, handed off, held or stopped.
- The home board groups work into Working, Needs you, In review and Ready to merge, with queued, not approved, merged work and work included in main below. It includes worker issues outside the active release; a failed repository read is shown as an error. Ready to merge requires current recorded reviews and the queue's PR checks. Usage shows each AI’s usage windows, reset times, and stale or missing readings. Settings shows the queue plan, release information, and controls.
- Open a card or issue key for its timeline, pull requests, checks and latest automated reviews. The Log tab updates while visible and opens only on this Mac at `http://127.0.0.1:47620/`. It shows what the worker said and which tools it ran, not tool results or file contents. A program on this Mac that forwards the port without saying so would make a remote device look local. Pattern-based secret removal can miss a secret written in prose. Logs are kept as long as Claude Code keeps transcripts.
- `status` and the release board ask GitHub and are kept for 5 minutes, workers for 1. "Refresh" reads again; the board and the limits load in the background, and a failed read is tried again after 2 minutes.

### Keep it running

- **Install:** run `bash install.sh` from the main checkout. It writes `~/Library/LaunchAgents/com.agent-setup.queue-ui.plist`, which starts `ui.js --lan` at login (`RunAtLoad`) and restarts it if it stops (`KeepAlive`, throttled to 30 seconds). It loads at your next login, or now with the line `install.sh` prints: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-setup.queue-ui.plist`. Re-run `install.sh` after moving `node`, `gh`, `hc`, `claude` or `agy`, because the job keeps the `PATH` it saw.
- **Check it runs:** `launchctl print gui/$(id -u)/com.agent-setup.queue-ui` (look for `state = running`). Errors go to `~/.claude/queue/ui.err`; stdout goes to `/dev/null`, and the sign-in token is never logged.
- **Open from a phone at home:** find this Mac's address on your home network (System Settings → Network, or `ipconfig getifaddr en0`), open `http://<mac-address>:47620/` on the phone, and sign in with the token as described under **Sign in** above.
- **Restart after pulling new code:** `launchctl kickstart -k gui/$(id -u)/com.agent-setup.queue-ui`. (After re-running `install.sh` to update the plist, run `bootout` below and then `bootstrap` again.)
- **Remove it:** `launchctl bootout gui/$(id -u)/com.agent-setup.queue-ui` and delete `~/Library/LaunchAgents/com.agent-setup.queue-ui.plist`.

### Page design rules

Keep the existing light and dark theme. Use `--bg`, `--side` and `--card` for surfaces; `--text` and `--muted` for copy; `--accent` for actions and errors; `--blue`, `--gold` and `--green` for lane states. Use `--field` for input and select borders and `--line` for separators. Keep meaningful text and field borders legible against their surfaces.

Use a 32px serif h1, 24px sidebar title, 16px headings, 15px body and 14px small text, with weights 400, 600 and 700. Space elements on the 4, 8, 12, 16, 24 and 32px scale. Use 12px panel corners and 22px pill corners. Controls have 44px targets; links have at least 24px targets. Phone inputs use 16px text.

Selected controls need a visible border or weight as well as colour; keyboard focus must remain visible. Show clear loading and empty states and explain errors and retry behavior. New pages should reuse these rules, keep focus across refresh, and announce only changes.

## Background run

`install.sh` writes `~/Library/LaunchAgents/com.agent-setup.queue.plist`, which runs `queue tick` every 5 minutes. It also writes `~/Library/LaunchAgents/com.agent-setup.queue-ui.plist` for the [Web page](#web-page). It loads at your next login, or now with the `launchctl bootstrap` line `install.sh` prints. Re-run `install.sh` after moving `node`, `gh`, `hc`, `claude` or `agy`, because the job keeps the `PATH` it saw.

The timer does nothing until you type `queue start` (with no issue), which arms it even if usage says to wait, except that it also watches workers you started by name. From then until `queue stop` it closes finished workers, fills free slots, and watches the running ones:

- **Network:** while GitHub can't be reached nothing starts. Once it answers three times 10 seconds apart, the queue carries on. A worker idle for two checks gets one message telling it to check what finished before repeating a push or PR; you hear about it if it stays idle for 30 minutes, or is waiting on a question.
- **2 hours:** an issue's working time counts only while the timer sees its worker. At 2 hours the worker is asked to hand off, and the issue is held once it does. It is never killed for this.
- **Sign-in:** if Claude is signed out, or GitHub refuses the worker token, nothing starts and you get one message.
- **Refusals:** the timer sends a message when an unexpected refusal or the set of skipped repos changes. Changing error details for the same skipped repos, failed start, token problem or unexpected error is quiet. Network outages, usage limits, missing usage readings and full slots are quiet. Failed phone sends are retried on the next run.
- **Idle repos:** when a repo has free slots and nothing can start, the timer sends one notice with the number of active release issues needing approval; another notice can follow after work starts there again.
- **Restarts:** workers lost to a Mac restart or an outage are replaced without using up their two tries.
- **Pause:** `queue pause` stops new workers; the timer keeps watching the running ones.

Errors that stop the job itself go to `~/.claude/queue/tick.err`. To remove it: `launchctl bootout gui/$(id -u)/com.agent-setup.queue` and delete the plist.

## Stopping and watching workers

- **Watch:** run `hc ls` (worker terminals are named `q-<repo>-<number>`), open the repo's Herdr space if open, attach via Claude Remote Control (`<repo> #<number>`), or inspect `~/.claude/queue/queue.log`.
- **Stop:** run `queue stop` or `queue stop <repo>#<number>`. It calls `hc kill`, waits 3 seconds, `SIGKILL`s any remaining process groups marked with that worker's `.json` or `.sb` file, and refuses if it is still live. Worker records stay in `state.json`, so stopped issues are not restarted unless named.
- **Finished workers:** a worker's last step is an issue comment starting `<!-- queue-done: ready -->` or `<!-- queue-done: blocked -->` (the old bare `<!-- queue-done -->` still works), with **no** findings section. Unfixed findings and follow-ups are written only to the local leftovers file beside the worktree (`<repo>-wt/queue-<number>.leftovers.md`), one top-level bullet per item (`- [bug] title — details`; indented lines continue it). Only a leading `[bug]` tag is ordinary; `[security]`, `[data-loss]`, unknown tags and untagged items are private. The queue ingests this file on each timer tick, before `closeFinished` messages, and before replacing a worker record or setting a worktree aside (capped at 100 ordinary and 100 private per key; unparseable non-empty files and files refused by the safe read notify the owner once). Notifications (including Discord) and log lines carry only the key, count and command — never titles or details — and private findings send an immediate separate notice. Findings survive restarts, retries and handoffs. Run `queue file <repo>#<n>` to list them in the terminal, and `queue file <repo>#<n> <index>` to file one as `found-by-agent` (never `agent:ready`; nothing is filed unless the repo is private). Agents never post a private finding; only you can file one, on a private repo. Issue comments are never parsed for findings. The next `queue start` closes the worker once it is idle and frees the slot, including a chat you have since continued over Remote Control. A blocked one shows as "Waiting for you" in `queue status`. After answering it, run `queue start <repo>#<number>`. To ask it something later, run `claude --resume "<repo> #<number>"` in its worktree (`<repo>-wt/queue-<number>`) before the PR merges; the worktree is removed once the PR merges. Resume works however long ago it ran (until Claude Code cleans up old transcripts), but re-reads the whole chat; once the prompt cache has expired, a new chat pointed at the PR is usually cheaper. Closing ends its Remote Control chat, so resume from a terminal on this Mac. A resumed session is a normal one, with your own login and no sandbox.
- **Running a finished issue again:** remove and add `agent:ready` after its worker has ended, and the timer runs it once more, with a fresh 2 hours. This needs the issue to have no open PR. An approval from before the worker ended does not count. Stopped issues, and issues that finished before the queue recorded when workers end, need `queue start <repo>#<number>`; until then `queue status` shows them as Held.
- **Cleanup after merge:** on `queue start` or the armed timer (it does not run when the queue is off and no workers are active), once a PR merges and its issue closes as completed with no open PR left, the queue removes any `agent:developing` / `agent:reviewing` label (leaving `agent:ready`) and removes its own worktree (`<repo>-wt/queue-<number>`) and the merged branch. Build output inside build folders (`bin/`, `obj/`, `node_modules/`, `dist/`, etc.) is deleted with the folder; ignored files outside build folders keep the folder. Worktrees with a git operation in progress, uncommitted, untracked, hidden, or unpushed work (including in the worktree's `HEAD` reflog) are kept and listed instead, and the notification is sent only when the reason changes. `-old-` folders and non-queue worktrees are never touched.
- **Handoffs:** at 90% of the 5-hour window or 97% of the week (or after `queue handoff`), a hook tells the worker to push its work, write `<repo>-wt/queue-<number>.handoff.md` and post `<!-- queue-handoff -->` on the issue. The next `queue start` or timer check closes it and, when usage allows, starts a new worker that reads the note. After a typed `queue handoff` it stays down until you run `queue start`. Nothing starts at or above 97% weekly.
- **Claude week at 80% or more:** only issues labelled `gemini-best`, and urgent bugs, start. A raised weekly stop, or naming the issue in `queue start`, starts others anyway.
- **Gemini under 30%** (either window): issues where Codex writes (above) still start. Otherwise, issues labelled `priority: high` and urgent issues still start on Claude. Other issues start on Claude unless Gemini resets within an hour. Issues labelled `gemini-best` wait for Gemini. A raised weekly stop, or naming the issue in `queue start`, starts them anyway. An unreadable Gemini quota holds nothing.
- **Reviews:** a second reviewer is out of quota below 3% in either window. An unreadable quota counts as available. Claude can review alone only when every eligible second reviewer is out of quota and the newest recorded second review of the PR, if any, passed. The PR must name an issue in the same repo (`Closes #n` or `Part of #n`), have no `high-impact` label on the PR or its issues, and touch no file from `.github/high-impact-paths.txt`. A second review is also required if someone else edited the PR text, renamed it, unlinked an issue, or removed `high-impact`. A renamed label is not noticed.
- **Failures:** a worker that vanishes without `queue-done` or a handoff, or never starts, gets one more try from the next `queue start` or timer check, then its issue is held. Three held issues in a row pause the queue. Workers you end with `queue stop` or `queue take` don't count, and neither do 2-hour holds.
- **Messages:** each held issue, pause, handoff, and finished or blocked worker raises a Mac notification, sent when a `queue` command notices it. For your phone too, create a Discord webhook and save its address in `~/.claude/queue/discord-webhook` (`(umask 077; pbpaste > ~/.claude/queue/discord-webhook)`). Workers can't read that file. Unsent messages are kept and retried.
- **Pause or take over:** use `queue pause` to stop new launches, or `queue take <repo>#<number>` to stop one worker and claim its issue.

State and settings live in `~/.claude/queue/state.json` and `~/.claude/queue/settings.json`. Only one `queue status --comment` or worker command runs at a time (port `47610`), and one `queue merge` per repo (`47611`, `47612`). Automerge uses `47613`, clash checks use `47614`, and the web page uses `47620`.

Set `"repos_dir"` in `settings.json` to the absolute folder containing all queue repo checkouts (each with a `.git` directory). The queue refuses to start until this is valid.

## Current limitations

- **macOS only:** sandboxing uses `/usr/bin/sandbox-exec` and hides macOS keychain tools; Windows is not set up or tested.
- **Worker folders:** a worker's shell cannot write its folder's `.claude`, replace the folder or its `.git` file, or redirect git's records, because Claude and git use those outside the sandbox. It can read but not write `~/.claude/shell-snapshots` and `~/.claude/session-env`, which your other sessions load into their shell. It cannot write `~/.codex`, `~/.claude/jobs`, `~/.claude/daemon` or `~/.claude/daemon.json`, read the Codex login, or connect to Codex's background server. A folder that no longer matches is not reused. An issue that must change `.claude` ends as blocked.
- **The sandbox is a list of denials:** anything not listed stays readable and writable, such as `~/.claude/projects` and `~/.gemini` (its `config`, `skills`, `extensions`, rule files, settings, hooks, plugins and `bin` are closed). Of the folders beside the queue repos, only git checkouts (and their `-wt` folders) are closed, and only those there when the worker starts. A worker that posts as you can still write a comment that a later worker trusts.
- **Quick check:** it has the sandbox's limits above. The PR's code can still write caches your own builds reuse (the pnpm store, NuGet packages). Homebrew is closed to it, as is every folder on the `PATH` of the process that started the check or worker. A folder only on another process's `PATH` is not. It can connect to local sockets (Docker, a .NET build server already running): the check only tells an honest build not to use build servers. Processes it leaves in the background stay sandboxed but are not stopped, and one can read the token from the environment of the later `gh` or of a running worker. It keeps your real home folder.
- **Sandboxing is best-effort:** Claude itself runs outside the sandbox so it can stay signed in via the keychain; only its shell commands and file tools are restricted. `worker-gate.js` blocks direct `queue`, review, label, and issue-edit `gh` calls in Bash, but a script file or `curl` can bypass it.
- **Reviews:** a PR's text is written by whoever opened it and can still try to talk a reviewer into "ok". A worker holds the same GitHub token as `queue merge`, so it could call the merge API itself; `worker-gate.js` does not stop that. The record is only as safe as the programs that write it: `claude` and `agy` in `~/.local/bin` are closed to workers, as are `node` and `gh` from Homebrew. A worker that uses up the second reviewer's quota still gets the Claude-alone rule on low-impact work when every eligible second reviewer is out of quota.
- **Hardcoded config:** `OWNER` and the two merging repos live in code.
- **Automatic merge is for queue work only:** see [Automatic merge](#automatic-merge). `queue start` typed by hand merges nothing.
- **External disk:** the job reads the repos on the external volume through `node`'s macOS file access. A different `node` may need that access granted again; `tick.err` would show "Operation not permitted".
- **Outages are not tested live:** the tests fake them. Turning Wi-Fi off for 1 and 15 minutes is part of the supervised trial (#13).
- **Admin flag on `party-games`:** `queue merge` passes `--admin` only to skip the required approval; on a PR the bot opened you could give it instead.
- **Usage gating:** `queue start` refuses when Claude usage is unknown, runs at most 1 worker if the 5-hour reading is not fresh (older than 30 minutes or after a reset), stops at 80% 5-hour (reserving 7% per running worker), and stops at 90% weekly unless raised with `weekly_stop`.
- **Merge scope:** `queue merge` only merges owner or bot PRs targeting `develop` and refuses forks, drafts, and owner-wait labels. On exit `2` (unknown), inspect the PR before retrying.
- **GitHub API caps:** fails if a repo has more than 100 `agent:ready` issues or if `labels`, `assignees`, `blockedBy`, or `closedByPullRequestsReferences` paginate.

Run all tracked tests locally with `node scripts/test.js`; update `scripts/test-files.txt` when adding or removing test files. CI runs the suite and installs twice in an empty home on macOS for every PR and push to main.

## Live copy

The live setup (hooks, skills, `queue`, both background jobs, the `CLAUDE.md` import, the Gemini rules, the Codex profiles and the Herdr mod) can run from a clean copy of one commit on `main`, so edits in a checkout change nothing live. macOS only. Until the first update, the checkout you installed from stays live.

- **First update:** run the script from any up-to-date clone, not by pulling the live checkout: `node <clone>/scripts/update.js <40-hex commit>`. It first copies what the live checkout has at `HEAD`, as the first rollback target.
- **Later updates:** `node ~/.claude/queue/live/update.js <40-hex commit>`.
- **Roll back:** `node ~/.claude/queue/live/update.js rollback`, no network needed. Running it again goes forward.
- **What an update does:** checks that the commit's `Tests` push run on `main` is green, runs the tests in a clean clone, pauses the queue, waits up to 4 hours for every `q-*` terminal to close (it stops none; close a finished or parked one with `queue stop <repo>#<number>`), repoints `~/.claude/queue/live/current`, runs `install.sh` through it, restarts the page and checks hooks, page version and `repos_dir`. A failed check switches back by itself. `--fail-check` fails that last check on purpose.
- **Pause:** a pause you set stays. If you interrupt an update while it waits, the queue stays paused until you run `queue resume`.
- **By hand, if rollback fails:** run `rollback` again. If that also fails, point `current` at a good copy (the script prints which) with `ln -sfn ~/.claude/queue/live/<sha> ~/.claude/queue/live/current`, then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-setup.queue-ui.plist` (already loaded: `launchctl kickstart -k gui/$(id -u)/com.agent-setup.queue-ui`).
- **Last resort, back to the checkout:** `ln -sfn <checkout> ~/.claude/queue/live/current` and restart the page as above. `update.js` refuses to run until `current` points at a `<sha>` folder again. To run `install.sh` from the checkout instead, first change the path in the `CLAUDE.md` import and the Gemini rules line back to it (or it moves your `CLAUDE.md` to its backup folder and writes a new one), then delete the `current` link.
- **Old copies:** after a successful update only the new copy and the rollback target stay; other commit folders in `live`, including unfinished `*.new` ones, are deleted. Nothing is deleted after a failed update or a rollback, or while a `q-*` worker is running. A copy with local changes, or with a process running from it, is kept and named in the output. Before replacing a copy with local changes, the updater renames it to `<sha>.kept-<time>` and never deletes it. When the update that brings this in is run by the installed (previous) updater, cleanup starts with the next one.
