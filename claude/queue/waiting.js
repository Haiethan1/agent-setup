// queue waiting: merge-day summary of open PRs in queue repos (terminal only, no Discord, no writes).
const q = require('./queue');
const fs = require('fs'), path = require('path'), os = require('os');
const { problem } = require('./clashes');
const reviews = require('./reviews');
const { requestsChanges, verdictEvent, onlyOwnerPushed, isBot } = require('../skills/review-pr/review');

const CAP = 12;
const splitLines = text => String(text ?? '').split(/\r\n|[\r\n\u2028\u2029]/);
const cleanLine = text => String(text ?? '').replace(/\t/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '');
const clean = text => cleanLine(String(text ?? '').replace(/[\r\n\u2028\u2029]+/g, ' '));

function sectionKey(text) {
  const t = text.trim();
  if (/^needs\s+the\s+owner\b/i.test(t)) return 'needs';
  if (/^(?:owner\s+)?qa\b/i.test(t)) return 'qa';
  if (/^deploy(?:\s+(?:steps|extras))?\b/i.test(t)) return 'deploy';
  if (/^(?:known\s+)?limits?\b/i.test(t)) return 'limits';
  return null;
}

function parseHeading(line) {
  let m = line.match(/^(#{1,6})\s+(.*)$/);
  if (m) return { kind: 'hash', level: m[1].length, text: m[2], inline: '' };
  m = line.match(/^\*\*([^*]+?):?\*\*\s*:?\s*(.*)$/);
  if (m) return { kind: 'bold', level: 0, text: m[1].replace(/:$/, ''), inline: m[2] };
  m = line.match(/^([A-Za-z][A-Za-z0-9 _-]{0,40}):\s*(.*)$/);
  if (m) return { kind: 'colon', level: 0, text: m[1], inline: m[2] };
  if (/^known\s+limits\s*$/i.test(line.trim())) return { kind: 'bare', level: 0, text: line.trim(), inline: '' };
  return null;
}

function extractSections(body) {
  const found = { needs: [], qa: [], deploy: [], limits: [] };
  let active = null, fence = null, comment = false;
  for (const raw of splitLines(body)) {
    const line = cleanLine(raw);
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (!comment && !fence && fm && (fm[1][0] === '~' || !line.slice(fm[0].length).includes('`'))) {
      fence = { ch: fm[1][0], len: fm[1].length };
      if (active) found[active.key].push(line);
      continue;
    }
    if (fence) {
      if (new RegExp(`^\\s*${fence.ch}{${fence.len},}\\s*$`).test(line)) fence = null;
      if (active) found[active.key].push(line);
      continue;
    }
    if (comment || /^\s*<!--/.test(line)) {
      const end = line.indexOf('-->');
      if (end < 0) { comment = true; continue; }
      comment = false;
      if (active) found[active.key].push(line.slice(end + 3));
      continue;
    }
    const h = parseHeading(line);
    // The PR template's check results and footer follow the last section; they are not part of it.
    if (/^\s*🤖/u.test(line) || (h?.kind === 'hash' && /^verification\b/i.test(h.text))) { active = null; continue; }
    if (h) {
      const key = sectionKey(h.text);
      if (active && (
        active.kind === 'hash'
          ? h.kind !== 'hash' || (!key && h.level > active.level)
          : h.kind !== 'hash' && !key
      )) {
        found[active.key].push(line);
        continue;
      }
      active = key ? { key, kind: h.kind, level: h.level } : null;
      if (key && h.inline.trim()) found[key].push(h.inline.trim());
      continue;
    }
    if (active) found[active.key].push(line);
  }
  return found;
}

function quoteLines(lines) {
  const trimmed = [...lines];
  while (trimmed.length && !trimmed[0].trim()) trimmed.shift();
  while (trimmed.length && !trimmed[trimmed.length - 1].trim()) trimmed.pop();
  if (!trimmed.length) return [];
  const shown = trimmed.slice(0, CAP).map(l => `    | ${l}`);
  const extra = trimmed.length - CAP;
  if (extra > 0) shown.push(`    ... (${extra} more line${extra === 1 ? '' : 's'})`);
  return shown;
}

function orderPrs(repo, prs) {
  const sorted = [...prs].sort((a, b) => a.number - b.number);
  const byRef = new Map();
  for (const pr of sorted) {
    if (pr.head?.repo?.full_name === repo && pr.head.ref && pr.head.ref !== 'develop' && !byRef.has(pr.head.ref))
      byRef.set(pr.head.ref, pr);
  }
  const parent = new Map(sorted.map(pr => {
    const p = pr.base?.ref === 'develop' ? null : byRef.get(pr.base?.ref);
    return [pr.number, p && p.number !== pr.number ? p.number : null];
  }));
  const remaining = [...sorted], placed = new Set(), ordered = [];
  while (remaining.length) {
    let i = remaining.findIndex(pr => !parent.get(pr.number) || placed.has(parent.get(pr.number)));
    if (i < 0) i = 0; // cycle: break with lowest number
    const [next] = remaining.splice(i, 1);
    placed.add(next.number);
    ordered.push({ pr: next, after: parent.get(next.number) });
  }
  return ordered;
}

const said = ([who, r]) => {
  const text = String(r.text || '');
  return who !== 'Claude' && reviews.asksOwner(text) ? text.replace(/\nVERDICT: changes needed$/, '') : text;
};

function whyFacts(run, repo, config, pr, full, failed = () => {}) {
  const facts = [];
  const labels = (pr.labels || []).map(l => l.name).filter(n => q.OWNER_LABELS.includes(n));
  if (labels.length) facts.push(`labelled ${labels.map(clean).join(', ')}`);
  try { if (q.readState(q.STATE_DIR).fixed.includes(`${repo.split('/')[1]}#${pr.number}`)) facts.push('already sent back once for an automatic fix round'); } catch { /* "queue status" says when the state is damaged */ }
  if (pr.draft) facts.push('draft');
  if (config.merge === false) facts.push('queue merge refuses this repo');
  const author = pr.user?.login;
  if (author !== q.OWNER && !isBot(pr.user)) facts.push(`opened by ${clean(author || 'unknown')}`);
  if (pr.head?.repo?.full_name !== repo) facts.push('from a fork');
  if (config.merge !== false) {
    try {
      if (full === undefined) full = q.api(run, `repos/${repo}/pulls/${pr.number}`); // null: the caller already tried
      if (!full) throw new Error('PR could not be read');
      q.checkFiles(run, repo, full, 'develop');
    } catch (e) {
      if (e instanceof q.Refused && e.message.startsWith('protected files, the owner merges:')) facts.push(clean(e.message));
      else { facts.push('protected files: could not check'); failed(); }
    }
  }
  return facts;
}

function formatPr(run, name, config, { pr, after }, facts, status, clash) {
  const base = pr.base?.ref || '';
  const tags = [];
  if (after) tags.push(`after #${after}, then change its base to develop`);
  else if (base !== 'develop') tags.push(`base ${clean(base)}, not develop or an open PR`);
  if (pr.user?.login !== q.OWNER && !isBot(pr.user)) tags.push(`by ${clean(pr.user?.login || 'unknown')}`);
  const header = `${name}#${pr.number}  ${clean(pr.title)}${tags.length ? `  (${tags.join('; ')})` : ''}`;

  const sections = extractSections(pr.body || '');
  if (clash?.code === 1 && typeof clash.key === 'string' && typeof clash.text === 'string' &&
      clash.key.split(' ').includes(`${pr.number}:${pr.head?.sha}`)) {
    for (const line of new Set([...splitLines(clash.text), ...(Array.isArray(clash.remembered) ? clash.remembered : []).filter(item => typeof item?.line === 'string' && String(item.key).split(' ').includes(`${pr.number}:${pr.head?.sha}`)).map(item => item.line)])) {
      const relevant = /^#\d+ left out/.test(line) ? line.startsWith(`#${pr.number} `) : new RegExp(`#${pr.number}(?!\\d)`).test(line.split(' in ')[0]);
      if (problem(line) && relevant) {
        const prefix = /^(conflict: |#\d+ passes alone but fails merged after)/.test(line) ? 'clashes with other open PRs' : 'checked with the other open PRs';
        facts.push(`${prefix}: ${clean(line)}`);
      }
    }
  }
  const needsQuoted = quoteLines(sections.needs);
  const qaQuoted = quoteLines(sections.qa);
  const deployQuoted = quoteLines(sections.deploy);
  const limitsQuoted = quoteLines(sections.limits);

  const lines = [header, `  ${clean(pr.html_url || '')}`];
  if (!facts.length && !needsQuoted.length) lines.push('  why: nothing marked; past queue merge refusals are not checked here');
  else if (facts.length) lines.push(`  why: ${facts.join('; ')}`, ...needsQuoted);
  else lines.push('  why:', ...needsQuoted);
  if (status.length) lines.push(`  readiness: ${status.join('; ')}`);
  lines.push(...(qaQuoted.length ? ['  QA:', ...qaQuoted] : ['  QA: not stated']));
  lines.push(...(deployQuoted.length ? ['  Deploy:', ...deployQuoted] : ['  Deploy: not stated']));
  lines.push(...(limitsQuoted.length ? ['  Known limits:', ...limitsQuoted] : ['  Known limits: not stated']));
  return lines.join('\n');
}

function prReadiness({ run, repo, config, pr, full, check, validName, validNumber, readRecord, reviewDir, missed = () => {} }) {
  const status = [];
  const facts = whyFacts(run, repo, config, full || pr, full || null, () => { status.push('protected files: could not check'); missed(); });
  const sha = pr.head?.sha;
  if (!full) { status.push('could not read PR'); missed(); }
  else {
    if (full.mergeable === null || full.mergeable === undefined) status.push('GitHub has not worked out whether it merges');
    else if (full.mergeable !== true) status.push('GitHub says it cannot merge');
    if (full.head?.sha !== sha) status.push('head moved');
    if (full.state === 'closed') status.push('no longer open');
  }
  if (!validName || !validNumber(pr.number) || !/^[0-9a-f]{40}$/.test(sha || '')) status.push('invalid repo, number or head');
  else if (check?.headRefOid !== sha) status.push('head or reviews could not be verified');
  else if (full && !full.draft && config.merge !== false) {
    // The queue's own CI rules. What its guard and replay found is yours to judge, so that is shown and not refused.
    try {
      const jobs = q.checkCi(run, repo, full, sha, { ...config, results: false, guard: false });
      if (full.base?.ref === 'develop') {
        if (config.results || config.guard) {
          const verdict = q.checkResults(run, repo, jobs, full.body, config, text => facts.push(clean(text)));
          if (verdict?.startsWith('DIFFERENT:')) facts.push(clean(verdict));
        }
        try {
          if (!onlyOwnerPushed(run, repo, full.head.ref, sha, q.OWNER)) status.push(`cannot show that only ${q.OWNER} or the workers' bot pushed to it`);
        } catch { status.push('push history could not be read'); missed(); }
      }
    } catch (e) {
      if (e instanceof q.Refused) status.push(clean(e.message));
      else { status.push('CI could not be read'); missed(); }
    }
  }
  const against = (check?.latestOpinionatedReviews?.nodes || []).filter(r => r.state === 'CHANGES_REQUESTED').map(r => clean(r.author?.login || 'unknown'));
  if (against.length) status.push(`changes requested by ${against.join(', ')}`);
  const holds = ((full || pr).labels || []).map(l => l.name).filter(n => q.HOLD_LABELS.includes(n) && !q.OWNER_LABELS.includes(n));
  if (holds.length) status.push(`labelled ${holds.map(clean).join(', ')}`);
  let recorded = [];
  if (/^[0-9a-f]{40}$/.test(sha || '') && validName) {
    try { recorded = Object.entries(readRecord(reviews.recordFile(reviewDir, repo, sha))).filter(([, r]) => r && r.pr === pr.number); }
    catch { status.push('recorded reviews could not be read'); missed(); }
  }
  if (recorded.some(entry => requestsChanges(said(entry)) || (!entry[1].ok && !(reviews.asksOwner(said(entry)) && verdictEvent(said(entry), false) === 'approve')))) status.push('recorded review needs changes');
  const asked = recorded.some(r => reviews.asksOwner(said(r))) ? `a recorded review leaves the merge to you (MERGE: owner): read it in ${reviews.recordFile('reviews', repo, sha)} under ~/.claude/queue` : '';
  const missingReview = !recorded.length ? "no recorded review of this head: read the PR's review comments first"
    : recorded.length === 1 ? `only ${recorded[0][0]} has a recorded review of this head` : '';
  return { status, facts, sha, recorded, asked, missingReview };
}

async function waiting(deps = {}) {
  const login = deps.login || q.DEPS.login;
  try {
    const run = login();
    const me = q.api(run, 'user').login;
    if (me !== q.OWNER) q.refuse(`the limited login belongs to ${me}, not ${q.OWNER}`);
    let clashes = {};
    try { clashes = JSON.parse(fs.readFileSync(path.join(deps.dir || q.STATE_DIR, 'clashes.json'), 'utf8')) || {}; } catch { /* no saved check */ }
    let ok = true;
    const blocks = [], ready = [], unread = [];
    const wait = deps.wait || (ms => new Promise(r => setTimeout(r, ms)));
    const readRecord = deps.readRecord || reviews.readRecord;
    const reviewDir = deps.reviewDir || path.join(os.homedir(), '.claude', 'queue', 'reviews');
    for (const [name, config] of Object.entries(q.REPOS)) {
      const repo = `${q.OWNER}/${name}`;
      let prs;
      try { prs = q.pages(run, `repos/${repo}/pulls?state=open&per_page=100`).flat(); }
      catch (e) {
        ok = false;
        unread.push(name);
        blocks.push(`${name}: could not read (${clean(q.firstLine(e))})`);
        continue;
      }
      const retry = clashes[name]?.retry;
      const broken = (Array.isArray(clashes[name]?.remembered) ? clashes[name].remembered : []).find(item => /^develop itself fails/.test(item?.line));
      const warning = retry?.reason && Number.isFinite(retry.at) ? `  check could not run since ${new Date(retry.at).toISOString()}: ${clean(retry.reason)}` : '';
      if (!prs.length) {
        blocks.push([`${name}: no open PRs`, warning].filter(Boolean).join('\n'));
        continue;
      }
      const ordered = orderPrs(repo, prs);
      const validName = /^[A-Za-z0-9_.-]+$/.test(name) && Object.hasOwn(q.REPOS, name);
      const validNumber = n => Number.isSafeInteger(n) && n > 0;
      const eligible = ordered.filter(({ pr }) => validName && validNumber(pr.number) && /^[0-9a-f]{40}$/.test(pr.head?.sha || ''));
      let checks = {};
      if (eligible.length) {
        try {
          const fields = eligible.map(({ pr }) => `p${pr.number}: pullRequest(number: ${pr.number}) { headRefOid latestOpinionatedReviews(first: 100) { nodes { state author { login } } } }`).join(' ');
          const answer = q.api(run, 'graphql', '-f', `query={repository(owner: "${q.OWNER}", name: "${name}") { ${fields} }}`);
          if (answer.errors) throw new Error('GitHub answered only part of it');
          checks = answer.data.repository || {};
        } catch (e) { // unknown reviews are not ready
          ok = false;
          unread.push(name);
          blocks.push(`${name}: could not read the reviews (${clean(q.firstLine(e))})`);
          continue;
        }
      }
      const read = ({ pr }) => {
        try { return validName && validNumber(pr.number) ? q.api(run, `repos/${repo}/pulls/${pr.number}`) : undefined; } catch { /* not ready */ }
      };
      const fulls = ordered.map(read);
      // GitHub works out whether a PR merges only once it is asked: ask those again after a moment.
      if (config.merge !== false && fulls.some(full => full && !full.draft && full.mergeable == null)) {
        await wait(5000);
        ordered.forEach((item, i) => { if (fulls[i] && !fulls[i].draft && fulls[i].mergeable == null) fulls[i] = read(item); });
      }
      const missed = () => { ok = false; if (!unread.includes(name)) unread.push(name); };
      const lines = ordered.map((item, i) => {
        const { pr } = item, full = fulls[i];
        const { status, facts, sha, asked, missingReview } = prReadiness({ run, repo, config, pr, full, check: checks[`p${pr.number}`], validName, validNumber, readRecord, reviewDir, missed });
        if (full && !status.length && config.merge !== false && (full.user?.login === q.OWNER || isBot(full.user)) && full.head?.repo?.full_name === repo && !full.draft && full.base?.ref === 'develop' && full.mergeable === true && (pr.user?.login === q.OWNER || isBot(pr.user)) && pr.head?.repo?.full_name === repo && !pr.draft && pr.base?.ref === 'develop')
          ready.push({ name, pr, sha, admin: config.admin, facts, asked, missingReview, needs: extractSections(full.body || pr.body || '').needs.some(l => l.trim()) ? 'read its "Needs the owner" above first' : '' });
        return formatPr(run, name, config, { ...item, pr: { ...pr, body: full?.body ?? pr.body } }, facts, status, clashes[name]);
      });
      blocks.push([`${name}:`, ...(warning ? [warning] : []), ...(broken ? [`  ${clean(broken.line)}`] : []), ...lines].join('\n'));
    }
    const list = ['Merge list (in this order):'];
    if (unread.length) list.push(`Incomplete: could not read ${unread.join(', ')}.`);
    if (!ready.length) list.push('Nothing is ready.');
    else {
      for (const { name, pr, facts, asked, missingReview, needs } of ready)
        list.push(`${name}#${pr.number}  ${clean(pr.title)} — ${[...facts, needs, asked, missingReview].filter(Boolean).join('; ') || 'nothing marked'}`);
      list.push('Base develop was checked when this list was printed. Agents cannot run this command: the merge-gate hook blocks gh pr merge.');
      // Its branch rules ask for an approval, so the plain command would be refused.
      const byHand = ready.filter(r => r.admin), plain = ready.filter(r => !r.admin);
      if (byHand.length) list.push('GitHub wants an approval first, which you can give only on a PR the bot opened. Merge these on their pages, at the commit shown:', ...byHand.map(({ name, pr, sha }) => `https://github.com/${q.OWNER}/${name}/pull/${pr.number} at ${sha.slice(0, 7)}`));
      if (plain.length) list.push(plain.map(({ name, pr, sha }) => `gh pr merge ${pr.number} -R ${q.OWNER}/${name} --merge --match-head-commit ${sha}`).join(' && \\\n'));
    }
    return { ok, text: [...blocks, list.join('\n')].join('\n\n') };
  } catch (e) {
    return { ok: false, text: `could not read: ${clean(e instanceof q.Refused ? e.message : q.firstLine(e))}` };
  }
}

module.exports = { waiting, orderPrs, extractSections, whyFacts, prReadiness };
