// node claude/queue/tidy.test.js
require('./test-home');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const q = require('./queue');
const w = require('./workers');

const OWNER = q.OWNER;
const REPO = 'party-games';
const T1 = '2026-12-01T10:00:00Z';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function withDir(fn) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-tidy-test-'));
  const dir = fs.realpathSync(made);
  try { return await fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Sets up a local bare origin with develop, a main checkout, and optionally a PR commit on refs/pull/<pr>/head.
function setupRepo(repos, repo = REPO) {
  const origin = path.join(repos, `${repo}-origin.git`);
  const checkout = path.join(repos, repo);
  fs.mkdirSync(origin, { recursive: true });
  git(origin, 'init', '--bare', '-q');
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/develop');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'clone', '-q', origin, checkout]);
  git(checkout, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(checkout, '.gitignore'), 'bin/\n*.db\n');
  fs.writeFileSync(path.join(checkout, 'README.md'), 'init\n');
  git(checkout, 'add', '.gitignore', 'README.md');
  git(checkout, 'commit', '-qm', 'init');
  git(checkout, 'push', '-qu', 'origin', 'develop');
  return { origin, checkout };
}

// Creates queue-<num> on <branch> with a commit pushed to refs/pull/<pr>/head (and remote branch deleted).
function makeMergedWorktree({ repos, checkout, origin }, num, { pr = num + 100, branch = `feat/${num}`, repo = REPO, mergeIntoDevelop = false } = {}) {
  const wt = path.join(repos, `${repo}-wt`, `queue-${num}`);
  git(checkout, 'worktree', 'add', '-qb', branch, wt, 'origin/develop');
  fs.writeFileSync(path.join(wt, `f${num}.txt`), `work ${num}\n`);
  git(wt, 'add', `f${num}.txt`);
  git(wt, 'commit', '-qm', `work ${num}`);
  const headOid = git(wt, 'rev-parse', 'HEAD');
  git(wt, 'push', '-q', 'origin', `HEAD:refs/pull/${pr}/head`);
  if (mergeIntoDevelop) {
    git(checkout, 'merge', '--no-ff', '-qm', `Merge #${pr}`, headOid);
    git(checkout, 'push', '-q', 'origin', 'develop');
  }
  // Ensure no remote feature branch exists (auto-deleted on merge).
  const refs = git(origin, 'for-each-ref', '--format=%(refname)');
  assert.ok(!refs.includes(`refs/heads/${branch}`), 'remote branch must not exist');
  return { wt, headOid, branch, pr };
}

function fakeGh(issues) {
  const calls = [];
  const deleted = [];
  const run = (...args) => {
    calls.push(args);
    const [cmd, ...rest] = args;
    if (cmd === 'api' && rest[0] === 'graphql') {
      const query = rest[2].replace(/^query=/, '');
      const m = query.match(/repository\(owner:\s*"([^"]+)",\s*name:\s*"([^"]+)"\).*issue\(number:\s*(\d+)\)/s);
      assert.ok(m, `unexpected graphql query: ${query}`);
      const [, owner, repo, num] = m;
      assert.strictEqual(owner, OWNER);
      const data = issues[`${repo}#${num}`] ?? null;
      return JSON.stringify({ data: { repository: { issue: data } } });
    }
    if (cmd === 'api' && rest[0] === '-X' && rest[1] === 'DELETE') {
      const url = rest[2];
      const lm = url.match(/^repos\/Haiethan1\/([^/]+)\/issues\/(\d+)\/labels\/(.+)$/);
      assert.ok(lm, `unexpected DELETE url: ${url}`);
      deleted.push(`${lm[1]}#${lm[2]}:${lm[3]}`);
      return '';
    }
    throw new Error(`unexpected gh args: ${JSON.stringify(args)}`);
  };
  return { run, calls, deleted };
}

const makeIssueData = ({
  state = 'CLOSED',
  stateReason = 'COMPLETED',
  labels = ['agent:ready', 'agent:developing', 'agent:reviewing'],
  prs = [],
} = {}) => ({
  state,
  stateReason,
  labels: { nodes: labels.map(name => ({ name })) },
  closedByPullRequestsReferences: { nodes: prs },
});

const hasBranch = (checkout, name) => {
  try { git(checkout, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`); return true; }
  catch { return false; }
};

async function main() {
  // 1. Merged with remote branch deleted -> folder, branch and busy labels removed; agent:ready left; record kept.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 11, { mergeIntoDevelop: true });
    // Ignored bin/ build output must not block removal.
    fs.mkdirSync(path.join(wt, 'bin'));
    fs.writeFileSync(path.join(wt, 'bin', 'out.js'), 'built');
    // Unrelated worktree and -old- folder must be left untouched.
    const otherWt = path.join(repos, `${REPO}-wt`, 'mine');
    const oldWt = path.join(repos, `${REPO}-wt`, 'queue-11-old-1');
    git(setup.checkout, 'worktree', 'add', '-q', '--detach', otherWt, 'origin/develop');
    git(setup.checkout, 'worktree', 'add', '-q', '--detach', oldWt, 'origin/develop');

    const key = `${REPO}#11`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-11', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const logs = [], tells = [];
    let saves = 0;
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: e => logs.push(e) }, () => { saves++; }, t => tells.push(t));

    assert.strictEqual(fs.existsSync(wt), false, `worktree should be removed: ${lines.join('\n')}`);
    assert.strictEqual(hasBranch(setup.checkout, branch), false, 'merged branch should be deleted');
    assert.ok(fs.existsSync(otherWt), 'non-queue worktree must remain');
    assert.ok(fs.existsSync(oldWt), '-old- worktree must remain');
    assert.deepStrictEqual(gh.deleted, [`${REPO}#11:agent%3Adeveloping`, `${REPO}#11:agent%3Areviewing`]);
    assert.ok(state.workers[key], 'record must never be deleted');
    assert.strictEqual(state.workers[key].finished, true);
    assert.strictEqual(state.workers[key].cleaned, true);
    assert.ok(saves > 0, 'save() must be called');
    assert.ok(logs.length > 0, 'log() must be called');
    assert.strictEqual(tells.length, 0, 'no kept-folder tell on clean removal');

    // Second run does nothing and makes no GitHub calls.
    const beforeCalls = gh.calls.length;
    const again = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: e => logs.push(e) }, () => {}, t => tells.push(t));
    assert.deepStrictEqual(again, []);
    assert.strictEqual(gh.calls.length, beforeCalls, 'no candidates = no GitHub calls');
  });

  // 2. Modified file -> kept and listed, label still removed; tell() once until reason changes.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 12);
    fs.writeFileSync(path.join(wt, 'README.md'), 'dirty\n');

    const key = `${REPO}#12`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-12', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const tells = [];
    const lines1 = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, t => tells.push(t));
    assert.strictEqual(fs.existsSync(wt), true, 'dirty worktree must be kept');
    assert.strictEqual(hasBranch(setup.checkout, branch), true, 'branch must be kept when worktree is kept');
    assert.deepStrictEqual(gh.deleted, [`${REPO}#12:agent%3Adeveloping`]);
    assert.strictEqual(state.workers[key].finished, true);
    assert.ok(!state.workers[key].cleaned, 'cleaned must stay falsy when kept');
    assert.ok(lines1.some(l => l.includes(wt)), `expected path in output: ${lines1.join('\n')}`);
    assert.strictEqual(tells.length, 1, 'tell() called once for newly kept folder');

    const lines2 = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, t => tells.push(t));
    assert.ok(lines2.some(l => l.includes(wt)), 'kept folder listed every run');
    assert.strictEqual(tells.length, 1, 'tell() not repeated when reason unchanged');
  });

  // 3. Untracked file -> kept and listed, label still removed.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 13);
    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'keep me\n');

    const key = `${REPO}#13`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-13', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:reviewing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'untracked file worktree must be kept');
    assert.deepStrictEqual(gh.deleted, [`${REPO}#13:agent%3Areviewing`]);
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => l.includes(wt)), lines.join('\n'));
  });

  // 4. Extra local commit (unpushed) -> kept and listed, label still removed.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 14);
    fs.writeFileSync(path.join(wt, 'extra.txt'), 'unpushed\n');
    git(wt, 'add', 'extra.txt');
    git(wt, 'commit', '-qm', 'extra unpushed commit');

    const key = `${REPO}#14`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-14', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with unpushed commit must be kept');
    assert.deepStrictEqual(gh.deleted, [`${REPO}#14:agent%3Adeveloping`]);
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => l.includes(wt) && /unpushed/i.test(l)), lines.join('\n'));
  });

  // 5. Hidden change (assume-unchanged) -> kept and listed, label still removed.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 15);
    git(wt, 'update-index', '--assume-unchanged', 'README.md');

    const key = `${REPO}#15`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-15', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with hidden change must be kept');
    assert.deepStrictEqual(gh.deleted, [`${REPO}#15:agent%3Adeveloping`]);
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => l.includes(wt)), lines.join('\n'));
  });

  // 6. Stopped-only record (without w.finished) -> cleaned.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 16);

    const key = `${REPO}#16`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-16', started: T1, stopped: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), false, lines.join('\n'));
    assert.strictEqual(hasBranch(setup.checkout, branch), false);
    assert.strictEqual(state.workers[key].finished, true);
    assert.strictEqual(state.workers[key].cleaned, true);
  });

  // 7. Issue closed without merge, with open PR, NOT_PLANNED, live worker, taken -> all untouched.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const wt17 = makeMergedWorktree({ repos, ...setup }, 17); // NOT_PLANNED
    const wt18 = makeMergedWorktree({ repos, ...setup }, 18); // COMPLETED, no merged PR
    const wt19 = makeMergedWorktree({ repos, ...setup }, 19); // COMPLETED, merged + open PR
    const wt20 = makeMergedWorktree({ repos, ...setup }, 20); // live worker
    const wt21 = makeMergedWorktree({ repos, ...setup }, 21); // taken

    const state = {
      taken: [`${REPO}#21`],
      workers: {
        [`${REPO}#17`]: { name: 'q-party-games-17', started: T1, finished: true },
        [`${REPO}#18`]: { name: 'q-party-games-18', started: T1, finished: true },
        [`${REPO}#19`]: { name: 'q-party-games-19', started: T1, finished: true },
        [`${REPO}#20`]: { name: 'q-party-games-20', started: T1, finished: true },
        [`${REPO}#21`]: { name: 'q-party-games-21', started: T1, finished: true },
      },
    };
    const gh = fakeGh({
      [`${REPO}#17`]: makeIssueData({ stateReason: 'NOT_PLANNED', prs: [{ number: wt17.pr, state: 'MERGED', headRefName: wt17.branch, headRefOid: wt17.headOid }] }),
      [`${REPO}#18`]: makeIssueData({ prs: [{ number: wt18.pr, state: 'CLOSED', headRefName: wt18.branch, headRefOid: wt18.headOid }] }),
      [`${REPO}#19`]: makeIssueData({ prs: [
        { number: wt19.pr, state: 'MERGED', headRefName: wt19.branch, headRefOid: wt19.headOid },
        { number: 999, state: 'OPEN', headRefName: 'other', headRefOid: 'deadbeef' },
      ] }),
    });
    w.tidy(gh.run, state, new Set(['q-party-games-20']), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});

    for (const [num, wtObj] of [[17, wt17], [18, wt18], [19, wt19], [20, wt20], [21, wt21]]) {
      const k = `${REPO}#${num}`;
      assert.strictEqual(fs.existsSync(wtObj.wt), true, `${k} worktree must stay`);
      assert.strictEqual(state.workers[k].cleaned, undefined, `${k} must not be cleaned`);
    }
    assert.deepStrictEqual(gh.deleted, []);
    // Only 17, 18, 19 should have been queried (20 is live, 21 is taken).
    assert.strictEqual(gh.calls.length, 3, `expected 3 graphql calls, got ${gh.calls.length}`);
  });

  // 8. Missing folder -> label still removed, w.finished and w.cleaned set.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    setupRepo(repos);
    const key = `${REPO}#22`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-22', started: T1, stopped: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: 122, state: 'MERGED', headRefName: 'feat/22', headRefOid: 'abc' }] }),
    });
    w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.deepStrictEqual(gh.deleted, [`${REPO}#22:agent%3Adeveloping`]);
    assert.strictEqual(state.workers[key].finished, true);
    assert.strictEqual(state.workers[key].cleaned, true);
  });

  // 9. Error on one record is caught and reported without stopping other records.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const wt24 = makeMergedWorktree({ repos, ...setup }, 24);
    const state = {
      taken: [],
      workers: {
        [`${REPO}#23`]: { name: 'q-party-games-23', started: T1, finished: true },
        [`${REPO}#24`]: { name: 'q-party-games-24', started: T1, finished: true },
      },
    };
    const baseGh = fakeGh({
      [`${REPO}#24`]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: wt24.pr, state: 'MERGED', headRefName: wt24.branch, headRefOid: wt24.headOid }] }),
    });
    const run = (...args) => {
      if (args.join(' ').includes('issue(number: 23)')) throw new Error('boom 23');
      return baseGh.run(...args);
    };
    const lines = w.tidy(run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.ok(lines.some(l => l.includes('23') && l.includes('boom 23')), lines.join('\n'));
    assert.strictEqual(fs.existsSync(wt24.wt), false, 'second record still cleaned');
    assert.strictEqual(state.workers[`${REPO}#24`].cleaned, true);
  });

  // 10. Git operation in progress (paused rebase --autostash with uncommitted edit) -> kept.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 25);
    // Create a conflict commit on develop so rebase pauses.
    fs.writeFileSync(path.join(wt, 'README.md'), 'branch edit\n');
    git(wt, 'add', 'README.md');
    git(wt, 'commit', '-qm', 'branch conflict');
    const conflictOid = git(wt, 'rev-parse', 'HEAD');
    git(wt, 'push', '-q', 'origin', `HEAD:refs/pull/${pr}/head`);
    fs.writeFileSync(path.join(setup.checkout, 'README.md'), 'develop edit\n');
    git(setup.checkout, 'add', 'README.md');
    git(setup.checkout, 'commit', '-qm', 'develop conflict');
    git(setup.checkout, 'push', '-q', 'origin', 'develop');
    git(wt, 'fetch', '-q', 'origin', 'develop');
    // Uncommitted edit saved by --autostash while rebase pauses on conflict.
    fs.writeFileSync(path.join(wt, 'f25.txt'), 'autostashed edit\n');
    try { git(wt, 'rebase', '--autostash', 'origin/develop'); } catch { /* expected conflict */ }

    const key = `${REPO}#25`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-25', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: conflictOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with rebase in progress must be kept');
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => l.includes('a git operation is in progress')), lines.join('\n'));
    try { git(wt, 'rebase', '--abort'); } catch {}
  });

  // 11. Unpushed commit in HEAD reflog: branch -> detached origin/develop.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 26, { mergeIntoDevelop: true });
    fs.writeFileSync(path.join(wt, 'lost.txt'), 'unpushed\n');
    git(wt, 'add', 'lost.txt');
    git(wt, 'commit', '-qm', 'unpushed on branch');
    git(wt, 'checkout', '-q', '--detach', 'origin/develop');

    const key = `${REPO}#26`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-26', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with unpushed commit in reflog must be kept');
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => /unpushed/i.test(l)), lines.join('\n'));
  });

  // 12. Unpushed commit in HEAD reflog: detached HEAD commit -> switch back to branch.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 27, { mergeIntoDevelop: true });
    git(wt, 'checkout', '-q', '--detach', 'HEAD');
    fs.writeFileSync(path.join(wt, 'detached.txt'), 'unpushed\n');
    git(wt, 'add', 'detached.txt');
    git(wt, 'commit', '-qm', 'unpushed on detached HEAD');
    git(wt, 'checkout', '-q', branch);

    const key = `${REPO}#27`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-27', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with detached unpushed commit in reflog must be kept');
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => /unpushed/i.test(l)), lines.join('\n'));
  });

  // 13. git worktree remove failure reports "removal failed, some files may be gone: ...".
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 28, { mergeIntoDevelop: true });
    const binDir = path.join(wt, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'locked.out'), 'x');
    fs.chmodSync(binDir, 0o555);
    try {
      const key = `${REPO}#28`;
      const state = { taken: [], workers: { [key]: { name: 'q-party-games-28', started: T1, finished: true } } };
      const gh = fakeGh({
        [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
      });
      const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
      assert.strictEqual(fs.existsSync(wt), true, 'worktree must be kept on remove failure');
      assert.ok(!state.workers[key].cleaned);
      assert.ok(lines.some(l => l.includes('removal failed, some files may be gone: ')), lines.join('\n'));
    } finally {
      fs.chmodSync(binDir, 0o755);
    }
  });

  // 14. Ignored *.db file outside build folders keeps the folder.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 29, { mergeIntoDevelop: true });
    fs.writeFileSync(path.join(wt, 'local.db'), 'sqlite');

    const key = `${REPO}#29`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-29', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), true, 'worktree with ignored *.db must be kept');
    assert.ok(!state.workers[key].cleaned);
    assert.ok(lines.some(l => l.includes('ignored files: local.db')), lines.join('\n'));
  });

  // 15. Screenshots the browser tests leave behind don't keep the folder.
  await withDir(async dir => {
    const repos = path.join(dir, 'repos');
    const setup = setupRepo(repos);
    const { wt, headOid, branch, pr } = makeMergedWorktree({ repos, ...setup }, 30, { mergeIntoDevelop: true });
    fs.appendFileSync(path.join(setup.checkout, '.git', 'info', 'exclude'), 'apps/web/e2e/screenshots\n');
    fs.mkdirSync(path.join(wt, 'apps/web/e2e/screenshots'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'apps/web/e2e/screenshots/hub.png'), 'x');

    const key = `${REPO}#30`;
    const state = { taken: [], workers: { [key]: { name: 'q-party-games-30', started: T1, finished: true } } };
    const gh = fakeGh({
      [key]: makeIssueData({ labels: ['agent:developing'], prs: [{ number: pr, state: 'MERGED', headRefName: branch, headRefOid: headOid }] }),
    });
    const lines = w.tidy(gh.run, state, new Set(), { repos, env: () => process.env, log: () => {} }, () => {}, () => {});
    assert.strictEqual(fs.existsSync(wt), false, lines.join('\n'));
    assert.strictEqual(state.workers[key].cleaned, true);
  });

  console.log('ok');
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
