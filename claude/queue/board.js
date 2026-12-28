// Classification uses queue.plan's status and reasons; completed issues take precedence.
function column(issue, facts) {
  if (facts.released) return 'released';
  if (facts.merged) return 'merged';
  if (facts.waiting) return 'waiting on the owner';
  if (facts.working) return 'working';
  if (issue.status === 'Not approved') return 'not approved';
  if (issue.status === 'Blocked' || (issue.status === 'Ready' && !issue.why)) return 'queued'; // approved, and waits for another issue
  return 'waiting on the owner';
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

function readBoard(state, { q = require('./queue'), waiting = require('./waiting'), login = q.DEPS.login } = {}) {
  let run;
  return Object.entries(q.REPOS).map(([name, config]) => {
    try {
      run ||= login();
      q.resume(state); // in memory only: a handed-off issue is queued again, as "queue status" says
      const repo = q.readRepo(run, name, state);
      // An umbrella's sub-issues are the work, and a cancelled issue is not going to be released.
      const judged = q.plan([repo], state).judged.filter(i => i.listed && !['Umbrella', 'Cancelled'].includes(i.status));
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
        let facts = {}, reason = issue.why || '';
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
          const linked = new Set(source.closedByPullRequestsReferences.nodes.filter(p => p.state === 'OPEN' && p.repository?.nameWithOwner === `${q.OWNER}/${name}`).map(p => p.number));
          const prs = openPrs.filter(pr => linked.has(pr.number));
          const reasons = prs.flatMap(pr => [...waiting.whyFacts(run, `${q.OWNER}/${name}`, config, pr), ...waiting.extractSections(pr.body).needs]).filter(r => r.trim());
          if (reasons.length) { facts.waiting = true; reason = [issue.why, ...reasons].filter(Boolean).join('; '); }
          facts.working = issue.status === 'Reviewing';
        }
        return { key: issue.key, title: issue.title, column: column(issue, facts), reason };
      });
      return { name, partial: !commits, release: repo.release, ahead, lastRelease, items };
    } catch (e) { return { name, error: q.firstLine(e) || 'reading failed' }; }
  });
}
module.exports = { column, releaseState, readBoard };
