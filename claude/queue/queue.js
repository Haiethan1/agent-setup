#!/usr/bin/env node
// queue merge: the only way agents merge. Six checks, then one merge of exactly the checked commit.
//   queue merge ValorantApp#123        exit 0 merged, 1 refused, 2 unknown (look at the PR before trying again)
// queue status: which issues would run, in what order, and why the others would not. It starts nothing.
//   queue status [--comment]           --comment also updates the queue's own comment on each active release
// queue start|stop|pause|resume|take|set: the workers, see workers.js.
// Everything runs with the limited login. Anything that cannot be read means refuse.
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { parsePr, onlyOwnerPushed, requestsChanges, publicPart, isBot } = require('../skills/review-pr/review');
const { ownText, reviewHead, postReviews, readRecord, recordFile, lastSecond, asksOwner, agySync, bin, REVIEWERS, SECOND,
  codexQuota, secondReviewers, availableReviewers, save: saveRecord } = require('./reviews');

const OWNER = 'Haiethan1';
const PREFIX = { ValorantApp: 'VAL', 'party-games': 'PG' }; // how workers name their branches
const OWNER_LABELS = ['needs-owner', 'needs-human', 'agent:waiting'];
const REPOS = {
  ValorantApp: {
    port: 47611, roadmap: 179, admin: false, results: true,
    jobs: ['build-and-test', 'linked-issue', 'docker', 'digest-tools', 'test-guard', 'replay'],
    check: [['python3', '-I', 'tools/agent/verify.py', '--tier', 'quick']],
  },
  'party-games': {
    cap: 1, // its browser tests use fixed ports
    port: 47612, roadmap: 1, admin: true, results: false, guard: true, // --admin only skips the approval nobody can give yet
    images: 'apps/web/e2e/__screenshots__/', // PNGs here may merge although no reviewer can see them
    jobs: ['build-and-test', 'branch-and-commit-names', 'linked-issue', 'e2e', 'images', 'test-guard'],
    check: [['pnpm', 'install', '--frozen-lockfile'], ['pnpm', 'verify']],
  },
};

// Repos joined with "queue add". Workers cannot write this file. A damaged one stops everything: skipping it
// would also drop those repos' .git protection from the sandbox.
const ADDED = path.join(os.homedir(), '.claude', 'queue', 'repos.json');
try {
  // Only the roadmap number is read from the file: it cannot grant merging or change a repo listed above.
  for (const [name, c] of Object.entries(JSON.parse(fs.readFileSync(ADDED, 'utf8'))))
    if (!Object.hasOwn(REPOS, name)) REPOS[name] = { roadmap: c.roadmap, merge: false, cap: 1 };
} catch (e) { if (e.code !== 'ENOENT') throw new Error(`cannot read ${ADDED}: ${e.message}`); }

class Refused extends Error {}
class StaleCi extends Refused {
  constructor(workflow, head) {
    super(`${workflow} ran before the base branch changed; close and reopen the PR`);
    this.head = head;
  }
}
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

// Only what a program needs, and gh pointed at one login folder.
const ghEnv = (env, dir) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => /^(HOME|PATH|USER|LOGNAME|LANG|LC_\w+|TMPDIR|DOTNET_ROOT)$/.test(k))),
  GH_CONFIG_DIR: dir, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });

// The environment for gh and the quick check's git, holding the limited token and nothing else that logs in.
// gh falls back to the owner's keychain login when GH_CONFIG_DIR has no usable token, so the token is checked
// and then pinned with GH_TOKEN.
function limitedLogin(env = process.env, dir = path.join(os.homedir(), '.config', 'gh-worker'), exec = execFileSync) {
  if (!fs.existsSync(dir)) refuse(`the limited login is not set up (${dir})`);
  const clean = ghEnv(env, dir);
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

// Gemini's two quota windows as [{ left, resets }], or null if unreadable. Costs no tokens.
function geminiQuota(exec = agySync) {
  try {
    const rows = exec(bin('agy'), ['usage'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 90000 })
      .split('\n').map(l => l.match(/^Gemini.*?\t(\d+)%\t(\S+)/)).filter(Boolean);
    return rows.length ? rows.map(([, left, resets]) => ({ left: Number(left), resets: Date.parse(resets) })) : null;
  } catch { return null; }
}

// The owner's label on the PR or on anything it names or closes, or a listed file. A PR naming no issue cannot be told apart.
function highImpact(run, repo, pr, listed, linked) {
  // Others with write access can remove what requires a second reviewer: a label, the issue a PR names.
  const [owner, name] = repo.split('/');
  const events = n => pages(run, `repos/${repo}/issues/${n}/events?per_page=100`).flat();
  const unlabelled = e => e.event === 'unlabeled' && e.label?.name === 'high-impact' && e.actor?.login !== OWNER;
  // shortcut: a renamed label is not seen. If someone else with write access cannot be trusted, never accept Claude alone.
  const touched = e => (['renamed', 'disconnected'].includes(e.event) && e.actor?.login !== OWNER) || unlabelled(e);
  if (events(pr.number).some(touched)) return true;
  const edits = query(run, name, `pullRequest(number:${pr.number}){userContentEdits(first:100){totalCount nodes{editor{login}}}}`).pullRequest.userContentEdits;
  if (edits.totalCount > edits.nodes.length || edits.nodes.some(n => n.editor?.login !== OWNER)) return true;
  // Only issue numbers of this repo can be read for their label.
  const named_elsewhere = [...`${pr.title}\n${pr.body || ''}`.matchAll(/(?:github\.com\/)?\b([\w.-]+\/[\w.-]+)(?:#|\/issues\/)\d+/g)]
    .some(m => m[1].toLowerCase() !== `${owner}/${name}`.toLowerCase());
  if (named_elsewhere) return true;
  const tagged = x => x.labels.some(l => l.name === 'high-impact');
  if (listed || tagged(pr)) return true;
  const named = [...`${pr.title}\n${pr.body || ''}`.matchAll(/(?:#|\/issues\/)(\d+)/g)].map(m => Number(m[1]));
  const numbers = [...new Set([...named, ...linked])];
  const found = numbers.map(n => api(run, `repos/${repo}/issues/${n}`));
  if (numbers.some(n => events(n).some(unlabelled))) return true;
  return found.some(tagged) || !found.some(x => !x.pull_request);
}

// Refuses protected files. Returns whether a high-impact one changed.
function checkFiles(run, repo, pr, develop) {
  const shielded = pathList(run, repo, '.github/protected-paths.txt', develop);
  const heavy = pathList(run, repo, '.github/high-impact-paths.txt', develop);
  const files = pages(run, `repos/${repo}/pulls/${pr.number}/files?per_page=100`).flat();
  if (files.length !== pr.changed_files) refuse(`GitHub listed ${files.length} of ${pr.changed_files} changed files`);
  const names = files.flatMap(f => [f.filename, f.previous_filename]).filter(Boolean);
  const hit = names.filter(f => shielded.some(g => g.test(f)));
  if (hit.length) refuse(`protected files, the owner merges: ${hit.slice(0, 5).join(', ')}`);
  return names.some(f => heavy.some(g => g.test(f)));
}

// What people said on GitHub. --admin would merge over a person's "Request changes". Returns the issues the PR closes.
function checkPeople(run, repo, number, head) {
  const state = new Map();
  for (const r of pages(run, `repos/${repo}/pulls/${number}/reviews?per_page=100`).flat())
    if (r.state !== 'COMMENTED' && r.state !== 'PENDING') state.set(r.user?.login, r.state);
  const against = [...state].filter(([, s]) => s === 'CHANGES_REQUESTED').map(([who]) => who);
  if (against.length) refuse(`changes requested by ${against.join(', ')}`);
  const { headRefOid, closingIssuesReferences: closes = [] } = JSON.parse(run('pr', 'view', String(number), '-R', repo, '--json', 'headRefOid,closingIssuesReferences'));
  if (headRefOid !== head) refuse('the PR got a new commit while being checked');
  return closes;
}

const inRepo = (issue, repo) => `${issue.repository?.owner.login}/${issue.repository?.name}` === repo;

// The verdicts queue merge recorded itself (reviews.js). PR comments are not read.
async function checkReviews({ repo, number, config }, { head, closes }, dir, failed, { allowed, quotas, claudeAlone }) {
  const file = recordFile(dir, repo, head);
  const now = readRecord(file);
  // Invisible characters and markup must not hide a "MERGE: owner".
  const mergeLines = r => r.text.replace(/\p{Cf}/gu, '').split(/[\r\n\u{2028}\u{2029}]/u).filter(l => /^\W*MERGE\W*:/i.test(l));
  const claudeMay = r => !config.results || (mergeLines(r).length > 0 && mergeLines(r).every(l => l.trim() === 'MERGE: claude') && !asksOwner(r.text));
  if (!allowed.length) refuse('no eligible second reviewer: the owner merges');
  const recorded = SECOND.filter(who => now[who]);
  const all = ['Claude', ...recorded].map(who => now[who]).filter(Boolean);
  const fix = now.Claude && recorded.some(who => allowed.includes(who)) && recorded.every(who => allowed.includes(who))
    && all.every(r => !asksOwner(r.text) && claudeMay(r))
    && all.some(r => !r.ok)
    && ['Claude', ...recorded].every(who => now[who].ok || requestsChanges(ownText(who, now[who].text))); // not one the runner cut short
  if (fix) {
    const who = ['Claude', ...recorded].find(name => !now[name].ok);
    const e = new Refused(`the ${who} review of head ${head.slice(0, 7)} does not say "VERDICT: ok"; read it in ${file}`);
    e.fix = true;
    // A fix worker posts on the PR, so it never gets what may not be posted.
    e.findings = ['Claude', ...recorded].map(who => `${who}:\n${publicPart(now[who].text).text}`).join('\n\n');
    throw e;
  }
  const check = who => {
    const review = now[who];
    if (!review) refuse(`no ${who} review of head ${head.slice(0, 7)}: ${failed[who] || 'none is recorded'}`);
    if (!review.ok && asksOwner(review.text)) refuse(`the ${who} review of head ${head.slice(0, 7)} marks this the owner's merge (MERGE: owner); read it in ${file}`);
    if (!review.ok) refuse(`the ${who} review of head ${head.slice(0, 7)} does not say "VERDICT: ok"; read it in ${file}`);
    if (!claudeMay(review)) refuse(`the ${who} review does not say "MERGE: claude"; read it in ${file}`);
  };
  check('Claude');
  for (const who of recorded) check(who);
  if (recorded.some(who => allowed.includes(who))) return;
  if (recorded.length) refuse(`the ${recorded.join(' and ')} review is ineligible: the owner merges`);
  const available = await availableReviewers(allowed, quotas);
  if (!available.length) {
    const last = lastSecond(dir, repo, number);
    if ((!last || (last.ok && claudeMay(last))) && closes.every(i => inRepo(i, repo)) && claudeAlone(closes.map(i => i.number))) return;
  }
  check(available.find(who => failed[who]) || allowed.find(who => failed[who]) || available[0] || allowed[0]);
}

// The guard and the replay pass CI whatever they find, so their logs are read.
// A DIFFERENT replay may merge: the reviews judge it, and the owner checks it before releasing.
// `finding` lets `queue waiting` note guard findings and still read the replay; a merge always refuses on them.
function checkResults(run, repo, jobs, body, config, finding = refuse) {
  const log = (name, command = 'python') => {
    const text = run('api', `repos/${repo}/actions/jobs/${jobs.get(name)}/logs`, '--allow-escape-sequences');
    const lines = text.split(/\r?\n/).map(l => l.replace(/^\s*\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
    if (!lines.some(l => l.startsWith(`##[group]Run ${command}`) && l.includes('--base "origin/develop"')))
      refuse(`${name} did not run against develop; close and reopen the PR`);
    return lines;
  };
  const guard = log('test-guard', config.results ? 'python' : 'pnpm guard');
  const clean = config.results ? 'No removed assertions, new [Ignore]s, deleted tests or re-approved snapshots.' : 'No test-weakening findings (origin/develop...HEAD).';
  if (guard.some(l => /finding\(s\)|potential test-weakening/.test(l))) finding('the test-weakening guard has findings');
  else if (!guard.includes(clean)) refuse('the test-weakening guard result cannot be read');
  if (!config.results) return;
  const verdicts = log('replay').filter(l => /^(IDENTICAL|DIFFERENT|SKIPPED)\b/.test(l));
  if (verdicts.length !== 1 || !/^(IDENTICAL|DIFFERENT):/.test(verdicts[0])) refuse(`the replay was skipped or cannot be read (${verdicts.join('; ') || 'no result'})`);
  // The release PR is built from these sections, so a visible change cannot reach the owner unannounced.
  if (verdicts[0].startsWith('DIFFERENT:') && !/^## Check before release[ \t]*\r?\n\s*[^\s#<]/m.test(body || ''))
    refuse('the replay is DIFFERENT and the PR has no "## Check before release" section');
  return verdicts[0];
}

// The newest pull_request run of every workflow on this commit must be green, with every expected job.
function checkCi(run, repo, { number, created_at, body }, head, config) {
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
    if (moved && !(r.created_at > moved)) throw new StaleCi(r.path, head);
    if (r.status !== 'completed' || r.conclusion !== 'success') refuse(`CI is not green: ${r.path} is ${r.conclusion || r.status}`);
    for (const job of pages(run, `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`).flatMap(p => p.jobs)) {
      if (job.conclusion === 'skipped' && !config.jobs.includes(job.name)) continue;
      if (job.conclusion !== 'success') refuse(`CI is not green: job ${job.name} is ${job.conclusion || job.status}`);
      jobs.set(job.name, job.id);
    }
  }
  const missing = config.jobs.filter(name => !jobs.has(name));
  if (missing.length) refuse(`CI has no successful run of: ${missing.join(', ')}`);
  if (config.results || config.guard) checkResults(run, repo, jobs, body, config);
  return jobs;
}

const readPr = (run, repo, number) => api(run, `repos/${repo}/pulls/${number}`);

// Every check but the reviews and the quick check. Returns what they hold for, or { merged } if there is nothing left to do.
function inspect(run, { repo, number, config }) {
  const me = api(run, 'user').login;
  if (me !== OWNER) refuse(`the limited login belongs to ${me}, not ${OWNER}`);
  const pr = readPr(run, repo, number);
  const head = pr.head.sha;
  if (pr.merged) return { merged: true, head };
  if (pr.state !== 'open' || pr.draft) refuse(`the PR is ${pr.draft ? 'a draft' : pr.state}`);
  if (pr.user.login !== OWNER && !isBot(pr.user)) refuse(`opened by ${pr.user.login}; contributors' PRs are never merged`);
  if (pr.head.repo?.full_name !== repo) refuse('the branch is in a fork');
  if (pr.base.ref !== 'develop') refuse(`it targets ${pr.base.ref}, not develop`);
  const labels = pr.labels.map(l => l.name).filter(l => OWNER_LABELS.includes(l));
  if (labels.length) refuse(`labelled ${labels.join(', ')}: it waits for the owner`);
  if (!onlyOwnerPushed(run, repo, pr.head.ref, head, me)) refuse(`cannot show that only ${OWNER} or the workers' bot pushed to ${pr.head.ref}`);
  const develop = api(run, `repos/${repo}/git/ref/heads/develop`).object.sha;
  const listed = checkFiles(run, repo, pr, develop);
  const closes = checkPeople(run, repo, number, head);
  checkCi(run, repo, pr, head, config);
  return { pr, head, develop, listed, closes };
}

// The last check: merge the PR into that develop in a throwaway clone and run the repo's quick check there.
// The check runs the PR's code, so it gets the worker sandbox and no login. The git steps run none of it.
function quickCheck({ url, head, develop, commands, env }) {
  // Workers read their token from gh-worker; the PR's code has no need to. The bot's logins are closed by profile().
  const sandbox = require('./workers').profile({ unread: [path.join(os.homedir(), '.config', 'gh-worker')] }); // needs this module's exports, so loaded here
  // So a build does not by accident use a server running outside the sandbox. PR code can still connect to one on purpose.
  const { GH_TOKEN, GH_CONFIG_DIR, ...checkEnv } = { ...env, MSBUILDDISABLENODEREUSE: '1', UseSharedCompilation: 'false', DOTNET_CLI_USE_MSBUILD_SERVER: '0' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-merge-'));
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const exec = (command, args, childEnv, wrap = []) => {
    const [file, ...argv] = [...wrap, command, ...args];
    const r = spawnSync(file, argv, { cwd: dir, env: childEnv, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 20 * 60000 });
    if (r.status !== 0) {
      const tail = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-15).join('\n')
      // The reason is printed and logged: the token itself goes, then anything shaped like one.
      const masked = (env.GH_TOKEN ? tail.split(env.GH_TOKEN).join('[token]') : tail).replace(/\b(?:gh[pousr]_[\w.-]+|github_pat_\w+)/g, '[token]');
      refuse(`"${[command, ...args].join(' ')}" failed on the PR merged into develop (${r.error?.message || `exit ${r.status ?? r.signal}`})\n${masked}`);
    }
  };
  const git = (...args) => exec('git', ['-c', 'user.name=queue', '-c', 'user.email=queue@localhost', '-c', `core.hooksPath=${os.devNull}`, ...args], gitEnv);
  try {
    git('clone', '--quiet', '--no-checkout', url, '.');
    git('checkout', '--quiet', '--detach', develop);
    git('merge', '--quiet', '--no-ff', '--no-edit', head);
    for (const [command, ...args] of commands) exec(command, args, checkEnv, ['/usr/bin/sandbox-exec', '-p', sandbox]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Only these say GitHub refused, so it did not merge. Anything else (timeout, "Something went wrong", dropped
// connection, 408, 5xx) may still merge.
const REJECTED = /not mergeable|(Head|Base) branch was modified|rule violations|protected branch|required status check|approving review|Resource not accessible|HTTP (401|403|404|405|409|422)\b/i;

// The runs that make develop broken, one per workflow: the newest with an answer failed, or is being run again.
// A first run still going or cancelled (by a newer push) answers nothing, so it hides no earlier failure.
// latest: no newer run of that workflow exists, so running it again cancels nothing.
function developFailures(run, repo) {
  const newest = new Map(), judged = new Set(), failed = []; // newest: whether each workflow's newest run is over
  for (const r of api(run, `repos/${repo}/actions/runs?branch=develop&event=push&per_page=100`).workflow_runs) { // newest first
    const done = r.status === 'completed';
    const latest = !newest.has(r.workflow_id);
    if (latest) newest.set(r.workflow_id, done);
    if (judged.has(r.workflow_id) || (r.run_attempt === 1 && (!done || ['cancelled', 'skipped'].includes(r.conclusion)))) continue;
    judged.add(r.workflow_id);
    if (!done || ['failure', 'timed_out', 'startup_failure', 'cancelled'].includes(r.conclusion)) failed.push({ ...r, latest, settled: newest.get(r.workflow_id) });
  }
  return failed;
}

// Whether the PR's own CI shows it fixes every failed develop run: a run made after that failure (so its merge
// ref holds the broken commit; a rerun keeps the old time) in which every job that failed on develop passed.
function provesFix(run, repo, { created_at }, head, failed) {
  // As in checkCi, a run from before this PR opened belongs to another PR at the same head.
  const runs = pages(run, `repos/${repo}/actions/runs?head_sha=${head}&event=pull_request&per_page=100`).flatMap(p => p.workflow_runs)
    .filter(r => !(r.created_at < created_at));
  const jobs = at => pages(run, `repos/${repo}/actions/runs/${at}/jobs?per_page=100`).flatMap(p => p.jobs);
  return failed.every(broken => {
    const own = runs.filter(r => r.path === broken.path).sort((a, b) => b.run_number - a.run_number)[0];
    if (!own || own.status !== 'completed' || own.conclusion !== 'success' || !(own.created_at > broken.created_at)) return false;
    // The attempt that was judged: a rerun may start between the two reads.
    const red = jobs(`${broken.id}/attempts/${broken.run_attempt}`).filter(j => !['success', 'skipped'].includes(j.conclusion));
    const mine = jobs(own.id);
    return red.length > 0 && red.every(({ name }) => {
      const same = mine.filter(j => j.name === name);
      return same.length > 0 && same.every(j => j.conclusion === 'success');
    });
  });
}

// Whether the PR closes a bug you labelled urgent: it merges while develop is broken even unproven.
function fixesUrgent(run, { repo, number }) {
  const [owner, name] = repo.split('/');
  const pr = query(run, name, `pullRequest(number:${number}){closingIssuesReferences(first:10){nodes{state repository{name owner{login}}
    labels(first:50){nodes{name}} timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name updatedAt}}}}}}}`).pullRequest;
  return pr.closingIssuesReferences.nodes.some(i => i.state === 'OPEN' && i.repository.name === name && i.repository.owner.login === owner
    && ownerLabelled(i, 'bug') && ownerLabelled(i, 'urgent'));
}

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
const lock = (port, busy = 'another queue merge holds this repo') => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', e => reject(new Refused(e.code === 'EADDRINUSE' ? busy : `cannot lock: ${e.message}`)));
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
  ping: async text => { if (!(await require('./workers').raise(text)).ok) require('./notify').mac(text); },
  quotas: { Gemini: geminiQuota, Codex: codexQuota },
  reviewers: REVIEWERS,
  reviewDir: path.join(os.homedir(), '.claude', 'queue', 'reviews'),
};

// { result: 'merged' | 'refused' | 'unknown', reason }, also written to the log.
async function merge(spec, deps = {}) {
  const { login, check, wait, log, ping, quotas, reviewers, reviewDir,
    codexLogDir = path.join(reviewDir, '..', 'codex'), stillWanted = () => true } = { ...DEPS, ...deps };
  let at = { spec }, held, outcome, unchecked, post, raise;
  try {
    const t = target(spec);
    at = { repo: t.repo, pr: t.number };
    if (t.config.merge === false) refuse(`agents cannot merge in ${t.repo}: leave the PR for the owner`);
    held = await lock(t.config.port);
    const run = login();
    let seen = inspect(run, t);
    if (!seen.merged) {
      const file = recordFile(reviewDir, t.repo, seen.head);
      const { head } = seen; // "seen" is read again below
      post = () => postReviews({ run, repo: t.repo, number: t.number, head, file });
      // Told at once and without details, whether or not this merges.
      raise = async () => {
        const record = readRecord(file);
        const held = ['Claude', ...SECOND].filter(who => record[who] && !record[who].raised)
          .map(who => [who, publicPart(record[who].text)]).filter(([who, part]) => part.secret || part.text !== record[who].text);
        if (!held.length) return;
        const what = held.some(([, part]) => part.secret) ? 'a private finding (security or data loss)' : 'old bugs that were not posted';
        await ping(`${t.repo}#${t.number}: a review has ${what}. Read ${file.replace(os.homedir(), '~')}`);
        for (const [who] of held) record[who].raised = true;
        saveRecord(file, record);
      };
      const allowed = at => secondReviewers(t.repo, at.pr, at.closes, codexLogDir);
      const second = allowed(seen);
      if (!second.length) refuse('no eligible second reviewer: the owner merges');
      // Both reviews pass before the quick check, which runs the PR's code.
      const issues = seen.closes.filter(i => inRepo(i, t.repo)).map(i => api(run, `repos/${t.repo}/issues/${i.number}`)).filter(i => i.user?.login === OWNER);
      const { partial, failed = {} } = await reviewHead({ run, ...seen, repo: t.repo, images: t.config.images, issues, owner: OWNER, file, reviewers, allowed: second, quotas });
      // Before the quick check and the merge, which can take 20 minutes. "finally" covers the ways out above this.
      try { await raise(); } catch (e) { log({ ...at, result: 'error', reason: `could not raise a private finding: ${firstLine(e)}` }); }
      if (partial) refuse('part of the change cannot be reviewed (binary, omitted or too long): the owner merges');
      const judge = at => checkReviews(t, at, reviewDir, failed, { allowed: allowed(at), quotas,
        claudeAlone: linked => !highImpact(run, t.repo, at.pr, at.listed, linked) });
      await judge(seen);
      check({ url: `https://github.com/${t.repo}.git`, head: seen.head, develop: seen.develop, commands: t.config.check });
      const tested = seen;
      seen = inspect(run, t); // labels, reviews, CI and develop can all change while the check runs
      if (!seen.merged && (seen.head !== tested.head || seen.develop !== tested.develop))
        refuse('the PR or develop moved while being checked; run it again');
      if (!seen.merged) await judge(seen);
      if (seen.head !== tested.head) unchecked = tested.head;
    }
    at.head = seen.head;
    if (unchecked) outcome = { result: 'unknown', reason: `merged by someone else at ${seen.head}, not the checked ${unchecked}` };
    else if (seen.merged) outcome = { result: 'merged', reason: 'it was already merged; nothing was sent' };
    else {
      const broken = developFailures(run, t.repo);
      if (broken.length && !fixesUrgent(run, t) && !provesFix(run, t.repo, seen.pr, seen.head, broken))
        refuse('develop is broken: only a PR whose CI passes what failed there, or the fix for an urgent bug, merges until it is green');
      if (!stillWanted()) refuse('paused, stopped or turned off while it was being checked');
      log({ ...at, result: 'merging', reason: `all checks passed on develop ${seen.develop}` });
      outcome = await mergeOnce(run, t, seen.head, wait);
    }
  } catch (e) {
    outcome = { result: 'refused', reason: e instanceof Refused ? e.message : `could not check: ${firstLine(e)}` };
    if (e instanceof StaleCi) outcome.staleCiHead = e.head;
    if (e instanceof Refused && e.fix) Object.assign(outcome, { fix: true, findings: e.findings });
  } finally {
    // First: posting can stall, and the owner is told at once.
    try { await raise?.(); } catch (e) { log({ ...at, result: 'error', reason: `could not raise a private finding: ${firstLine(e)}` }); }
    if (outcome?.result === 'refused') try { post?.(); } catch (e) { log({ ...at, result: 'error', reason: `could not post the reviews: ${firstLine(e)}` }); }
    held?.close();
  }
  const { findings, ...logged } = outcome;
  log({ ...at, ...logged });
  return outcome;
}

// ---- queue status ----

const STATE_DIR = path.join(os.homedir(), '.claude', 'queue');
const SCRIPT_PORT = 47610; // one script at a time
const HOLD_LABELS = [...OWNER_LABELS, 'blocked', 'decision'];
const BUSY_LABELS = ['agent:developing', 'agent:reviewing'];
const MARK = '<!-- queue-status -->';

// A missing file means the defaults. A damaged one means nothing starts.
function readJson(file, defaults) {
  let value = {};
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') refuse(`cannot read ${file}: ${firstLine(e)}`); }
  const kind = v => Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
  if (kind(value) !== 'object') refuse(`${file} is damaged`);
  for (const [key, fallback] of Object.entries(defaults))
    if (key in value && kind(value[key]) !== kind(fallback)) refuse(`${file} is damaged: ${key}`);
  return { ...defaults, ...value };
}

// Keys are like "party-games#143". held: why. handoff: the approval time the issue was taken with. fixed: PRs that had their fix round.
const readState = dir => {
  const state = readJson(path.join(dir, 'state.json'), { fixed: [], held: {}, taken: [], handoff: {}, lastRepo: '', workers: {}, paused: false, pausedRepos: [], streak: [], outbox: [] });
  if (state.pausedRepos.some(name => typeof name !== 'string')) refuse('state.json is damaged: pausedRepos');
  state.pausedRepos = state.pausedRepos.filter(name => Object.hasOwn(REPOS, name));
  return state;
};
const readSettings = dir => {
  const s = readJson(path.join(dir, 'settings.json'), { max_workers: 2, permissions: {}, focus: '', five_hour_stop: 80, weekly_limit: 90 });
  const valid = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;
  if ((s.focus && !Object.hasOwn(REPOS, s.focus)) || !valid(s.five_hour_stop, 80) || !valid(s.weekly_limit, 90)
      || (s.weekly_stop !== undefined && (!s.weekly_stop || typeof s.weekly_stop !== 'object' || Array.isArray(s.weekly_stop)
        || !Number.isInteger(s.weekly_stop.percent) || s.weekly_stop.percent < 90 || s.weekly_stop.percent > 100
        || !Number.isFinite(s.weekly_stop.resets_at) || s.weekly_stop.resets_at <= 0))
      || (s.app !== undefined && typeof s.app !== 'boolean')) refuse('settings.json is damaged: queue controls');
  return s;
};

// The numbers of the list under "## <heading>". An unreadable line invalidates the whole list.
// Anything that looks like a list or table line counts, so a mistyped one cannot drop out and activate a later release.
function listed(body, heading, where) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === `## ${heading}`);
  if (start < 0) refuse(`${where} has no "## ${heading}" list`);
  const numbers = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    if (!/^\s*(?:[-*+]\s|[*_~]*\d+[.)]|\|)|^\W*(?:\d+\W*)?#\d/.test(line)) continue;
    const match = line.match(/^\s*\d+\.\s+#(\d+)\b/);
    if (!match) refuse(`${where}: cannot read the list line "${line.trim()}"`);
    numbers.push(Number(match[1]));
  }
  return [...new Set(numbers)];
}

const RENAMES = 'renames:timelineItems(last:1,itemTypes:[RENAMED_TITLE_EVENT]){nodes{... on RenamedTitleEvent{createdAt}}}';
const LABELS = 'labels(first:50){pageInfo{hasNextPage} nodes{name}}';
const LINKED_PRS = 'closedByPullRequestsReferences(first:20,includeClosedPrs:true)';
const STACK_BLOCKER = `state ${LABELS} ${LINKED_PRS}{pageInfo{hasNextPage} nodes{number state repository{nameWithOwner}
  author{login __typename} isDraft isCrossRepository baseRefName headRefName}}`;
const ISSUE = `number title state stateReason lastEditedAt
  ${LABELS} assignees(first:10){pageInfo{hasNextPage} nodes{login}} subIssues{totalCount}
  blockedBy(first:50){pageInfo{hasNextPage} nodes{number state stateReason repository{name nameWithOwner}}}
  ${LINKED_PRS}{pageInfo{hasNextPage} nodes{number state repository{nameWithOwner}}}
  timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name updatedAt}}}}
  ${RENAMES}`;
const ROADMAP = 'number title state body author{login} lastEditedAt editor{login} closed:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{login}}}}';
const PAGED = ['labels', 'assignees', 'blockedBy', 'closedByPullRequestsReferences'];

function query(run, name, fields) {
  const answer = JSON.parse(run('api', 'graphql', '-f', `query={repository(owner:"${OWNER}",name:"${name}"){${fields}}}`));
  if (answer.errors || !answer.data?.repository) refuse(`GitHub could not answer for ${name}`);
  return answer.data.repository;
}

function issues(run, name, numbers, fields) {
  if (!numbers.length) return [];
  const found = query(run, name, numbers.map(n => `i${n}: issue(number:${n}){${fields}}`).join(' '));
  return numbers.map(n => found[`i${n}`] || refuse(`cannot read ${name}#${n}`));
}

// The repos are public and others can push to them, so a roadmap only counts while the owner wrote its text.
function trusted(issue, where) {
  // An edited text with no editor was edited by an account since deleted.
  if (issue.author?.login !== OWNER || ((issue.lastEditedAt || issue.editor) && issue.editor?.login !== OWNER)) refuse(`${where} was not written by ${OWNER}`);
  return issue;
}

// One repo's active release (the first open one).
function readRelease(run, name) {
  const main = `${name}#${REPOS[name].roadmap}`;
  const [roadmap] = issues(run, name, [REPOS[name].roadmap], ROADMAP);
  const releases = issues(run, name, listed(trusted(roadmap, main).body, 'Releases', main), ROADMAP);
  const open = releases.find(r => r.state === 'OPEN');
  // The repos have others with write access, and a release they close must not start the next one.
  for (const r of releases.slice(0, open ? releases.indexOf(open) : releases.length))
    if (r.closed?.nodes[0]?.actor?.login !== OWNER) refuse(`${name}#${r.number} was not closed by ${OWNER}`);
  return open ? { number: open.number, title: open.title,
    list: listed(trusted(open, `${name}#${open.number}`).body, 'Up next', `${name}#${open.number}`) } : null;
}

// Every issue that could run or is listed in the active release.
function readRepo(run, name, state, release = readRelease(run, name)) {
  const ready = query(run, name, 'issues(first:100,states:OPEN,labels:["agent:ready"]){totalCount nodes{number}}').issues;
  if (ready.totalCount > ready.nodes.length) refuse(`${name} has more than 100 issues labelled agent:ready`);
  const handed = Object.keys(state.handoff).filter(k => k.startsWith(`${name}#`)).map(k => Number(k.split('#')[1]));
  const numbers = new Set([...(release?.list || []), ...ready.nodes.map(i => i.number), ...handed]);
  const found = issues(run, name, [...numbers], ISSUE);
  for (const issue of found) {
    const cut = PAGED.find(field => issue[field].pageInfo?.hasNextPage);
    if (cut) refuse(`GitHub did not list all of ${cut} for ${name}#${issue.number}`);
  }
  const blockers = found.map(i => stackCandidate(i.blockedBy.nodes.filter(b => b.state === 'OPEN'), name, state)).filter(Boolean);
  if (blockers.length) {
    const numbers = [...new Set(blockers.map(b => b.number))];
    const details = issues(run, name, numbers, STACK_BLOCKER);
    const byNumber = new Map(numbers.map((n, i) => [n, details[i]]));
    for (const blocker of blockers) blocker.details = byNumber.get(blocker.number);
  }
  return { name, release, issues: found };
}

// When the owner's account last added this label, if it is still on. Anyone else's label is ignored.
// An event shows the label's current name, and anyone with write access can rename a label, so a label
// changed after it was added does not count.
function ownerLabelled(issue, name) {
  if (!issue.labels.nodes.some(l => l.name === name)) return null;
  const last = issue.timelineItems.nodes.filter(e => e.label?.name === name).pop();
  const unchanged = last && Date.parse(last.label.updatedAt) <= Date.parse(last.createdAt);
  return unchanged && last.actor?.login === OWNER ? last.createdAt : null;
}

// Whether the title or body changed at or after the approval. An approval time that cannot be read counts as changed.
function editedSince(issue, approved) {
  if (Number.isNaN(Date.parse(approved))) return true;
  return [issue.lastEditedAt, ...issue.renames.nodes.map(e => e.createdAt)].some(t => t && Date.parse(t) >= Date.parse(approved));
}

// Posted by the owner's account and never changed: others with write access can edit a comment.
const ownUnedited = c => c.user?.login === OWNER && c.updated_at === c.created_at;

// All a worker is told about its issue: the text the owner approved and the owner's own comments. A worker may post
// with the owner's login, so whatever was posted during one of the issue's `runs` ([start, end] each) is not taken as the owner's:
// a worker can leave out the marker, but not choose the time. `left` holds those without a marker, to tell the owner.
// shortcut: this also leaves out what the owner posts during a run, until every worker posts as the bot.
function approvedIssue(run, name, number, approved, runs = []) {
  const [issue] = issues(run, name, [number], `title body lastEditedAt ${RENAMES}`);
  if (editedSince(issue, approved)) refuse('text changed after approval: read it, then remove and add agent:ready');
  const comments = pages(run, `repos/${OWNER}/${name}/issues/${number}/comments?per_page=100`).flat()
    .filter(c => ownUnedited(c) && !/^<!-- queue-(done|handoff|status)\b/.test(c.body));
  // A minute more at the end: GitHub's clock is not this one's.
  const during = c => runs.some(([from, to]) => Date.parse(c.created_at) >= Date.parse(from) - 1000 && Date.parse(c.created_at) <= Date.parse(to) + 60000);
  return { title: issue.title, body: issue.body || '', comments: comments.filter(c => !during(c)), left: comments.filter(during) };
}

// The owner approved a finished issue again after its worker had ended: one more automatic run. The new run's record
// has no `ended` yet and its own end is later than this approval, so one approval never starts two. A worker posts with
// the owner's login, so an approval from while it ran does not count.
const reapproved = (w, approved) => Boolean(w?.finished && !w.failed && !w.stopped && approved !== w.approved && Date.parse(approved) > Date.parse(w.ended));

function stackCandidate(open, repo, state) {
  if (open.length !== 1 || !Object.hasOwn(PREFIX, repo)) return;
  const [blocker] = open;
  const w = state.workers?.[`${repo}#${blocker.number}`];
  if (blocker.repository.nameWithOwner === `${OWNER}/${repo}` && w?.finished === true && !w.failed && !w.stopped && !w.reportedBlocked) return blocker;
}

function stackedBase(open, repo, state) {
  const blocker = stackCandidate(open, repo, state);
  if (blocker?.details?.state !== 'OPEN') return;
  const { labels, closedByPullRequestsReferences: links } = blocker.details;
  if (labels.pageInfo?.hasNextPage || labels.nodes.some(l => HOLD_LABELS.includes(l.name)) || links.pageInfo?.hasNextPage) return;
  const prs = links.nodes.filter(p => p.state === 'OPEN');
  const [pr] = prs;
  if (prs.length !== 1 || pr.repository.nameWithOwner !== `${OWNER}/${repo}` || pr.isCrossRepository !== false || pr.isDraft !== false
      || (pr.author?.login !== OWNER && !isBot(pr.author)) || pr.baseRefName !== 'develop'
      || !new RegExp(`^${PREFIX[repo]}-${blocker.number}(-[A-Za-z0-9._-]+)?$`).test(pr.headRefName)) return;
  return { blocker: blocker.number, pr: pr.number, branch: pr.headRefName };
}

// Why an issue does not run, or { urgent, handoff } if it does.
function judge(issue, key, inRelease, state) {
  const no = (status, why) => ({ status, why });
  const labels = issue.labels.nodes.map(l => l.name);
  // Only completed work counts as done; old closed issues have no reason.
  const dropped = i => Boolean(i.stateReason) && i.stateReason !== 'COMPLETED';
  if (issue.state !== 'OPEN') return no(dropped(issue) ? 'Cancelled' : 'Merged', 'closed');
  if (issue.subIssues.totalCount || labels.includes('umbrella')) return no('Umbrella', 'umbrella issue: its sub-issues run, not this');
  if (state.taken.includes(key)) return no('Taken', 'taken by you');
  if (Object.hasOwn(state.held, key)) return no('Held', `held: ${state.held[key]}`);
  if (state.workers?.[key]?.failed) return no('Held', `held: ${state.workers[key].overtime ? 'it ran over 2 hours' : 'its worker failed twice'} (queue retry ${key})`);
  const busy = labels.find(l => BUSY_LABELS.includes(l));
  const waiting = labels.find(l => HOLD_LABELS.includes(l));
  // state.handoff holds the owner's approval time the issue was taken with. It only counts while a worker's
  // status label is still on, so removing the labels stops the issue.
  const handoff = Object.hasOwn(state.handoff, key) ? state.handoff[key] : null;
  if (handoff !== null && Number.isNaN(Date.parse(handoff))) refuse(`state.json is damaged: handoff ${key}`);
  const handed = busy ? handoff : null;
  const approved = ownerLabelled(issue, 'agent:ready') || handed;
  const w = state.workers?.[key];
  const again = reapproved(w, approved);
  if (waiting) return no('Waiting for you', `labelled ${waiting}`);
  const pr = issue.closedByPullRequestsReferences.nodes.find(p => p.state === 'OPEN');
  if (busy && !handed && (!again || pr) && w?.reportedBlocked) return no('Waiting for you', 'its worker reported blocked: answer on the issue, then queue start it');
  if (pr && !handed && (!busy || w?.finished)) return no('Reviewing', `has an open PR #${pr.number}`);
  if (!handed && busy && !again) return no(busy === 'agent:reviewing' ? 'Reviewing' : 'Developing', `already labelled ${busy}`);
  if (!approved) return no('Not approved', labels.includes('agent:ready') ? `agent:ready was not added by ${OWNER}, or the label changed since: remove and add it again` : 'needs agent:ready');
  // The timer skips these; state.starting is the one the owner named in "queue start".
  if (state.starting !== key && !handed && !again && (w?.finished || w?.stopped))
    return no('Held', `agent:ready is on, but its worker ${w.stopped ? 'was stopped' : 'finished'}: ${!w.stopped && w.ended ? 'remove and add the label, or ' : ''}"queue start ${key}" runs it again`);
  const urgent = Boolean(ownerLabelled(issue, 'bug') && ownerLabelled(issue, 'urgent'));
  if (!inRelease && !urgent) return no('Ready', 'not in the active release, and not an urgent bug');
  if (editedSince(issue, approved)) return no('Held', 'text changed after approval: read it, then remove and add agent:ready');
  const blockers = issue.blockedBy.nodes;
  const named = b => `${b.repository.name}#${b.number}`;
  const stopped = blockers.find(b => b.state !== 'OPEN' && dropped(b));
  if (stopped) return no('Held', `its blocker ${named(stopped)} was closed as ${stopped.stateReason.toLowerCase().replace('_', ' ')}`);
  const open = blockers.filter(b => b.state === 'OPEN');
  const stack = stackedBase(open, key.split('#')[0], state);
  if (open.length && !stack) return no('Blocked', `blocked by ${open.map(named).join(', ')}`);
  const other = issue.assignees.nodes.find(a => a.login !== OWNER);
  if (other) return no('Taken', `assigned to ${other.login}`);
  return { status: 'Ready', urgent, high: urgent || Boolean(ownerLabelled(issue, 'priority: high')), geminiBest: labels.includes('gemini-best'), handoff: handed, approved, ...(stack && { stack }) };
}

// One from each list in turn.
const alternate = lists => Array.from({ length: Math.max(0, ...lists.map(l => l.length)) }, (_, i) => lists.map(l => l[i]))
  .flat().filter(Boolean);

// The order: urgent bugs, then handed-off issues, then each release's list, taking turns between repos.
function plan(repos, state, settings = {}) {
  const judged = repos.map(({ name, release, issues }) => {
    const list = release?.list || [];
    const at = n => list.includes(n) ? list.indexOf(n) : list.length + n;
    return [...issues].sort((a, b) => at(a.number) - at(b.number)).map(issue => {
      const key = `${name}#${issue.number}`;
      const result = judge(issue, key, list.includes(issue.number), state);
      if (!result.why && state.pausedRepos?.includes(name)) Object.assign(result, { status: 'Paused', why: 'repo paused' });
      return { key, repo: name, number: issue.number, title: issue.title, listed: list.includes(issue.number), ...result };
    });
  });
  // The repo that started last goes second.
  const turns = [...judged].sort((a, b) => Number(a[0]?.repo === state.lastRepo) - Number(b[0]?.repo === state.lastRepo));
  const runnable = turns.map(l => l.filter(i => !i.why));
  const urgent = alternate(runnable.map(l => l.filter(i => i.urgent)));
  const handed = runnable.flat().filter(i => !i.urgent && i.handoff).sort((a, b) => Date.parse(a.handoff) - Date.parse(b.handoff));
  const release = alternate(runnable.map(l => l.filter(i => !i.urgent && !i.handoff)));
  return {
    next: [...urgent.map(i => ({ ...i, why: 'urgent bug' })), ...handed.map(i => ({ ...i, why: 'handed off' })),
      ...release.map(i => ({ ...i, why: 'next in the active release' }))].sort((a, b) => Number(b.repo === settings.focus) - Number(a.repo === settings.focus)),
    skipped: judged.flat().filter(i => i.why && i.why !== 'closed'),
    judged: judged.flat(),
  };
}

// Titles come from public repos: no control characters in the terminal.
const clean = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function report(repos, { next, skipped }, settings, state, usage) {
  const line = (i, n) => `  ${n}${i.key}  ${clean(i.why)}  | ${clean(i.title)}`;
  return [
    ...repos.map(r => r.release ? `${r.name}: active release #${r.release.number} ${clean(r.release.title)}` : `${r.name}: no open release`),
    `Focus: ${settings.focus || 'none'}; paused repos: ${state.pausedRepos.join(', ') || 'none'}`,
    `Limits: 5-hour ${settings.five_hour_stop}%; weekly ${usage ? require('./workers').weekStop(usage.seven_day, settings) : settings.weekly_limit}%${!usage && settings.weekly_stop ? ' (temporary override depends on usage reset)' : ''}`,
    '',
    next.length ? `Would run, in this order, ${settings.max_workers} at a time (nothing is started):` : 'Nothing would run.',
    ...next.map((i, n) => line(i, `${n + 1}. `)),
    ...(skipped.length ? ['', 'Not running:', ...skipped.map(i => line(i, ''))] : []),
  ].join('\n');
}

// The table on a release issue. No titles or free text: the repos are public.
function commentBody(repo, judged, time) {
  const rows = repo.release.list.map((number, n) => {
    const issue = repo.issues.find(i => i.number === number);
    const i = judged.find(j => j.repo === repo.name && j.number === number);
    const prs = issue.closedByPullRequestsReferences.nodes.filter(p => p.state !== 'CLOSED').map(p => `#${p.number}`);
    const note = !i.why || i.why === 'closed' || i.status === 'Held' ? '' : i.why;
    return `| ${n + 1} | #${number} | ${i.status} | ${prs.join(' ')} | ${note} |`;
  });
  return [MARK, '| # | Issue | Status | PR | Note |', '| - | - | - | - | - |', ...rows, '', `Updated ${time}.`, '',
    '🤖 Written by the queue script, automated, not read by a human'].join('\n');
}

// Creates or edits the queue's own comment only. The roadmap's text is never touched.
function writeComment(run, name, number, body) {
  const repo = `${OWNER}/${name}`;
  const own = pages(run, `repos/${repo}/issues/${number}/comments?per_page=100`).flat()
    .find(c => c.user?.login === OWNER && c.body?.startsWith(MARK));
  if (own) run('api', `repos/${repo}/issues/comments/${own.id}`, '-X', 'PATCH', '-f', `body=${body}`);
  else run('api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`);
}

// A handed-off issue runs again although it is labelled as being developed. Sets that up, and returns the keys.
function resume(state, readable = () => true) {
  const keys = Object.keys(state.workers).filter(k => readable(k) && state.workers[k].handedOff && !state.workers[k].stopped && !state.workers[k].parked
    && !state.workers[k].failed && !state.taken.includes(k));
  for (const k of keys) state.handoff[k] = state.workers[k].approved;
  return keys;
}

// { ok, text }. Any failed read means nothing would run: never a partial plan.
async function status({ comment = false } = {}, deps = {}) {
  const { login, log, dir } = { ...DEPS, dir: STATE_DIR, ...deps };
  let held;
  try {
    if (comment) held = await lock(SCRIPT_PORT, 'another queue script is running');
    const settings = readSettings(dir), state = readState(dir);
    const run = login();
    const me = api(run, 'user').login;
    if (me !== OWNER) refuse(`the limited login belongs to ${me}, not ${OWNER}`);
    resume(state); // in memory only: status saves no state
    const repos = Object.keys(REPOS).map(name => readRepo(run, name, state));
    const result = plan(repos, state, settings);
    const time = new Date().toISOString();
    if (comment) for (const r of repos) if (r.release) writeComment(run, r.name, r.release.number, commentBody(r, result.judged, time));
    log({ command: 'status', next: result.next.map(i => i.key), skipped: Object.fromEntries(result.skipped.map(i => [i.key, i.why])) });
    return { ok: true, text: report(repos, result, settings, state, (deps.usage || require('./workers').claudeUsage)()) };
  } catch (e) {
    const reason = e instanceof Refused ? e.message : `could not check: ${firstLine(e)}`;
    log({ command: 'status', result: 'refused', reason });
    return { ok: false, text: `nothing would start: ${reason}` };
  } finally {
    held?.close();
  }
}

module.exports = { reapproved, approvedIssue, ownUnedited, developFailures, ownerLabelled, OWNER, PREFIX, OWNER_LABELS, HOLD_LABELS, STATE_DIR, SCRIPT_PORT, DEPS, api, refuse, firstLine, readState, readSettings, readRelease, readRepo, status, plan, resume, geminiQuota, listed, pages, commentBody, REPOS, Refused, target, limitedLogin, ghEnv, globs, inspect, checkCi, checkResults, checkReviews, checkFiles, quickCheck, mergeOnce, lock, writeLog, merge };

// The worker commands, or null if this is not one.
function workers(command, args) {
  const w = require('./workers'); // needs this module's exports, so loaded here
  const [spec] = args;
  if (command === 'start' && args.length <= 1) return w.start(spec);
  if (command === 'undo' && args.length === 1) return w.undo(spec);
  if (command === 'add' && args.length === 1) return w.add(spec);
  if ((command === 'logs' && args.length <= 1 && /^([\w.-]+(#\d+)?)?$/.test(spec ?? '')) || (command === 'stats' && args.length <= 1 && /^[1-9]\d*$/.test(spec ?? '7'))) {
    const report = require('./report'); // reads the log only, so no lock
    const lines = command === 'logs' ? report.logs(STATE_DIR, { repo: spec }) : report.stats(STATE_DIR, { days: Number(spec ?? 7) });
    return Promise.resolve({ ok: true, text: lines.join('\n') });
  }
  if (command === 'together' && args.length === 1) return require('./together').together(spec);
  if (command === 'waiting' && !args.length) return require('./waiting').waiting();
  if (command === 'tick' && !args.length) return w.start(undefined, { auto: true }).then(done => {
    // Its own process group, so launchd does not stop it when the tick ends.
    require('child_process').spawn(process.execPath, [__filename, 'automerge'], { detached: true, stdio: 'ignore' }).unref();
    return done;
  });
  if (command === 'automerge' && !args.length) return require('./automerge').automerge().then(lines => ({ ok: true, text: lines.join('\n') }));
  if (command === 'retry' && spec && (args.length === 1 || (args.length === 2 && args[1] === '--fresh'))) return w.start(spec, {}, { retry: true, fresh: args.length === 2 });
  if (command === 'stop' && args.length <= 1) return w.stop(spec);
  if (command === 'handoff' && args.length <= 1) return w.handoff(spec);
  if ((command === 'pause' || command === 'resume') && args.length <= 1) return w.pause(command === 'pause', undefined, spec);
  if (command === 'take' && args.length === 1) return w.take(spec);
  if (command === 'file' && spec && (args.length === 1 || (args.length === 2 && /^[1-9]\d*$/.test(args[1])))) return w.file(spec, args[1]);
  if (command === 'set') return w.set(args);
  if (command !== 'worker' || args.length !== 1) return null;
  try { return Promise.resolve({ ok: true, code: w.worker(spec) }); }
  catch (e) { return Promise.resolve({ ok: false, text: firstLine(e) }); }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  const [spec, ...extra] = args;
  const work = workers(command, args);
  if (work) {
    work.then(({ ok, text, code }) => {
      if (text) console.log(text);
      process.exitCode = code ?? (ok ? 0 : 1);
    });
  } else if (command === 'status' && [undefined, '--comment'].includes(spec) && !extra.length) {
    status({ comment: spec === '--comment' }).then(({ ok, text }) => {
      console.log(text);
      process.exitCode = ok ? 0 : 1;
    });
  } else if (command !== 'merge' || !spec || extra.length) {
    console.error(['usage: queue merge <repo>#<number>', 'queue status [--comment]', 'queue together <repo>', 'queue waiting', 'queue start|stop|handoff [<repo>#<number>]', 'queue tick (the background job: what "queue start" does, plus watching the workers)', 'queue pause|resume [<repo>]', 'queue logs [<repo>[#<n>]]', 'queue stats [days]', 'queue undo <repo>#<pr>', 'queue add <path>', 'queue retry <repo>#<n> [--fresh]',
      'queue take <repo>#<number>', 'queue file <repo>#<number> [<n>]', 'queue automerge (queue merge for finished workers; the timer runs it)', 'queue set max_workers 1|2|3|4', 'queue set focus <repo>|none', 'queue set five_hour_stop 1..80', 'queue set weekly_stop 1..90', 'queue set <repo> automerge on|off', 'queue set <repo> permissions auto|skip', 'queue set weekly_stop 90..100 --until-reset'].join('\n       '));
    process.exit(1);
  } else {
    merge(spec).then(({ result, reason }) => {
      console.log(`${spec}: ${result}: ${reason}`);
      process.exitCode = { merged: 0, refused: 1, unknown: 2 }[result];
    }, e => {
      console.error(`${spec}: unknown: ${firstLine(e)}. Look at the PR before trying again.`);
      process.exitCode = 2;
    });
  }
}
