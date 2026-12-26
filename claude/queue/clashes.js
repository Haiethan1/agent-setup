const fs = require('fs'), path = require('path');
const q = require('./queue');
const together = require('./together');

const keyOf = (develop, included) => [develop, ...included.map(p => `${p.number}:${p.head}`)].join(' ');
const problem = line => /^develop itself fails|^conflict:|\bleft out\b|\bfails on its own\b|\bpasses alone but fails merged after\b/.test(line);
// Only the lines that name a problem: the rest changes with every develop commit.
const problems = text => String(text || '').split(/\r?\n/).filter(problem);

async function checkAll(deps = {}) {
  const d = { dir: q.STATE_DIR, login: q.DEPS.login, now: Date.now, ...together, tell: () => {}, ...deps };
  const file = path.join(d.dir, 'clashes.json'), lines = [];
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {}; }
  catch { saved = {}; }
  const save = () => { fs.writeFileSync(`${file}.new`, JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(`${file}.new`, file); };
  for (const [repo, config] of Object.entries(q.REPOS)) {
    try {
      const state = q.readState(d.dir), off = q.readSettings(d.dir).automerge || {};
      if (!state.on || state.paused || !config.check || config.merge === false || off[repo] === false) continue;
      const { develop, included } = await d.openPrs(d.login(), `${q.OWNER}/${repo}`);
      const key = keyOf(develop, included), last = saved[repo] || {};
      if (last.key === key || (last.retry?.key === key && last.retry.until > d.now())) continue;
      const result = included.length < 2 ? { code: 0, text: 'fewer than two open queue PRs', develop, included } : await d.together(repo);
      if (result.code === 2) {
        saved[repo] = { ...last, retry: { key, until: d.now() + 3600000 } };
      } else {
        saved[repo] = { key: keyOf(result.develop, result.included), code: result.code, text: result.text, at: d.now() };
        if (result.code === 1 && (last.code !== 1 || problems(last.text).join() !== problems(result.text).join())) d.tell(`${repo}: ${problems(result.text)[0] || 'the open PRs fail together'}`);
        else if (result.code === 0 && last.code === 1) d.tell(`${repo}: earlier clash is gone`);
      }
      save();
    } catch (e) { lines.push(`${repo}: could not check: ${q.firstLine(e)}`); }
  }
  return lines;
}
module.exports = { checkAll, keyOf, problem };
