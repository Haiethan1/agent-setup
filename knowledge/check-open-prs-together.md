# Check open related PRs together

**What happened:** Each worker checks only its own PR; after a five-PR run they were merged together by hand in order to verify them (it passed).

**Do instead:** Before handing several related PRs to the owner, merge them in a throwaway clone and run the repo's verify command; push and merge nothing. That runs unmerged code: do it in a sandbox with no GitHub token or SSH key, or leave it to the owner (#46).

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/68 and https://github.com/Haiethan1/agent-setup/issues/2#issuecomment-8013864460
