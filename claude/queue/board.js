// Classification uses queue.plan's status and reasons; completed issues take precedence.
function column(issue, facts) {
  if (facts.released) return 'released';
  if (facts.merged) return 'merged';
  if (facts.waiting) return 'waiting on the owner';
  if (facts.ready) return 'ready to merge';
  if (facts.reviewing) return 'in review';
  if (facts.working) return 'working';
  if (issue.status === 'Not approved') return 'not approved';
  if (issue.status === 'Blocked' || (issue.status === 'Ready' && !issue.why)) return 'queued'; // approved, and waits for another issue
  return 'waiting on the owner';
}

// Display decisions are kept independent of the page and never infer readiness from comments.
function presentation(issue, worker, live, readiness, queue = {}) {
  const agent = !worker ? null : worker.codex ? 'Codex' : issue.gemini ? 'Gemini' : 'Claude';
  const since = worker && (worker.ended || worker.started || worker.approved) || issue.since || null;
  if (worker?.reportedBlocked) return { column: 'waiting on the owner', reason: 'Worker reported blocked: answer on GitHub, then start again', action: 'answer', agent, since };
  if (issue.held) return { column: 'waiting on the owner', reason: `Held: ${issue.held}. Run \"queue retry ${issue.key}\" on the Mac`, agent, since };
  if (live?.status === 'blocked') return { column: 'waiting on the owner', reason: 'Waiting at its terminal on the Mac', agent, since };
  if (worker?.failed || worker?.stopped) return { column: 'waiting on the owner', reason: worker.failed ? 'Worker failed; start again' : 'Stopped; start again', action: 'start', agent, since };
  if (readiness) {
    if (readiness.facts?.length || readiness.owner || readiness.asked) return { column: 'waiting on the owner', reason: [...(readiness.facts || []), readiness.owner, readiness.asked].filter(Boolean).join('; '), action: 'pr', agent, since };
    const hold = readiness.status?.find(text => text.startsWith('labelled '));
    if (hold) return { column: 'waiting on the owner', reason: `Held: ${hold}; review the PR`, action: 'pr', agent, since };
    if (!Array.isArray(readiness.status) || !Array.isArray(readiness.facts) || !Array.isArray(readiness.recorded) || readiness.status.length || !readiness.recorded.some(([who, record]) => who === 'Claude' && record?.ok) || !readiness.recorded.some(([who, record]) => ['Gemini', 'Codex'].includes(who) && record?.ok) || readiness.recorded.some(([, record]) => !record?.ok)) return { column: 'in review', reason: readiness.status?.join('; ') || 'Waiting for both recorded reviews', agent, since };
    if (worker?.finished && !worker.reportedBlocked && !worker.handedOff && !worker.cleaned && queue.on && !queue.paused && queue.merge !== false && queue.automerge !== false) return { column: 'ready to merge', reason: 'CI and both reviews passed. The queue merges it next', agent, since };
    const next = queue.on === false ? 'turn on the queue' : queue.paused ? 'resume the queue' : queue.merge === false || queue.automerge === false ? 'enable automatic merging for this repo' : !worker?.finished ? 'wait for the worker to finish or merge manually' : 'waiting for the queue to confirm merge eligibility';
    return { column: 'ready to merge', reason: `CI and both reviews passed; ${next}`, agent, since };
  }
  return { agent, since };
}

function releaseState(prs, compare) {
  const merged = prs.filter(pr => pr.state === 'MERGED');
  if (!merged.length) return { merged: true, reason: 'closed without a PR' };
  if (!compare || merged.some(pr => !pr.mergeCommit?.oid || pr.baseRefName !== 'develop')) return { merged: true, reason: 'release state unknown' };
  return merged.some(pr => compare.has(pr.mergeCommit.oid)) ? { merged: true } : { released: true };
}

// The timer never starts these again by itself.
function halted(worker, status) {
  if (!worker || !['Developing', 'Ready', 'Reviewing', 'Blocked'].includes(status)) return false;
  return Boolean(worker.stopped || (worker.finished && status === 'Developing') || (!worker.finished && worker.handedOff && worker.parked));
}

function readBoard(state, { q = require('./queue'), waiting = require('./waiting'), login = q.DEPS.login, readRecord = require('./reviews').readRecord, reviewDir = require('path').join(q.STATE_DIR || '', 'reviews') } = {}) {
  let run;
  const settings = q.readSettings ? q.readSettings(q.STATE_DIR) : {};
  return Object.entries(q.REPOS).map(([name, config]) => {
    try {
      run ||= login();
      q.resume(state); // in memory only: a handed-off issue is queued again, as "queue status" says
      const repo = q.readRepo(run, name, state);
      const known = new Set(repo.issues.map(i => i.number));
      const activeWorkers = Object.entries(state.workers || {}).filter(([, w]) => !w.cleaned || w.failed || w.stopped || w.reportedBlocked).map(([key]) => key);
      const missing = [...new Set([...activeWorkers, ...Object.keys(state.held || {})])]
        .filter(key => key.startsWith(name + '#')).map(key => Number(key.split('#')[1]))
        .filter(n => Number.isSafeInteger(n) && n > 0 && !known.has(n));
      if (missing.length) {
        const fields = missing.map(n => `i${n}:issue(number:${n}){number title state stateReason lastEditedAt labels(first:50){pageInfo{hasNextPage} nodes{name}} assignees(first:10){pageInfo{hasNextPage} nodes{login}} subIssues{totalCount} blockedBy(first:50){pageInfo{hasNextPage} nodes{number state stateReason repository{name}}} closedByPullRequestsReferences(first:20,includeClosedPrs:true){pageInfo{hasNextPage} nodes{number state repository{nameWithOwner}}} timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name updatedAt}}}} renames:timelineItems(last:1,itemTypes:[RENAMED_TITLE_EVENT]){nodes{... on RenamedTitleEvent{createdAt}}}}`).join(' ');
        const answer = q.api(run, 'graphql', '-f', `query={repository(owner:"${q.OWNER}",name:"${name}"){${fields}}}`);
        if (answer.errors || !answer.data?.repository) throw Error('could not read worker issues');
        for (const n of missing) {
          const issue = answer.data.repository[`i${n}`];
          if (!issue || ['labels', 'assignees', 'blockedBy', 'closedByPullRequestsReferences'].some(field => !issue[field] || issue[field].pageInfo?.hasNextPage)) throw Error(`could not read worker issue #${n}`);
          repo.issues.push(issue);
        }
      }
      // An umbrella's sub-issues are the work, and a cancelled issue is not going to be released.
      const judged = q.plan([repo], state).judged.filter(i => (i.listed || (repo.issues.find(source => source.number === i.number)?.state === 'OPEN' && (state.workers?.[i.key] || Object.hasOwn(state.held || {}, i.key)))) && !['Umbrella', 'Cancelled'].includes(i.status));
      const shown = new Set(judged.map(i => i.number));
      const closed = repo.issues.filter(i => shown.has(i.number) && i.state !== 'OPEN');
      let closing = {};
      if (closed.length) {
        const fields = closed.map(i => `i${i.number}:issue(number:${i.number}){closedByPullRequestsReferences(first:100,includeClosedPrs:true){pageInfo{hasNextPage} nodes{state repository{nameWithOwner} baseRefName mergeCommit{oid}}}}`).join(' ');
        const result = q.api(run, 'graphql', '-f', `query={repository(owner:"${q.OWNER}",name:"${name}"){${fields}}}`);
        if (result.errors || !result.data?.repository) throw new Error('could not read closing PRs');
        closing = result.data.repository;
        for (const issue of closed) if (!closing[`i${issue.number}`] || closing[`i${issue.number}`].closedByPullRequestsReferences.pageInfo.hasNextPage) throw new Error(`could not read all closing PRs for #${issue.number}`);
      }
      let ahead = null, commits = null;
      try {
        const pages = JSON.parse(run('api', '--paginate', '--slurp', `repos/${q.OWNER}/${name}/compare/main...develop?per_page=100`));
        ahead = pages[0].ahead_by;
        const shas = pages.flatMap(p => p.commits.map(c => c.sha));
        if (!Number.isInteger(ahead) || shas.length !== ahead || new Set(shas).size !== ahead) throw new Error('incomplete comparison');
        commits = new Set(shas);
      } catch { if (!Number.isInteger(ahead)) ahead = null; }
      const releases = JSON.parse(run('pr', 'list', '-R', `${q.OWNER}/${name}`, '--state', 'merged', '--base', 'main', '--head', 'develop', '--limit', '30', '--json', 'mergedAt'));
      const lastRelease = releases.map(r => r.mergedAt).filter(Boolean).sort().at(-1) || null;
      const openPrs = q.pages(run, `repos/${q.OWNER}/${name}/pulls?state=open&per_page=100`).flat();
      const items = judged.map(issue => {
        const source = repo.issues.find(i => i.number === issue.number);
        const worker = state.workers?.[issue.key];
        const linked = new Set(source.closedByPullRequestsReferences.nodes.filter(p => p.state === 'OPEN' && p.repository?.nameWithOwner === `${q.OWNER}/${name}`).map(p => p.number));
        const prs = openPrs.filter(pr => linked.has(pr.number));
        const pr = prs[0];
        let facts = {}, reason = issue.why || '', unknown = [];
        if (source.state !== 'OPEN') {
          // Another repo's commits are not in this comparison, so its PRs prove nothing about this release.
          facts = releaseState(closing[`i${issue.number}`].closedByPullRequestsReferences.nodes
            .map(p => p.repository?.nameWithOwner === `${q.OWNER}/${name}` ? p : { ...p, baseRefName: null }), commits);
          reason = facts.reason || '';
        } else if (halted(state.workers?.[issue.key], issue.status)) {
          facts.waiting = true; // whatever its labels say, nothing runs until the owner starts it again
          reason = `stopped: "queue start ${issue.key}" continues it`;
        } else if (['Developing', 'Ready'].includes(issue.status) || (issue.status === 'Blocked' && Object.hasOwn(state.handoff, issue.key))) { // its PR is not the owner's yet
          facts.working = issue.status === 'Developing';
        } else {
          const reasons = prs.flatMap(pr => [...waiting.whyFacts(run, `${q.OWNER}/${name}`, config, pr), ...waiting.extractSections(pr.body).needs]).filter(r => r.trim());
          unknown = reasons.filter(r => r === 'protected files: could not check' || r === 'opened by unknown');
          const ownerReasons = reasons.filter(r => !unknown.includes(r));
          if (ownerReasons.length) { facts.waiting = true; reason = [issue.why, ...ownerReasons, ...unknown].filter(Boolean).join('; '); }
          facts.working = issue.status === 'Reviewing';
        }
        let readiness;
        if (pr && source.state === 'OPEN' && issue.status === 'Reviewing' && !facts.waiting) {
          try {
            if (unknown.length) throw Error('PR checks could not be read');
            const full = q.api(run, `repos/${q.OWNER}/${name}/pulls/${pr.number}`);
            const result = q.api(run, 'graphql', '-f', `query={repository(owner:"${q.OWNER}",name:"${name}"){p${pr.number}:pullRequest(number:${pr.number}){headRefOid latestOpinionatedReviews(first:100){pageInfo{hasNextPage} nodes{state author{login}}}}}}`);
            if (result.errors) throw Error('reviews could not be read');
            const check = result.data?.repository?.[`p${pr.number}`];
            if (!check?.latestOpinionatedReviews?.pageInfo || check.latestOpinionatedReviews.pageInfo.hasNextPage || !Array.isArray(check.latestOpinionatedReviews.nodes)) throw Error('reviews could not be read');
            readiness = waiting.prReadiness({ run, repo: `${q.OWNER}/${name}`, config, pr, full, check, validName: /^[A-Za-z0-9_.-]+$/.test(name), validNumber: n => Number.isSafeInteger(n) && n > 0, readRecord, reviewDir });
            if (full.draft || config.merge === false || full.user?.login !== q.OWNER || full.head?.repo?.full_name !== `${q.OWNER}/${name}` || full.base?.ref !== 'develop') readiness.status.push('PR is not eligible for queue merge');
          } catch { readiness = { facts: [], status: ['PR readiness could not be read'], recorded: [] }; }
        }
        const labels = source.labels?.nodes || [];
        const approved = source.timelineItems?.nodes?.filter(e => e.label?.name === 'agent:ready').at(-1)?.createdAt;
        const extra = presentation({ key: issue.key, gemini: labels.some(l => l.name === 'gemini-best'), held: Object.hasOwn(state.held || {}, issue.key) ? state.held[issue.key] || 'awaiting your action' : null, since: pr?.created_at || approved }, worker, null, readiness, { on: state.on, paused: state.paused, merge: config.merge, automerge: settings.automerge?.[name] });
        if (!['merged', 'released'].includes(column(issue, facts)) && extra.column) { if (extra.reason && (extra.reason.startsWith('Held:') || !reason.includes('queue start'))) reason = extra.reason; facts = {}; }
        const col = extra.column && !['merged', 'released'].includes(column(issue, facts)) ? extra.column : column(issue, facts);
        return { key: issue.key, title: issue.title, column: col, reason, agent: extra.agent, since: extra.since, action: extra.action || (Object.hasOwn(state.held || {}, issue.key) ? (pr ? 'pr' : 'issue') : halted(worker, issue.status) ? 'start' : col === 'waiting on the owner' ? (pr ? 'pr' : 'issue') : null), pr: pr && { number: pr.number, url: pr.html_url }, issueUrl: `https://github.com/${q.OWNER}/${name}/issues/${issue.number}`, notStarted: labels.some(l => l.name === 'needs-owner') && !worker && !pr };
      });
      return { name, partial: !commits, release: repo.release, ahead, lastRelease, items };
    } catch (e) { return { name, error: q.firstLine(e) || 'reading failed' }; }
  });
}
// Worker status can change independently of the slower GitHub board read.
function mergeWorkers(board, rows, state) {
  if (!board) return board;
  const copies = board.map(repo => ({ ...repo, items: repo.items?.map(item => ({ ...item })) }));
  for (const row of rows) {
    const repo = copies.find(r => r.name === row.key.split('#')[0]);
    if (!repo || repo.error) continue;
    const worker = state.workers?.[row.key];
    let item = repo.items.find(i => i.key === row.key);
    const extra = presentation({ key: row.key, held: Object.hasOwn(state.held || {}, row.key) ? state.held[row.key] || 'awaiting your action' : null }, worker, { status: row.liveStatus }, null);
    if (!item && worker?.finished && !extra.column) continue;
    if (!item) { item = { key: row.key, title: row.key, column: 'working', reason: row.stage, issueUrl: `https://github.com/${require('./queue').OWNER}/${row.key.replace('#', '/issues/')}` }; repo.items.push(item); }
    if (extra.column && !['merged', 'released'].includes(item.column)) { const agent = item.agent; delete item.action; Object.assign(item, extra); if (agent) item.agent = agent; }
    if (!item.pr && row.pr) item.pr = row.pr;
    if (item.column === 'waiting on the owner' && !item.action) item.action = item.pr ? 'pr' : 'issue';
    if (!item.agent && extra.agent) item.agent = extra.agent;
    if (!item.since && extra.since) item.since = extra.since;
  }
  return copies;
}
module.exports = { column, releaseState, readBoard, presentation, mergeWorkers };
