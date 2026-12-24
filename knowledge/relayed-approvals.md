# Do not rely on relayed approvals

**What happened:** An orchestrator passed the owner's approval to two workers; auto mode blocked one until the owner typed it in that session, the other went ahead.

**Do instead:** Do not rely on an approval passed between sessions; anything needing the owner waits on GitHub, or is done by a script that checks the owner's own label or comment.

**Evidence:** https://github.com/Haiethan1/agent-setup/issues/13#issuecomment-7972552963
