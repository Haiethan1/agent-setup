// Issue history for the page. Only public GitHub facts and the queue's own activity log are read.
const q = require('./queue');
const report = require('./report');
const { redact } = require('./issue-log');
const { isBot } = require('../skills/review-pr/review');
// Posted by this login or by the workers' bot.
const agents = c => c.viewerDidAuthor || isBot(c.author);

function readIssue(state, { repo, number }, { dir = q.STATE_DIR, login = q.DEPS.login, run, known = [] } = {}) {
  const key = `${repo}#${number}`, worker = state.workers?.[key] || {};
  const result = { key, title: key, url: '', state: '', events: [], prs: [], errors: [] };
  const add = (at, kind, title, detail = '') => { if (at) result.events.push({ at, kind, title, detail }); };
  add(worker.approved, 'approval', 'Approved');
  for (const [from] of worker.runs || []) add(from, 'worker', 'Worker started');
  add(worker.started, 'worker', worker.runs?.length ? 'Worker restarted' : 'Worker started');
  if (worker.ended) add(worker.ended, 'worker', worker.handedOff ? 'Handed off' : worker.finished ? 'Worker finished' : worker.failed ? 'Worker failed' : worker.stopped ? 'Worker stopped' : 'Worker ended');
  if (state.held?.[key]) add(worker.ended || worker.started, 'worker', 'Held', typeof state.held[key] === 'string' ? state.held[key] : '');
  try {
    for (const line of report.logs(dir, { repo: key, limit: 1000 })) {
      // The log is in this Mac's time; a phone elsewhere needs the zone.
      const local = new Date(line.slice(0, 19)); const at = Number.isNaN(local.getTime()) ? '' : local.toISOString(); const detail = line.slice(19).trim();
      if (/handoff|handed off|restart|failed|stopped/i.test(detail)) add(at, 'queue', 'Queue activity', detail);
    }
  } catch (e) { result.errors.push('Queue log: ' + q.firstLine(e)); }
  try {
    run ||= login();
    const query = `query { repository(owner: "${q.OWNER}", name: "${repo}") { issue(number: ${Number(number)}) {
      title url state labels(first:100){nodes{name}} timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name updatedAt}}}}
      comments(last:100){nodes{body createdAt viewerDidAuthor includesCreatedEdit author{login __typename}}}
      closedByPullRequestsReferences(first:100,includeClosedPrs:true){pageInfo{hasNextPage} nodes{number url state createdAt mergedAt repository{nameWithOwner}}} } } }`;
    const issue = q.api(run, 'graphql', '-f', `query=${query}`).data.repository.issue;
    if (!issue) throw new Error('Issue not found');
    Object.assign(result, { title: issue.title, url: issue.url, state: issue.state });
    if (!worker.approved) add(q.ownerLabelled(issue, 'agent:ready'), 'approval', 'Approved');
    for (const c of issue.comments?.nodes || []) if (agents(c) && !c.includesCreatedEdit && /^<!-- queue-(handoff|done:)/.test(c.body))
      add(c.createdAt, 'handoff', c.body.startsWith('<!-- queue-handoff') ? 'Handed off' : 'Work finished', c.body);
    if (issue.closedByPullRequestsReferences?.pageInfo?.hasNextPage) result.errors.push('GitHub: more than 100 pull requests; history is incomplete');
    // A PR of another repo can close this issue; its number would read the wrong PR here.
    const own = (issue.closedByPullRequestsReferences?.nodes || []).filter(p => (p.repository?.nameWithOwner ?? `${q.OWNER}/${repo}`) === `${q.OWNER}/${repo}`);
    for (const reference of own) {
      let pr = reference;
      add(pr.createdAt, 'pr', `PR #${pr.number} opened`);
      try {
        const prQuery = `query { repository(owner: "${q.OWNER}", name: "${repo}") { pullRequest(number: ${Number(pr.number)}) {
          comments(last:100){pageInfo{hasPreviousPage} nodes{body createdAt viewerDidAuthor includesCreatedEdit author{login __typename}}}
          commits(first:100){pageInfo{hasNextPage} nodes{commit{oid committedDate statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}
        } } }`;
        const extra = q.api(run, 'graphql', '-f', `query=${prQuery}`).data.repository.pullRequest;
        if (!extra) throw new Error('pull request not found');
        pr = { ...pr, ...extra };
        if (extra.comments?.pageInfo?.hasPreviousPage || extra.commits?.pageInfo?.hasNextPage || extra.commits?.nodes?.some(n => n.commit.statusCheckRollup?.contexts?.pageInfo?.hasNextPage)) result.errors.push(`GitHub: PR #${pr.number} history is incomplete`);
      } catch (e) { result.errors.push(`GitHub PR #${pr.number}: ${q.firstLine(e)}`); }
      const reviews = [];
      for (const c of pr.comments?.nodes || []) {
        if (!agents(c) || c.includesCreatedEdit) continue;
        const who = /^## Automated review \((Claude|Gemini|Codex)\b/.exec(c.body)?.[1];
        if (!who) continue;
        const verdict = (c.body.match(/^VERDICT:.*$/gm) || []).join('; ');
        reviews.push({ who, verdict, at: c.createdAt, body: c.body });
        if (/changes needed/i.test(verdict)) add(c.createdAt, 'review', `${who} found issues`, c.body);
      }
      const latest = ['Claude', 'Gemini', 'Codex'].map(who => reviews.filter(r => r.who === who).sort((a,b) => Date.parse(b.at)-Date.parse(a.at))[0]).filter(Boolean);
      let previousProblem = false, checks = [];
      for (const { commit } of pr.commits?.nodes || []) {
        checks = (commit.statusCheckRollup?.contexts?.nodes || []).map(c => ({ name: c.name || c.context, result: c.conclusion || c.state || 'PENDING', url: c.detailsUrl || c.targetUrl || '' }));
        const failed = checks.filter(c => /FAIL|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED/i.test(c.result));
        if (previousProblem || reviews.some(r => /changes needed/i.test(r.verdict) && Date.parse(r.at) < Date.parse(commit.committedDate))) add(commit.committedDate, 'commit', 'Later commit pushed', commit.oid?.slice(0, 12));
        for (const check of failed) add(commit.committedDate, 'check', `Check failed: ${check.name}`, check.result);
        previousProblem ||= failed.length > 0;
      }
      add(pr.mergedAt, 'merge', `PR #${pr.number} merged`);
      result.prs.push({ number: pr.number, url: pr.url, state: pr.state, checks, reviews: latest });
    }
  } catch (e) { result.errors.push('GitHub: ' + q.firstLine(e)); }
  result.events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Redact before truncating bodies and before returning any data.
  const clean = value => typeof value === 'string' ? redact(value, known) : Array.isArray(value) ? value.map(clean) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k, clean(k === 'url' && typeof v === 'string' ? v.split(/[?#]/)[0] : v)])) : value;
  const safe = clean(result);
  for (const pr of safe.prs) for (const review of pr.reviews) review.body = review.body.slice(0, 4000);
  for (const event of safe.events) event.detail = event.detail.slice(0, 4000);
  return safe;
}
module.exports = { readIssue };
