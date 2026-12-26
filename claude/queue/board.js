// Classification uses queue.plan's status and reasons; completed issues take precedence.
function column(issue, facts) {
  if (facts.released) return 'released';
  if (facts.merged) return 'merged';
  if (facts.waiting) return 'waiting on the owner';
  if (facts.working) return 'working';
  if (issue.status === 'Not approved') return 'not approved';
  if (issue.status === 'Ready' && !issue.why) return 'queued';
  return 'waiting on the owner';
}

function releaseState(prs, compare) {
  const merged = prs.filter(pr => pr.state === 'MERGED');
  if (!merged.length) return { merged: true, reason: 'closed without a PR' };
  if (!compare || merged.some(pr => !pr.mergeCommit?.oid || pr.baseRefName !== 'develop')) return { merged: true, reason: 'release state unknown' };
  return merged.some(pr => compare.has(pr.mergeCommit.oid)) ? { merged: true } : { released: true };
}

function readBoard(state, { q = require('./queue'), waiting = require('./waiting'), login = q.DEPS.login } = {}) {
  let run;
  return Object.entries(q.REPOS).map(([name, config]) => {
    try {
      run ||= login();
      const repo = q.readRepo(run, name, state);
      const judged = q.plan([repo], state).judged.filter(i => i.listed);
      const closed = repo.issues.filter(i => repo.release?.list.includes(i.number) && i.state !== 'OPEN');
      let closing = {};
      if (closed.length) {
        const fields = closed.map(i => `i${i.number}:issue(number:${i.number}){closedByPullRequestsReferences(first:100,includeClosedPrs:true){pageInfo{hasNextPage} nodes{state baseRefName mergeCommit{oid}}}}`).join(' ');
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
      } catch { ahead = null; }
      const releases = JSON.parse(run('pr', 'list', '-R', `${q.OWNER}/${name}`, '--state', 'merged', '--base', 'main', '--head', 'develop', '--limit', '1', '--json', 'mergedAt'));
      const lastRelease = releases[0]?.mergedAt || null;
      const openPrs = q.pages(run, `repos/${q.OWNER}/${name}/pulls?state=open&per_page=100`).flat();
      const items = judged.map(issue => {
        const source = repo.issues.find(i => i.number === issue.number);
        let facts = {}, reason = issue.why || '';
        if (source.state !== 'OPEN') {
          facts = releaseState(closing[`i${issue.number}`].closedByPullRequestsReferences.nodes, commits);
          reason = facts.reason || '';
        } else {
          const linked = new Set(source.closedByPullRequestsReferences.nodes.filter(p => p.state === 'OPEN').map(p => p.number));
          const prs = openPrs.filter(pr => linked.has(pr.number));
          const reasons = prs.flatMap(pr => [...waiting.whyFacts(run, `${q.OWNER}/${name}`, config, pr), ...waiting.extractSections(pr.body).needs]).filter(Boolean);
          if (reasons.length) { facts.waiting = true; reason = reasons.join('; '); }
          facts.working = ['Developing', 'Reviewing'].includes(issue.status);
        }
        return { key: issue.key, title: issue.title, column: column(issue, facts), reason };
      });
      return { name, release: repo.release, ahead, lastRelease, items };
    } catch (e) { return { name, error: q.firstLine(e) || 'reading failed' }; }
  });
}
module.exports = { column, releaseState, readBoard };
