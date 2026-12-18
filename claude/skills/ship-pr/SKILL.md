---
name: ship-pr
description: Take a finished change to a reviewed PR in the user's own repos - push, review in parallel with a Claude subagent (Sonnet, or Opus for large or risky diffs) and a Gemini (agy) agent, post both reviews on the PR, fix findings, then merge only if the repo's AGENTS.md allows it. Use after implementing and verifying a change, whenever opening a PR or before merging one (ValorantApp, party-games).
---

# Ship a PR

The flow is the same in every repo. What may be merged, and by whom, comes from that repo's AGENTS.md.
If AGENTS.md doesn't say Claude may merge, the owner merges.

1. **Build.** Delegate drafts and boilerplate to agy (`antigravity` skill). Run the repo's verify step.
2. **PR** into `develop` with the issue link and the verify verdict.
3. **Review twice, in parallel, in one message.** Rubric: the repo's `REVIEW.md`.
   - **Claude:** Agent tool, `model: sonnet`. Use `model: opus` only if the diff is over ~400 changed lines (not counting
     lockfiles or generated files) or touches auth, secrets, permissions, payments, data migrations or deletion, or CI. Fresh (not a fork), read-only. Give it the PR number and `REVIEW.md`; tell it not to
     rely on the PR description, to read the diff with `gh pr diff`, to name the head commit it reviewed, and to end with `VERDICT: ok` or `VERDICT: changes needed`.
   - **Gemini:** the repo's review script if it has one (party-games: `pnpm review-pr <n>`, which also posts the comment).
     Otherwise `git worktree add --detach <scratchpad>/review <PR head>` (a clean checkout has no local secrets), write
     `gh pr diff <n>` to `pr.diff` in it, and run `agy-run.sh read` from there with the same instructions.
4. **Post** each review as a PR comment headed `## Automated review (Claude <Sonnet|Opus>)` or `## Automated review (Gemini)`
   (`gh pr comment <n> --body-file`), naming the reviewed commit SHA. Check a review for secrets, host names and IPs first; the repos may be public.
5. **Fix** real findings, push, and review again: a verdict only covers the commit it read. Answer rejected findings on the PR
   with the reason. After two rounds without agreement, stop and ask the owner.
6. **Merge or hand off** as AGENTS.md says. A missing or unclear verdict counts as `changes needed`. Never merge into `main`,
   never use `--admin`, never change rulesets or checks to get a merge through.
