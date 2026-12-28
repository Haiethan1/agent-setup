# Review instructions

Check in this order:

1. Sandbox and worker boundaries: check for access to owner credentials, live state,
   or commands that escape the sandbox. Check token handling for leaks or wrong login.
2. Merge and review rules: check that unapproved work, stale reviews, failed CI,
   protected paths, or the wrong commit cannot pass the merge gate.
3. Hooks and installer: check that direct merges stay blocked when hooks are set up,
   and that installation does not lose existing files or break links.
4. Queue state and concurrency: check for lost state, duplicate workers or merges,
   unsafe recovery, and interference between tests and the live queue.
5. Other behavior and tests: check concrete regressions, failure handling, and test
   coverage. Tests must use temporary homes and avoid live data.

The owner must personally review changes to sandbox, worker and merge rules,
tokens, review rules, hooks, the installer, and the updater.
Report only real problems. Give each finding a file:line and a concrete failure.

| Origin | Kind | Action |
| --- | --- | --- |
| Caused by this PR | Major, security, data loss, or regression | Fixed before merge |
| Caused by this PR | Other minor issue | Recorded, not blocking; stays in the posted review |
| Already there | Ordinary bug | Recorded locally, never posted on the PR |
| Already there | Security or data loss | Raised privately to the owner; agents never post or file it. Only the owner may file it, with `queue file`, on a repo GitHub confirms is private |

One exception to "Fixed before merge": after two review rounds without agreement, the
referee in ship-issue's "Stuck PRs" may rule that a major problem or regression is not fixed
now. It is listed under Known limits (queue runs record it locally). The referee never
overrules security or data loss this PR causes. Reviewers still report and judge every
finding by the table; the session applies the ruling, and `queue merge` does not.

The last column records the owner's decisions of 2026-12-28 (PR #146); neither is a finding.

End the review with exactly one of these lines:
VERDICT: ok
VERDICT: changes needed
