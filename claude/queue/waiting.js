// queue waiting: merge-day summary of open PRs in queue repos (terminal only, no Discord, no writes).
const q = require('./queue');
const fs = require('fs'), path = require('path');
const { problem } = require('./clashes');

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

function whyFacts(run, repo, config, pr) {
  const facts = [];
  const labels = (pr.labels || []).map(l => l.name).filter(n => q.OWNER_LABELS.includes(n));
  if (labels.length) facts.push(`labelled ${labels.map(clean).join(', ')}`);
  if (pr.draft) facts.push('draft');
  if (config.merge === false) facts.push('queue merge refuses this repo');
  const author = pr.user?.login;
  if (author !== q.OWNER) facts.push(`opened by ${clean(author || 'unknown')}`);
  if (pr.head?.repo?.full_name !== repo) facts.push('from a fork');
  if (config.merge !== false) {
    try {
      const full = q.api(run, `repos/${repo}/pulls/${pr.number}`);
      q.checkFiles(run, repo, full, 'develop');
    } catch (e) {
      facts.push(e instanceof q.Refused ? clean(e.message) : 'protected files: could not check');
    }
  }
  return facts;
}

function formatPr(run, name, config, { pr, after }, clash) {
  const repo = `${q.OWNER}/${name}`;
  const base = pr.base?.ref || '';
  const tags = [];
  if (after) tags.push(`after #${after}`);
  else if (base !== 'develop') tags.push(`base ${clean(base)}, not develop or an open PR`);
  if (pr.user?.login !== q.OWNER) tags.push(`by ${clean(pr.user?.login || 'unknown')}`);
  const header = `${name}#${pr.number}  ${clean(pr.title)}${tags.length ? `  (${tags.join('; ')})` : ''}`;

  const sections = extractSections(pr.body || '');
  const facts = whyFacts(run, repo, config, pr);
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
  if (!facts.length && !needsQuoted.length) lines.push('  why: nothing marked; CI, reviews and past queue merge refusals are not checked here');
  else if (facts.length) lines.push(`  why: ${facts.join('; ')}`, ...needsQuoted);
  else lines.push('  why:', ...needsQuoted);
  lines.push(...(qaQuoted.length ? ['  QA:', ...qaQuoted] : ['  QA: not stated']));
  lines.push(...(deployQuoted.length ? ['  Deploy:', ...deployQuoted] : ['  Deploy: not stated']));
  lines.push(...(limitsQuoted.length ? ['  Known limits:', ...limitsQuoted] : ['  Known limits: not stated']));
  return lines.join('\n');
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
    const blocks = [];
    for (const [name, config] of Object.entries(q.REPOS)) {
      const repo = `${q.OWNER}/${name}`;
      let prs;
      try { prs = q.pages(run, `repos/${repo}/pulls?state=open&per_page=100`).flat(); }
      catch (e) {
        ok = false;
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
      blocks.push([`${name}:`, ...(warning ? [warning] : []), ...(broken ? [`  ${clean(broken.line)}`] : []), ...ordered.map(item => formatPr(run, name, config, item, clashes[name]))].join('\n'));
    }
    return { ok, text: blocks.join('\n\n') };
  } catch (e) {
    return { ok: false, text: `could not read: ${clean(e instanceof q.Refused ? e.message : q.firstLine(e))}` };
  }
}

module.exports = { waiting, orderPrs, extractSections };
