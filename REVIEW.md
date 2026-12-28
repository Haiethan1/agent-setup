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
tokens, review rules, hooks, and the installer.
Report only real problems. Give each finding a file:line and a concrete failure.
Report pre-existing security or data loss problems privately to the owner, never
in a public issue.
End the review with exactly one of these lines:
VERDICT: ok
VERDICT: changes needed
