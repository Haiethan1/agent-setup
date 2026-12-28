// queue together <repo>: does the repo's quick check pass with every open queue PR merged into develop?
//   exit 0 they work together, 1 a conflict or failure (the PRs are named), 2 could not check
// It only reads GitHub. Git and the check both run under the worker sandbox with no login, so no folder the
// PRs' code could write to is ever used outside it. The clone needs no token: the queue repos are public.
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const q = require('./queue');
const { onlyOwnerPushed, isBot } = require('../skills/review-pr/review');

// Open PRs the queue may run: yours, from this repo, onto develop or stacked on one of those. By number, a
// stacked PR after its base.
function openPrs(run, repo) {
  const me = q.api(run, 'user').login;
  if (me !== q.OWNER) q.refuse(`the limited login belongs to ${me}, not ${q.OWNER}`);
  const open = q.pages(run, `repos/${repo}/pulls?state=open&per_page=100`).flat().sort((a, b) => a.number - b.number);
  const included = [], skipped = [], bases = new Map([['develop', null]]);
  const skip = (pr, why) => skipped.push(`#${pr.number} (${why})`);
  const waiting = open.filter(pr => {
    const why = pr.draft ? 'draft' : pr.user.login !== q.OWNER && !isBot(pr.user) ? 'not yours' : pr.head.repo?.full_name !== repo ? 'from a fork'
      : !onlyOwnerPushed(run, repo, pr.head.ref, pr.head.sha, me) ? 'someone else may have pushed to it' : '';
    if (why) skip(pr, why);
    return !why;
  });
  for (let next; (next = waiting.find(pr => bases.has(pr.base.ref)));) {
    waiting.splice(waiting.indexOf(next), 1);
    included.push({ number: next.number, head: next.head.sha, on: bases.get(next.base.ref) });
    if (!bases.has(next.head.ref)) bases.set(next.head.ref, next.number); // a PR from develop must not rename it
  }
  for (const pr of waiting) skip(pr, 'its base is neither develop nor an included PR');
  const develop = q.api(run, `repos/${repo}/git/ref/heads/develop`).object.sha;
  return { develop, included, skipped };
}

const why = r => r.error?.message || r.stderr.trim().split('\n')[0] || `exit ${r.status ?? r.signal}`;

// A fresh clone with develop checked out, gone afterwards. git(...) and exec(...) return the finished process.
function inClone({ url, develop, env, sandbox }, work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-together-'));
  const exec = (command, ...args) => spawnSync('/usr/bin/sandbox-exec', ['-p', sandbox, command, ...args],
    { cwd: dir, env, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 20 * 60000 });
  const git = (...args) => exec('git', '-c', 'user.name=queue', '-c', 'user.email=queue@localhost', '-c', `core.hooksPath=${os.devNull}`, ...args);
  const must = (...args) => {
    const r = git(...args);
    if (r.status !== 0) q.refuse(`git ${args[0]} failed: ${why(r)}`);
    return r.stdout.split('\n').filter(Boolean);
  };
  try {
    must('clone', '--quiet', '--no-checkout', url, '.');
    must('checkout', '--quiet', '--detach', develop);
    return work({ git, must, exec });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const merge = head => ['merge', '--quiet', '--no-ff', '--no-edit', head];
const names = prs => prs.map(p => `#${p.number}`).join(', ');

// Merges in order without running anything from the PRs. A PR that conflicts is named and left out.
function mergeable(target, prs) {
  return inClone(target, ({ git, must }) => {
    const merged = [], conflicts = [];
    const unmerged = () => must('diff', '--name-only', '--diff-filter=U');
    const clashes = (base, head, fork) => {
      const r = git('merge-tree', '--write-tree', '--quiet', ...(fork ? [`--merge-base=${fork}`] : []), base, head);
      if (r.status === 0 || r.status === 1) return r.status === 1;
      q.refuse(`git merge-tree failed: ${why(r)}`);
    };
    for (const pr of prs) {
      if (pr.on && !merged.some(m => m.number === pr.on)) { conflicts.push(`#${pr.number} left out: it is stacked on #${pr.on}`); continue; }
      const r = git(...merge(pr.head));
      if (r.status === 0) {
        merged.push(pr);
        continue;
      }
      const files = unmerged();
      if (!files.length) q.refuse(`could not merge #${pr.number}: ${why(r)}`);
      must('merge', '--abort');
      // File names cannot tell which side it conflicts with (renames, shared files), so try the merges.
      const own = clashes(target.develop, pr.head);
      // Use where m started as the merge base so only m's own commits are checked against pr.
      const partners = merged.filter(m => {
        const [fork] = must('merge-base', merged.find(x => x.number === m.on)?.head || target.develop, m.head);
        return clashes(m.head, pr.head) && clashes(m.head, pr.head, fork); // the forced base alone ignores history they share
      });
      // No single partner and develop is fine: it takes several of them together.
      const sides = [...(own ? ['develop'] : []), ...(partners.length || own ? partners : merged).map(p => `#${p.number}`)];
      conflicts.push(`conflict: #${pr.number} with ${sides.join(', ')} in ${files.slice(0, 5).join(', ')}`);
    }
    return { merged, conflicts };
  });
}

// The check on develop plus these PRs: '' if it passes, else what failed.
function check(target, prs) {
  return inClone(target, ({ must, exec }) => {
    for (const pr of prs) must(...merge(pr.head));
    for (const [command, ...args] of target.commands) {
      const r = exec(command, ...args);
      if (r.status === 0) continue;
      const tail = `${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r\n|[\r\n\u2028\u2029]/).slice(-15).map(line => `  ${line}`).join('\n');
      return `"${[command, ...args].join(' ')}" failed (${r.error?.message || `exit ${r.status ?? r.signal}`})\n${tail}`;
    }
    return '';
  });
}

// Only after the whole set fails: the first PR whose addition breaks the check, and whether it does so alone.
function blame(target, prs, whole) {
  const base = check(target, []);
  if (base) return `develop itself fails, without any PR: ${base}`;
  for (let n = 1; n <= prs.length; n++) {
    const failed = n === prs.length ? whole : check(target, prs.slice(0, n));
    if (!failed) continue;
    const last = prs[n - 1];
    // A stacked PR alone still carries its base's commits.
    const alone = n === 1 || check(target, [last]);
    return `#${last.number} ${alone ? 'fails on its own' : `passes alone but fails merged after ${names(prs.slice(0, n - 1))}`}: ${failed}`;
  }
}

async function together(name, deps = {}) {
  const d = { login: q.DEPS.login, env: q.limitedLogin, ...deps };
  let held, code = 2, text, develop, included;
  try {
    const config = Object.hasOwn(q.REPOS, name) ? q.REPOS[name] : undefined;
    if (!config?.check) q.refuse(`name a queue repo with a quick check: ${Object.keys(q.REPOS).filter(r => q.REPOS[r].check).join(', ')}`);
    held = await q.lock(config.port); // not beside a merge: party-games' tests use fixed ports
    let skipped;
    ({ develop, included, skipped } = openPrs(d.login(), `${q.OWNER}/${name}`));
    // From here on PR code runs: no more gh calls, and nothing that logs in.
    const { GH_TOKEN, GH_CONFIG_DIR, ...rest } = d.env();
    const env = { ...rest, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      MSBUILDDISABLENODEREUSE: '1', UseSharedCompilation: 'false', DOTNET_CLI_USE_MSBUILD_SERVER: '0' };
    // Workers read their token from gh-worker; the PRs' code has no need to.
    const login = path.join(os.homedir(), '.config', 'gh-worker');
    const hidden = [login, ...(fs.existsSync(login) ? [fs.realpathSync(login)] : [])];
    const sandbox = require('./workers').profile() + `(deny file-read* ${hidden.map(p => `(subpath ${JSON.stringify(p)})`).join(' ')})\n`;
    const target = { url: d.url || `https://github.com/${q.OWNER}/${name}.git`, commands: d.commands || config.check, develop, env, sandbox };

    const lines = [`${name}: develop ${develop.slice(0, 7)}`, ...(skipped.length ? [`not included: ${skipped.join(', ')}`] : [])];
    if (!included.length) {
      code = 0;
      lines.push('no open queue PRs: nothing to check');
    } else {
      const { merged, conflicts } = mergeable(target, included);
      // Once more before blaming a PR: a network error or a flaky test would stay on record until the next push.
      const failed = merged.length && check(target, merged) && check(target, merged);
      lines.push(...conflicts);
      if (failed) lines.push(blame(target, merged, failed));
      else if (merged.length) lines.push(`the check passes with ${names(merged)} merged`);
      code = failed || conflicts.length ? 1 : 0;
    }
    text = lines.join('\n');
  } catch (e) {
    text = `could not check: ${e instanceof q.Refused ? e.message : q.firstLine(e)}`;
  } finally {
    held?.close();
  }
  // File names and test output come from the PRs: no control characters in the terminal.
  return { ok: code === 0, code, develop, included, text: text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ') };
}

module.exports = { together, openPrs };
