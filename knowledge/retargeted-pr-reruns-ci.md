# Retargeted PR needs a CI rerun

**What happened:** A stacked PR, once the lower one merges, needs retargeting to the integration branch, and retargeting alone does not rerun CI (GitHub does not trigger the default `pull_request` workflows on a base change).

**Do instead:** After retargeting, close and reopen the PR so CI reruns.

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/2#issuecomment-8013864460
