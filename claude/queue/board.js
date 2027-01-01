// Classification uses queue.plan's status and reasons; completed issues take precedence.
function column(issue, facts) {
  if (facts.inMain) return 'included in main';
  if (facts.merged) return 'merged';
  if (facts.waiting) return 'waiting on the owner';
  if (facts.ready) return 'ready to merge';
  if (facts.reviewing) return 'in review';
  if (facts.working) return 'working';
  if (issue.status === 'Not approved') return 'not approved';
  if (issue.status === 'Paused' || issue.status === 'Blocked' || (issue.status === 'Ready' && !issue.why)) return 'queued'; // approved, and waits for another issue
  return 'waiting on the owner';
}

// Display decisions are kept independent of the page and never infer readiness from comments.
function presentation(issue, worker, live, readiness, queue = {}) {
  const agent = !worker ? null : worker.codex ? 'Codex' : issue.gemini ? 'Gemini' : 'Claude';
  const since = worker && (worker.ended || worker.started || worker.approved) || issue.since || null;
  if (worker?.reportedBlocked && !(issue.status === 'Ready' && !issue.why)) return { column: 'waiting on the owner', reason: 'Worker reported blocked: answer on GitHub, then start again', action: 'answer', agent, since };
  if (issue.held) return { column: 'waiting on the owner', reason: `Held: ${issue.held}. Run \"queue retry ${issue.key}\" on the Mac`, agent, since };
  if (live?.status === 'blocked') return { column: 'waiting on the owner', reason: 'Waiting at its terminal on the Mac', agent, since };
  if (worker?.failed || worker?.stopped) return { column: 'waiting on the owner', reason: worker.failed ? 'Worker failed; start again' : 'Stopped; start again', action: 'start', agent, since };
  if (readiness) {
    if (worker && !worker.finished) return { column: 'in review', reason: 'Waiting for the worker to finish', agent, since };
    const info = text => text === 'already sent back once for an automatic fix round' || text === 'queue merge refuses this repo';
    const facts = (readiness.facts || []).filter(text => !info(text) && text !== 'draft' && text !== 'protected files: could not check' && text !== 'opened by unknown');
    if (facts.length || readiness.owner || readiness.asked) return { column: 'waiting on the owner', reason: [...facts, readiness.owner, readiness.asked].filter(Boolean).join('; '), action: 'pr', agent, since };
    const statuses = readiness.status || [];
    const unknown = text => /could not (?:be read|read|check|be verified)|has not worked out whether it merges|cannot show that only/.test(text) || /^CI is not green: .+ is (?:in_progress|queued|pending|waiting|requested)$/.test(text) || text.startsWith('CI has no successful run of:');
    const problems = statuses.filter(text => !unknown(text) && text !== 'PR is not eligible for queue merge' && text !== 'Draft PR');
    if (problems.length) return { column: 'waiting on the owner', reason: problems.join('; '), action: 'pr', agent, since };
    if (statuses.includes('Draft PR')) return { column: 'in review', reason: 'Draft PR', agent, since };
    if (!Array.isArray(readiness.status) || !Array.isArray(readiness.facts) || !Array.isArray(readiness.recorded) || statuses.some(unknown)) return { column: 'in review', reason: statuses.join('; ') || 'PR readiness could not be read', agent, since };
    const reviewed = readiness.recorded.some(([who, record]) => who === 'Claude' && record?.ok) && readiness.recorded.some(([who, record]) => ['Gemini', 'Codex'].includes(who) && record?.ok) && !readiness.recorded.some(([, record]) => !record?.ok);
    if (!reviewed) return queue.scheduled ? { column: 'in review', reason: 'Waiting for both recorded reviews', agent, since } : { column: 'waiting on the owner', reason: 'No queue merge is scheduled: check its reviews, then merge it' + (statuses.length ? '; ' + statuses.join('; ') : ''), action: 'pr', agent, since };
    if (queue.scheduled) return { column: 'ready to merge', reason: 'CI and both reviews passed. The queue merges it next', agent, since };
    const next = queue.on === false ? 'turn on the queue' : queue.paused ? 'resume the queue' : queue.merge === false || queue.automerge === false ? 'enable automatic merging for this repo' : 'waiting for the queue to confirm merge eligibility';
    return { column: 'ready to merge', reason: `CI and both reviews passed; ${next}`, agent, since };
  }
  return { agent, since };
}

function releaseState(prs, compare) {
  const merged = prs.filter(pr => pr.state === 'MERGED');
  if (!merged.length) return { merged: true, reason: 'closed without a PR' };
  if (!compare || merged.some(pr => !pr.mergeCommit?.oid || pr.baseRefName !== 'develop')) return { merged: true, reason: 'could not tell whether it is in main' };
  return merged.some(pr => compare.has(pr.mergeCommit.oid)) ? { merged: true } : { inMain: true };
}

// The timer never starts these again by itself.
function halted(worker, status) {
  if (!worker || !['Developing', 'Ready', 'Reviewing', 'Blocked'].includes(status)) return false;
  return Boolean(worker.stopped || (worker.finished && status === 'Developing') || (!worker.finished && worker.handedOff && worker.parked));
}

// These gates can change while the GitHub-derived board is cached.
function fixGate(key, worker, state) {
  if (!worker?.fix || !worker.handedOff || worker.finished || worker.stopped || worker.failed || worker.reportedBlocked) return null;
  const repo = key.split('#')[0];
  if (Object.hasOwn(state.held || {}, key)) return { reason: `Held: ${state.held[key] || 'awaiting your action'}. Run "queue retry ${key}" on the Mac`, action: 'issue' };
  if ((state.taken || []).includes(key)) return { reason: `Taken by you; run "queue start ${key}" to continue`, action: 'start' };
  if (worker.parked) return { reason: `Parked by queue handoff; run "queue start ${key}" to continue`, action: 'start' };
  if (state.on === false) return { reason: 'Queue is off; run "queue start" to turn it on', action: 'start' };
  if (state.paused) return { reason: 'Queue is paused; run "queue resume" to continue', action: 'issue' };
  if (state.pausedRepos?.includes(repo)) return { reason: `${repo} is paused; run "queue resume ${repo}" to continue`, action: 'issue' };
  return null;
}

function readBoard(state, { q = require('./queue'), waiting = require('./waiting'), login = q.DEPS.login, readRecord = require('./reviews').readRecord, reviewDir = require('path').join(q.STATE_DIR || '', 'reviews'), workerPr = require('./automerge').workerPr } = {}) {
  let run;
  const settings = q.readSettings ? q.readSettings(q.STATE_DIR) : {};
  let seen = {};
  try { seen = JSON.parse(require('fs').readFileSync(require('path').join(q.STATE_DIR, 'automerge.json'), 'utf8')).seen || {}; } catch { /* missing or unreadable */ }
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
      // An umbrella's sub-issues are the work, and a cancelled issue is not going to be included in main.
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
          // Another repo's commits are not in this comparison, so its PRs prove nothing about inclusion in main.
          facts = releaseState(closing[`i${issue.number}`].closedByPullRequestsReferences.nodes
            .map(p => p.repository?.nameWithOwner === `${q.OWNER}/${name}` ? p : { ...p, baseRefName: null }), commits);
          reason = facts.reason || '';
        } else if (prs.length > 1) {
          facts.waiting = true; reason = 'more than one open PR; the queue will not merge';
        } else if (halted(state.workers?.[issue.key], issue.status)) {
          facts.waiting = true; // whatever its labels say, nothing runs until the owner starts it again
          reason = `stopped: "queue start ${issue.key}" continues it`;
        } else if (['Developing', 'Ready'].includes(issue.status) || (issue.status === 'Blocked' && Object.hasOwn(state.handoff, issue.key))) { // its PR is not the owner's yet
          facts.working = issue.status === 'Developing';
        } else {
          const reasons = prs.flatMap(pr => [...waiting.whyFacts(run, `${q.OWNER}/${name}`, config, pr), ...waiting.extractSections(pr.body).needs]).filter(r => r.trim() && !/^\s*(?:[-*+]\s*)?(?:none|n\/a|nothing)\.?\s*$/i.test(r) && r !== 'already sent back once for an automatic fix round' && r !== 'queue merge refuses this repo');
          unknown = reasons.filter(r => r === 'protected files: could not check' || r === 'opened by unknown');
          const ownerReasons = reasons.filter(r => !unknown.includes(r) && r !== 'draft');
          if (ownerReasons.length && reasons.includes('draft')) ownerReasons.unshift('draft');
          if (ownerReasons.length && (!worker || worker.finished)) { facts.waiting = true; reason = [issue.why, ...ownerReasons, ...unknown].filter(Boolean).join('; '); }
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
            if (full.user?.login !== q.OWNER && !require('../skills/review-pr/review').isBot(full.user)) readiness.status.push(`opened by ${full.user?.login || 'unknown'}`);
            if (full.head?.repo?.full_name !== `${q.OWNER}/${name}`) readiness.status.push('from a fork');
            if (full.base?.ref !== 'develop') readiness.status.push(`base ${full.base?.ref || 'unknown'}, not develop`);
            if (full.draft) readiness.status.push('Draft PR');
          } catch { readiness = { facts: [], status: ['PR readiness could not be read'], recorded: [] }; }
        }
        let scheduled = false;
        if (pr && prs.length === 1 && state.on && !state.paused && config.merge !== false && settings.automerge?.[name] !== false && worker?.finished && !worker.cleaned && !worker.handedOff && !worker.reportedBlocked && !(state.taken || []).includes(issue.key) && !state.held?.[issue.key]) {
          try { scheduled = workerPr(run, name, issue.number)?.number === pr.number; } catch { /* eligibility unknown */ }
        }
        const last = seen?.[issue.key];
        const lastBlocks = pr && last && last.head === pr.head?.sha && ['refused', 'unknown'].includes(last.result) && (!worker || (worker.finished && !worker.handedOff && !worker.stopped && !worker.failed && !worker.reportedBlocked));
        if (lastBlocks) {
          facts.waiting = true; reason = last.text; readiness = null;
        }
        const labels = source.labels?.nodes || [];
        const approved = source.timelineItems?.nodes?.filter(e => e.label?.name === 'agent:ready').at(-1)?.createdAt;
        const waitingFix = worker?.fix && worker.handedOff && !worker.finished && !worker.stopped && !worker.failed && !worker.reportedBlocked;
        const gate = waitingFix && (fixGate(issue.key, worker, state) || (issue.why && { reason: `${issue.why}; check the issue to continue`, action: 'issue' }));
        if (source.state === 'OPEN' && worker?.fix && !worker.finished && !worker.stopped && !worker.failed && !worker.reportedBlocked) {
          facts = gate ? { waiting: true } : { working: true }; readiness = null; reason = gate?.reason || '';
        }
        const extra = presentation({ key: issue.key, status: issue.status, why: issue.why, gemini: labels.some(l => l.name === 'gemini-best'), held: Object.hasOwn(state.held || {}, issue.key) ? state.held[issue.key] || 'awaiting your action' : null, since: pr?.created_at || approved }, worker, null, readiness, { on: state.on, paused: state.paused, merge: config.merge, automerge: settings.automerge?.[name], scheduled });
        if (gate && source.state === 'OPEN') { extra.column = 'waiting on the owner'; extra.reason = gate.reason; extra.action = gate.action; }
        if (facts.waiting && (prs.length > 1 || lastBlocks)) { extra.column = null; extra.action = 'pr'; }
        if (!['merged', 'included in main'].includes(column(issue, facts)) && extra.column) { if (extra.reason && (extra.reason.startsWith('Held:') || !reason.includes('queue start'))) reason = extra.reason; facts = {}; }
        const col = extra.column && !['merged', 'included in main'].includes(column(issue, facts)) ? extra.column : column(issue, facts);
        return { key: issue.key, title: issue.title, column: col, reapproved: issue.status === 'Ready' && !issue.why, reason, agent: extra.agent, since: extra.since, action: ['merged', 'included in main'].includes(col) ? null : extra.action || (Object.hasOwn(state.held || {}, issue.key) ? (pr ? 'pr' : 'issue') : halted(worker, issue.status) ? 'start' : col === 'waiting on the owner' ? (pr ? 'pr' : 'issue') : null), pr: pr && { number: pr.number, url: pr.html_url }, issueUrl: `https://github.com/${q.OWNER}/${name}/issues/${issue.number}`, notStarted: labels.some(l => l.name === 'needs-owner') && !worker && !pr };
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
    const item = repo.items?.find(i => i.key === row.key);
    if (!item || ['merged', 'included in main'].includes(item.column)) continue;
    if (!item.pr && row.pr) item.pr = row.pr;
    const gate = fixGate(row.key, worker, state);
    if (gate) { item.column = 'waiting on the owner'; item.reason = gate.reason; item.action = gate.action; continue; }
    const extra = presentation({ key: row.key, status: item.reapproved ? 'Ready' : undefined, held: Object.hasOwn(state.held || {}, row.key) ? state.held[row.key] || 'awaiting your action' : null }, worker, { status: row.liveStatus }, null);
    if (extra.column) {
      item.column = extra.column; item.reason = extra.reason; item.action = extra.action || (item.pr ? 'pr' : 'issue');
    } else if (worker && !worker.finished && !row.error && row.stage === 'no terminal' && state.on === false) {
      item.column = 'waiting on the owner'; item.reason = 'Its worker is gone and the queue is off'; item.action = 'start';
    } else if (worker && !worker.finished && row.liveStatus && item.column === 'queued') {
      item.column = 'working';
    }
    if (!item.agent && extra.agent) item.agent = extra.agent;
    if (!item.since && extra.since) item.since = extra.since;
  }
  return copies;
}
module.exports = { column, releaseState, readBoard, presentation, mergeWorkers };
