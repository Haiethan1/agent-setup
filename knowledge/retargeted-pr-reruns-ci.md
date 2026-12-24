# Retargeted PR needs a CI rerun

**What happened:** A stacked PR was opened against the lower PR's branch and has to be retargeted once that merges. A base change alone does not trigger GitHub's default `pull_request` workflows (GitHub's documented defaults; not yet observed in our runs).

**Do instead:** After retargeting, close and reopen the PR so CI reruns.

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/2#issuecomment-8013864460
