# List leftover findings in the finish report

**What happened:** Bugs found but not fixed lived only in PR text, and became issues only because the owner asked.

**Do instead:** Never post unfixed findings or follow-ups on the PR or issue (the repos are public). In queue runs, write them only to the local leftovers file named in the run message (`- [bug] title — details`, using `[security]` or `[data-loss]` for sensitive items); in attended runs, tell the owner in the session.

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/69
