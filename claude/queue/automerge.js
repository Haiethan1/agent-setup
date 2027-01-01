// queue automerge: runs "queue merge" on the PRs of the queue's own finished workers. The timer starts it as its own
// process, so a slow merge never delays it. merge() makes every check; this only picks which PRs to hand it.
const fs = require('fs'), path = require('path');
const q = require('./queue');
const notify = require('./notify');
const { isBot } = require('../skills/review-pr/review');

const PORT = 47613; // one automerge at a time
const RETRY_MS = 60 * 60 * 1000; // after a passing failure
// Nothing about the PR has to change for these to pass: GitHub could not be read, a reviewer gave no verdict, or develop was broken.
const PASSING = /^(could not check:|no \w+ review of head |develop is broken:)/;

const DEPS = {
  dir: q.STATE_DIR, login: q.DEPS.login, merge: q.merge, log: q.writeLog, now: Date.now,
  fixRound: (...args) => require('./workers').fixRound(...args),
  send: (texts, dir, log) => notify.discord(texts, { file: path.join(dir, 'discord-webhook'), log: entry => log({ command: 'automerge', ...entry }) }),
};

// The one open PR of a worker's issue, or null. Its branch must carry the issue number, as workers name it, and
// none of the issue's blockers may be open, so PRs merge in dependency order.
function workerPr(run, repo, number) {
  const issue = q.api(run, 'graphql', '-f', `query=query { repository(owner: "${q.OWNER}", name: "${repo}") { issue(number: ${number}) {
    blockedBy(first: 50) { pageInfo { hasNextPage } nodes { state stateReason } }
    closedByPullRequestsReferences(first: 20) { pageInfo { hasNextPage } nodes { number state isDraft isCrossRepository author { login __typename } headRefName headRefOid
      baseRefName updatedAt repository { nameWithOwner } baseRef { target { oid } } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } } }`)
    .data.repository.issue;
  if (!issue || issue.blockedBy.pageInfo.hasNextPage || issue.closedByPullRequestsReferences.pageInfo.hasNextPage || issue.blockedBy.nodes.some(b => b.state !== 'CLOSED' || b.stateReason !== 'COMPLETED')) return null;
  const open = issue.closedByPullRequestsReferences.nodes.filter(p => p.state === 'OPEN' && p.repository.nameWithOwner === `${q.OWNER}/${repo}`);
  const [pr] = open;
  return open.length === 1 && (pr.author?.login === q.OWNER || isBot(pr.author)) && !pr.isCrossRepository && !pr.isDraft && pr.baseRefName === 'develop'
    && new RegExp(`^${q.PREFIX[repo]}-${number}(-|$)`).test(pr.headRefName) ? pr : null;
}

const checksOf = pr => pr.commits.nodes[0]?.commit.statusCheckRollup?.state;
// What has to change before a refused PR is tried again.
const fingerprint = pr => [pr.headRefOid, pr.updatedAt, pr.baseRef?.target.oid, checksOf(pr)].join(' ');

async function automerge(deps = {}) {
  const { dir, login, merge, log, send, now, fixRound } = { ...DEPS, ...deps };
  let held;
  try { held = await q.lock(PORT, 'another automerge is running'); } catch { return []; }
  const lines = [], file = path.join(dir, 'automerge.json');
  const note = (result, text) => { lines.push(text); log({ command: 'automerge', result, reason: text }); };
  try {
    let saved = { seen: {}, refreshed: {}, closed: {}, outbox: [] };
    try { saved = { ...saved, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) {
      if (e.code !== 'ENOENT') { // only costs a second try: merge() checks everything again
        fs.renameSync(file, `${file}.damaged`);
        note('damaged', `${file} was damaged and has been set aside`);
      }
    }
    const save = () => { fs.writeFileSync(`${file}.new`, JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
    const tell = text => saved.outbox.push(`queue: ${text.split(/\r?\n/, 1)[0].slice(0, 300)}`);
    const run = login();
    // A PR this closed for fresh CI is reopened, even if the run that closed it died in between.
    const reopen = spec => {
      const { endpoint } = saved.closed[spec];
      try { run('api', endpoint, '-X', 'PATCH', '-f', 'state=open'); }
      catch (e) {
        if (!saved.closed[spec].told) tell(`${spec}: closed for fresh CI and could not be reopened: reopen it (${q.firstLine(e)})`);
        saved.closed[spec].told = true;
        return false;
      }
      delete saved.closed[spec];
      return true;
    };
    for (const spec of Object.keys(saved.closed)) { reopen(spec); save(); }
    // Read again before every merge: the owner may pause, take an issue or turn a repo off during an earlier one.
    const candidates = () => {
      const state = q.readState(dir);
      if (!state.on || state.paused) return [];
      const off = q.readSettings(dir).automerge || {};
      return Object.entries(state.workers)
        .filter(([key, w]) => w.finished && !w.cleaned && !w.handedOff && !w.reportedBlocked && !state.taken.includes(key) && !state.held[key])
        .map(([key]) => key)
        .filter(key => { const repo = key.split('#')[0]; return Object.hasOwn(q.REPOS, repo) && q.REPOS[repo].merge !== false && off[repo] !== false; })
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    };
    for (const key of candidates()) {
      if (!candidates().includes(key)) continue;
      const [repo, number] = key.split('#');
      const last = saved.seen[key];
      if (last?.until > now() && !last.broken) continue;
      try {
        const pr = workerPr(run, repo, number);
        // A broken develop is retried hourly, and at once when develop moves.
        if (last?.until > now() && last.broken === pr?.baseRef.target.oid) continue;
        const checks = pr && checksOf(pr);
        if (!checks || checks === 'PENDING' || checks === 'EXPECTED') continue;
        // A stacked PR carries its blocker's commits: closing the blocker issue is not proof its PR merged.
        const { stack } = q.readState(dir).workers[key];
        if (stack && !q.api(run, `repos/${q.OWNER}/${repo}/pulls/${stack.pr}`).merged_at) continue;
        // Tried again only when something changed. After an unknown result, only a new head is.
        if (last && (last.result === 'unknown' ? last.head === pr.headRefOid : last.now === fingerprint(pr))) continue;
        const spec = `${repo}#${pr.number}`;
        const stillWanted = () => candidates().includes(key);
        const { result, reason, fix, findings, staleCiHead } = await merge(spec, { stillWanted });
        if (reason === 'another queue merge holds this repo' || (result === 'refused' && !stillWanted())) continue;
        const { fixed, workers } = q.readState(dir);
        const used = fix && fixed.includes(spec), halted = workers[key]?.stopped || workers[key]?.failed;
        if (result === 'refused' && staleCiHead && staleCiHead === pr.headRefOid && !halted) {
          const heads = saved.refreshed[spec] || [];
          if (heads.includes(staleCiHead)) continue; // CI may still be stale while GitHub queues the new run
          const current = workerPr(run, repo, number);
          if (current?.number !== pr.number || current.headRefOid !== staleCiHead || !stillWanted()) continue;
          saved.refreshed[spec] = [...heads, staleCiHead];
          const endpoint = `repos/${q.OWNER}/${repo}/pulls/${pr.number}`;
          saved.closed[spec] = { endpoint };
          save(); // record the attempt before either GitHub write
          let text;
          try {
            run('api', endpoint, '-X', 'PATCH', '-f', 'state=closed');
            text = reopen(spec) ? `${spec}: closed and reopened to run CI against develop` : `${spec}: closed, not reopened yet`;
          } catch (e) {
            reopen(spec); // a timed-out request may still have closed it
            text = `${spec}: could not close the PR to refresh its CI: close and reopen it (${q.firstLine(e)})`;
          }
          // Leave the fingerprint unset so a fresh run can pass even with the same check rollup.
          saved.seen[key] = { head: staleCiHead, result, text };
          tell(text);
          lines.push(text);
          save();
          continue;
        }
        if (fix && !used && !halted) {
          const sent = await fixRound(key, spec, findings, { dir, wanted: stillWanted });
          if (!sent.ok && !stillWanted()) continue;
          if (!sent.ok) throw new Error(`no fix round: ${sent.text}`);
        }
        const text = `${spec}: ${result === 'merged' ? 'merged' : `${result}: ${reason}`}${fix ? used ? '. Its one automatic fix round is used' : halted ? '. No fix round: its worker was stopped' : '. Sent back to a worker for one fix round' : ''}`;
        if (text !== last?.text) { tell(text); lines.push(text); }
        if (result === 'refused' && PASSING.test(reason)) {
          const broken = reason.startsWith('develop is broken:') ? pr.baseRef.target.oid : undefined;
          // head and result show the refusal on the board; no "now", or the retry would count as already tried.
          saved.seen[key] = { ...last, until: now() + RETRY_MS, text, broken, ...(broken && { head: pr.headRefOid, result, now: undefined }) };
        }
        else {
          // The reviews merge() posts move updatedAt, so read that again. Only that: develop may have moved meanwhile.
          let after = null;
          try { after = result === 'refused' ? workerPr(run, repo, number) : null; } catch { /* tried again */ }
          saved.seen[key] = { head: pr.headRefOid, now: fingerprint(after?.headRefOid === pr.headRefOid ? { ...pr, updatedAt: after.updatedAt } : pr), result, text };
        }
        save();
      } catch (e) {
        const text = `could not try ${key}: ${q.firstLine(e)}`;
        if (text !== last?.error) { note('error', text); tell(text); }
        saved.seen[key] = { ...last, until: now() + RETRY_MS, error: text, broken: undefined }; // what was already tried still counts
        save();
      }
    }
    save();
    if (saved.outbox.length) {
      try { saved.outbox = (await send(saved.outbox.slice(-50), dir, log)) || []; } catch { /* kept for next time */ }
      save();
    }
  } catch (e) {
    note('error', `automerge: ${q.firstLine(e)}`);
  } finally {
    held.close();
  }
  let checks;
  try { checks = await (deps.lock || q.lock)(47614, 'another clash check is running'); } catch { return lines; }
  try { lines.push(...await require('./clashes').checkAll({ ...deps, dir, login, now, log, send })); }
  finally { checks.close(); }
  return lines;
}

module.exports = { automerge, workerPr };
