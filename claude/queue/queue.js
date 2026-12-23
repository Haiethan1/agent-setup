#!/usr/bin/env node
// queue merge: the only way agents merge. Six checks, then one merge of exactly the checked commit.
//   queue merge ValorantApp#123        exit 0 merged, 1 refused, 2 unknown (look at the PR before trying again)
// Everything runs with the limited login. Anything that cannot be read means refuse.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { parsePr, onlyOwnerPushed } = require('../skills/review-pr/review');
const { problem, latestReview } = require('../hooks/merge-gate');

const OWNER = 'Haiethan1';
const OWNER_LABELS = ['needs-owner', 'needs-human', 'agent:waiting'];
const REPOS = {
  ValorantApp: {
    port: 47611, admin: false, results: true,
    jobs: ['build-and-test', 'linked-issue', 'docker', 'digest-tools', 'test-guard', 'replay'],
    check: [['python3', '-I', 'tools/agent/verify.py', '--tier', 'quick']],
  },
  'party-games': {
    port: 47612, admin: true, results: false, // --admin only skips the approval nobody can give yet
    jobs: ['build-and-test', 'branch-and-commit-names', 'linked-issue', 'e2e', 'images'],
    check: [['pnpm', 'install', '--frozen-lockfile'], ['pnpm', 'verify']],
  },
};

class Refused extends Error {}
const refuse = why => { throw new Refused(why); };
const firstLine = e => String(e.stderr || e.message || e).trim().split('\n')[0];

const api = (run, url, ...rest) => JSON.parse(run('api', url, ...rest));
const pages = (run, url) => api(run, url, '--paginate', '--slurp');

function target(spec) {
  const text = String(spec);
  const { repo, number } = parsePr(/^[\w.-]+#\d+$/.test(text) ? `${OWNER}/${text}` : text, () => refuse(`name the repo, as in ValorantApp#${text}`));
  const [owner, name] = repo.split('/');
  if (owner !== OWNER || !Object.hasOwn(REPOS, name)) refuse(`${repo} is not a queue repo`);
  return { repo, number, config: REPOS[name] };
}

// The environment for gh and the quick check, holding the limited token and nothing else that logs in.
// gh falls back to the owner's keychain login when GH_CONFIG_DIR has no usable token, so the token is checked
// and then pinned with GH_TOKEN.
function limitedLogin(env = process.env, dir = path.join(os.homedir(), '.config', 'gh-worker'), exec = execFileSync) {
  if (!fs.existsSync(dir)) refuse(`the limited login is not set up (${dir})`);
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => /^(HOME|PATH|USER|LOGNAME|LANG|LC_\w+|TMPDIR|DOTNET_ROOT)$/.test(k)));
  Object.assign(clean, { GH_CONFIG_DIR: dir, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });
  let token;
  try { token = exec('gh', ['auth', 'token'], { env: clean, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { refuse('could not read the limited login'); }
  if (!token.startsWith('github_pat_')) refuse(`the token in use under ${dir} is not a fine-grained one (github_pat_)`);
  return { ...clean, GH_TOKEN: token };
}

const ghWith = env => (...args) =>
  execFileSync('gh', args, { env, cwd: os.tmpdir(), encoding: 'utf8', maxBuffer: 64 << 20, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });

// '**' crosses '/', '*' does not.
function globs(text) {
  return text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.endsWith('/') ? `${l}**` : l).map(glob => new RegExp(`^${
    glob.split(/(\*\*\/|\*\*|\*)/).map(part =>
      part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('')}$`));
}

// Both lists come from develop, never from the PR.
function pathList(run, repo, file, ref) {
  let text;
  try { text = run('api', `repos/${repo}/contents/${file}?ref=${ref}`, '-H', 'Accept: application/vnd.github.raw+json'); }
  catch (e) { refuse(`cannot read ${file} on develop: ${firstLine(e)}`); }
  const list = globs(text);
  if (!list.length) refuse(`${file} on develop lists nothing`);
  return list;
}

function checkFiles(run, repo, pr, develop) {
  const shielded = pathList(run, repo, '.github/protected-paths.txt', develop);
  pathList(run, repo, '.github/high-impact-paths.txt', develop); // its one-review path comes with #10
  const files = pages(run, `repos/${repo}/pulls/${pr.number}/files?per_page=100`).flat();
  if (files.length !== pr.changed_files) refuse(`GitHub listed ${files.length} of ${pr.changed_files} changed files`);
  const hit = files.flatMap(f => [f.filename, f.previous_filename]).filter(f => f && shielded.some(g => g.test(f)));
  if (hit.length) refuse(`protected files, the owner merges: ${hit.slice(0, 5).join(', ')}`);
}

function checkReviews(run, repo, number, head, config) {
  // --admin would merge over a person's "Request changes".
  const state = new Map();
  for (const r of pages(run, `repos/${repo}/pulls/${number}/reviews?per_page=100`).flat())
    if (r.state !== 'COMMENTED' && r.state !== 'PENDING') state.set(r.user?.login, r.state);
  const against = [...state].filter(([, s]) => s === 'CHANGES_REQUESTED').map(([who]) => who);
  if (against.length) refuse(`changes requested by ${against.join(', ')}`);
  const { comments, headRefOid } = JSON.parse(run('pr', 'view', String(number), '-R', repo, '--json', 'headRefOid,comments'));
  if (headRefOid !== head) refuse('the PR got a new commit while being checked');
  const why = problem(comments, head);
  if (why) refuse(why);
  if (!config.results) return;
  for (const who of ['Claude', 'Gemini']) {
    const lines = latestReview(comments, who).body.match(/^MERGE:.*$/gm) || [];
    if (!lines.length || lines.some(l => l.trim() !== 'MERGE: claude')) refuse(`the ${who} review does not say "MERGE: claude"`);
  }
}

// The guard and the replay pass CI whatever they find, so their logs are read.
function checkResults(run, repo, jobs) {
  const log = name => {
    const text = run('api', `repos/${repo}/actions/jobs/${jobs.get(name)}/logs`, '--allow-escape-sequences');
    const lines = text.split(/\r?\n/).map(l => l.replace(/^\s*\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
    if (!lines.some(l => l.startsWith('##[group]Run python') && l.includes('--base "origin/develop"')))
      refuse(`${name} did not run against develop; close and reopen the PR`);
    return lines;
  };
  const guard = log('test-guard');
  if (!guard.includes('No removed assertions, new [Ignore]s, deleted tests or re-approved snapshots.') || guard.some(l => /finding\(s\)/.test(l)))
    refuse('the test-weakening guard has findings, or its result cannot be read');
  const verdicts = log('replay').filter(l => /^(IDENTICAL|DIFFERENT|SKIPPED)\b/.test(l));
  if (verdicts.length !== 1 || !verdicts[0].startsWith('IDENTICAL:')) refuse(`the replay is not IDENTICAL (${verdicts.join('; ') || 'no result'})`);
}

// The newest pull_request run of every workflow on this commit must be green, with every expected job.
function checkCi(run, repo, { number, created_at }, head, config) {
  // Runs belong to a commit, not a PR, so another PR at this head could lend this one its green run.
  const others = pages(run, `repos/${repo}/commits/${head}/pulls?per_page=100`).flat()
    .filter(p => p.number !== number && p.state === 'open' && p.head.sha === head);
  if (others.length) refuse(`CI cannot be told apart from that of PR #${others[0].number}, which has the same head`);
  const newest = new Map();
  for (const r of pages(run, `repos/${repo}/actions/runs?head_sha=${head}&event=pull_request&per_page=100`).flatMap(p => p.workflow_runs).filter(r => !(r.created_at < created_at)))
    if (!(newest.get(r.path)?.run_number > r.run_number)) newest.set(r.path, r);
  // A stacked PR moved onto develop keeps green results measured against its old base.
  const moved = pages(run, `repos/${repo}/issues/${number}/events?per_page=100`).flat()
    .filter(e => e.event === 'base_ref_changed' || e.event === 'automatic_base_change_succeeded').map(e => e.created_at).sort().pop();
  const jobs = new Map();
  for (const r of newest.values()) {
    if (moved && !(r.created_at > moved)) refuse(`${r.path} ran before the base branch changed; close and reopen the PR`);
    if (r.status !== 'completed' || r.conclusion !== 'success') refuse(`CI is not green: ${r.path} is ${r.conclusion || r.status}`);
    for (const job of pages(run, `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`).flatMap(p => p.jobs)) {
      if (job.conclusion === 'skipped' && !config.jobs.includes(job.name)) continue;
      if (job.conclusion !== 'success') refuse(`CI is not green: job ${job.name} is ${job.conclusion || job.status}`);
      jobs.set(job.name, job.id);
    }
  }
  const missing = config.jobs.filter(name => !jobs.has(name));
  if (missing.length) refuse(`CI has no successful run of: ${missing.join(', ')}`);
  if (config.results) checkResults(run, repo, jobs);
}

const readPr = (run, repo, number) => api(run, `repos/${repo}/pulls/${number}`);

// Checks 1 to 5. Returns the commits they hold for, or { merged } if there is nothing left to do.
function inspect(run, { repo, number, config }) {
  const me = api(run, 'user').login;
  if (me !== OWNER) refuse(`the limited login belongs to ${me}, not ${OWNER}`);
  const pr = readPr(run, repo, number);
  const head = pr.head.sha;
  if (pr.merged) return { merged: true, head };
  if (pr.state !== 'open' || pr.draft) refuse(`the PR is ${pr.draft ? 'a draft' : pr.state}`);
  if (pr.user.login !== OWNER) refuse(`opened by ${pr.user.login}; contributors' PRs are never merged`);
  if (pr.head.repo?.full_name !== repo) refuse('the branch is in a fork');
  if (pr.base.ref !== 'develop') refuse(`it targets ${pr.base.ref}, not develop`);
  const labels = pr.labels.map(l => l.name).filter(l => OWNER_LABELS.includes(l));
  if (labels.length) refuse(`labelled ${labels.join(', ')}: it waits for the owner`);
  if (!onlyOwnerPushed(run, repo, pr.head.ref, head, me)) refuse(`cannot show that only ${OWNER} pushed to ${pr.head.ref}`);
  const develop = api(run, `repos/${repo}/git/ref/heads/develop`).object.sha;
  checkReviews(run, repo, number, head, config);
  checkFiles(run, repo, pr, develop);
  checkCi(run, repo, pr, head, config);
  return { head, develop };
}

// Check 6: merge the PR into that develop in a throwaway clone and run the repo's quick check there.
function quickCheck({ url, head, develop, commands, env }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-merge-'));
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const exec = (command, args, childEnv) => {
    const r = spawnSync(command, args, { cwd: dir, env: childEnv, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 20 * 60000 });
    if (r.status !== 0) {
      const tail = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-15).join('\n')
        .replace(/github_pat_\w+/g, '[token]'); // the reason is printed and logged
      refuse(`"${[command, ...args].join(' ')}" failed on the PR merged into develop (${r.error?.message || `exit ${r.status ?? r.signal}`})\n${tail}`);
    }
  };
  const git = (...args) => exec('git', ['-c', 'user.name=queue', '-c', 'user.email=queue@localhost', '-c', `core.hooksPath=${os.devNull}`, ...args], gitEnv);
  try {
    git('clone', '--quiet', '--no-checkout', url, '.');
    git('checkout', '--quiet', '--detach', develop);
    git('merge', '--quiet', '--no-ff', '--no-edit', head);
    for (const [command, ...args] of commands) exec(command, args, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Only these say GitHub refused, so it did not merge. Anything else (timeout, "Something went wrong", dropped
// connection, 408, 5xx) may still merge.
const REJECTED = /not mergeable|(Head|Base) branch was modified|rule violations|protected branch|required status check|approving review|Resource not accessible|HTTP (401|403|404|405|409|422)\b/i;

// One merge request at most. What GitHub says afterwards is the result, not what the request returned.
async function mergeOnce(run, { repo, number, config }, head, wait) {
  let error = null;
  try {
    run('pr', 'merge', String(number), '-R', repo, '--merge', '--match-head-commit', head, ...(config.admin ? ['--admin'] : []));
  } catch (e) { error = e; }
  const why = error ? firstLine(error) : 'the request returned without an error';
  const rejected = error && REJECTED.test(String(error.stderr || error.message));
  let read = false;
  for (const delay of [0, 5, 15, 30, 60]) {
    await wait(delay * 1000);
    let pr;
    try { pr = readPr(run, repo, number); } catch { continue; }
    read = true;
    if (pr.merged) return pr.head.sha === head ? { result: 'merged', reason: `at ${head}` }
      : { result: 'unknown', reason: `merged, but at ${pr.head.sha} and not the checked ${head}` };
    if (rejected) return { result: 'refused', reason: `GitHub refused the merge: ${why}` };
  }
  return { result: 'unknown', reason: `${read ? 'not merged yet' : 'the PR cannot be read'} and the merge may still happen (${why}). Look at the PR before trying again.` };
}

// One merge per repo at a time. The system releases a port even if the process is killed.
const lock = port => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', e => reject(new Refused(e.code === 'EADDRINUSE' ? 'another queue merge holds this repo' : `cannot lock: ${e.message}`)));
  server.listen(port, '127.0.0.1', () => resolve(server));
});

function writeLog(entry, dir = path.join(os.homedir(), '.claude', 'queue')) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'queue.log'), JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
}

const DEPS = {
  login: () => ghWith(limitedLogin()),
  check: options => quickCheck({ ...options, env: limitedLogin() }),
  wait: ms => new Promise(r => setTimeout(r, ms)),
  log: writeLog,
};

// { result: 'merged' | 'refused' | 'unknown', reason }, also written to the log.
async function merge(spec, deps = {}) {
  const { login, check, wait, log } = { ...DEPS, ...deps };
  let at = { spec }, held, outcome, unchecked;
  try {
    const t = target(spec);
    at = { repo: t.repo, pr: t.number };
    held = await lock(t.config.port);
    const run = login();
    let seen = inspect(run, t);
    if (!seen.merged) {
      check({ url: `https://github.com/${t.repo}.git`, head: seen.head, develop: seen.develop, commands: t.config.check });
      const tested = seen;
      seen = inspect(run, t); // labels, reviews, CI and develop can all change while the check runs
      if (!seen.merged && (seen.head !== tested.head || seen.develop !== tested.develop))
        refuse('the PR or develop moved while being checked; run it again');
      if (seen.head !== tested.head) unchecked = tested.head;
    }
    at.head = seen.head;
    if (unchecked) outcome = { result: 'unknown', reason: `merged by someone else at ${seen.head}, not the checked ${unchecked}` };
    else if (seen.merged) outcome = { result: 'merged', reason: 'it was already merged; nothing was sent' };
    else {
      log({ ...at, result: 'merging', reason: `all checks passed on develop ${seen.develop}` });
      outcome = await mergeOnce(run, t, seen.head, wait);
    }
  } catch (e) {
    outcome = { result: 'refused', reason: e instanceof Refused ? e.message : `could not check: ${firstLine(e)}` };
  } finally {
    held?.close();
  }
  log({ ...at, ...outcome });
  return outcome;
}

module.exports = { REPOS, Refused, target, limitedLogin, globs, inspect, checkCi, checkReviews, checkFiles, quickCheck, mergeOnce, lock, writeLog, merge };

if (require.main === module) {
  const [command, spec, ...extra] = process.argv.slice(2);
  if (command !== 'merge' || !spec || extra.length) {
    console.error('usage: queue merge <repo>#<number>');
    process.exit(1);
  }
  merge(spec).then(({ result, reason }) => {
    console.log(`${spec}: ${result}: ${reason}`);
    process.exitCode = { merged: 0, refused: 1, unknown: 2 }[result];
  }, e => {
    console.error(`${spec}: unknown: ${firstLine(e)}. Look at the PR before trying again.`);
    process.exitCode = 2;
  });
}
