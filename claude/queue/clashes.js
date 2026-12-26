const fs = require('fs'), path = require('path');
const q = require('./queue');
const together = require('./together');

const keyOf = (develop, included) => [develop, ...included.map(p => `${p.number}:${p.head}`)].join(' ');
const problem = line => /^(develop itself fails|conflict: #\d+ with |#\d+ (left out|fails on its own|passes alone but fails merged after)\b)/.test(line);
// Only the lines that name a problem: the rest changes with every develop commit.
const problems = text => String(text || '').split(/\r?\n/).filter(problem);
const identity = line => line.replace(/(passes alone but fails merged after )#[0-9]+(?:, #[0-9]+)*/g, '$1');

async function checkAll(deps = {}) {
  const d = { dir: q.STATE_DIR, login: q.DEPS.login, now: Date.now, log: q.writeLog, ...together, tell: () => {}, ...deps };
  const file = path.join(d.dir, 'clashes.json'), lines = [];
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {}; }
  catch { saved = {}; }
  const save = () => { fs.writeFileSync(`${file}.new`, JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
  const flush = async repo => {
    const pending = saved[repo]?.outbox || [];
    if (!pending.length) return;
    try {
      const remaining = d.send ? (await d.send(pending, d.dir)) || [] : (pending.forEach(d.tell), []);
      saved[repo].outbox = remaining;
      save();
    } catch { /* retry on the next run */ }
  };
  for (const [repo, config] of Object.entries(q.REPOS)) {
    try {
      await flush(repo);
      const state = q.readState(d.dir), off = q.readSettings(d.dir).automerge || {};
      if (!state.on || state.paused || !config.check || config.merge === false || off[repo] === false) continue;
      const { develop, included } = await d.openPrs(d.login(), `${q.OWNER}/${repo}`);
      const key = keyOf(develop, included), last = saved[repo] || {};
      if ((last.key === key && !last.retry) || (last.retry?.key === key && last.retry.until > d.now())) continue;
      const result = included.length === 0 ? { code: 0, text: 'no open queue PRs', develop, included } : await d.together(repo);
      if (result.code === 2 && /another queue merge holds this repo/.test(result.text)) continue; // busy: the next run tries again
      if (result.code === 2) {
        const reason = result.text || 'unknown error';
        const at = last.retry?.at ?? d.now();
        saved[repo] = { ...last, retry: { key, until: d.now() + 3600000, at, reason } };
        d.log({ command: 'together', result: 'error', reason: `${repo}: could not check: ${reason}` }, d.dir);
      } else {
        const before = last.code === 1 ? problems(last.text) : [];
        const after = result.code === 1 ? problems(result.text) : [];
        if (last.code === 1 && !before.length) before.push('the open PRs fail together');
        if (result.code === 1 && !after.length) after.push('the open PRs fail together');
        const added = after.filter(line => !before.some(old => identity(old) === identity(line)));
        const removed = before.filter(line => !after.some(current => identity(current) === identity(line)));
        const short = line => line.slice(0, 300);
        const outbox = [...(last.outbox || []), ...added.map(line => `queue: ${repo}: ${short(line)}`),
          ...removed.map(line => `queue: ${repo}: earlier clash is gone: ${short(line)}`)];
        saved[repo] = { key: keyOf(result.develop, result.included), code: result.code, text: result.text, at: d.now(), outbox };
      }
      save();
      await flush(repo);
    } catch (e) {
      const reason = q.firstLine(e), last = saved[repo] || {};
      lines.push(`${repo}: could not check: ${reason}`);
      d.log({ command: 'together', result: 'error', reason: `${repo}: could not check: ${reason}` }, d.dir);
      saved[repo] = { ...last, retry: { ...last.retry, at: last.retry?.at ?? d.now(), reason } };
      save();
    }
  }
  return lines;
}
module.exports = { checkAll, keyOf, problem };
