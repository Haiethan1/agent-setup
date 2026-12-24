// node merge-gate.test.js
require('../queue/test-home');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { merges, problem, check } = require('./merge-gate');

const head = 'abc1234ffff';
const rev = (who, sha, verdict, mine = true) =>
  ({ viewerDidAuthor: mine, body: `## Automated review (${who})\n\nCommit ${sha}\n\nVERDICT: ${verdict}\n\nfooter` });
const c = rev('Claude sonnet', 'abc1234', 'ok'), g = rev('Gemini', 'abc1234', 'ok');

assert.strictEqual(problem([c, g], head), null);
assert.match(problem([c, { ...g, includesCreatedEdit: true }], head), /edited/);
assert.match(problem([c, g, { viewerDidAuthor: true, includesCreatedEdit: true, body: 'heading removed' }], head), /edited/);
assert.strictEqual(problem([c, g, { viewerDidAuthor: false, includesCreatedEdit: true, body: 'x' }], head), null);
assert.match(problem([c], head), /Gemini/);                                        // one review only
assert.match(problem([c, rev('Gemini', '999999f', 'ok')], head), /Gemini/);        // reviewed an older commit
assert.match(problem([c, g, rev('Gemini', 'abc1234', 'changes needed')], head), /Gemini/); // latest wins
assert.match(problem([c, rev('Gemini', 'abc1234', 'ok', false)], head), /Gemini/); // someone else's comment

assert.strictEqual(merges('gh pr merge 1; rtk gh -R o/r pr merge 2; gh --repo=o/r pr merge 3').length, 3);
assert.strictEqual(merges('grep "gh pr merge" SKILL.md').length, 0);
// Every direct merge is blocked, reviewed or not.
for (const cmd of ['gh pr merge', 'gh pr merge 5 --auto', 'gh -R o/r pr merge 5 --merge --admin', 'gh api -X PUT repos/o/r/pulls/5/merge'])
  assert.match(check(cmd, '.'), /queue merge/, cmd);
assert.strictEqual(check('gh pr view 5', '.'), null);
assert.strictEqual(check('queue merge ValorantApp#5', '.'), null);
// Table: every command is checked from a feature branch, with a stubbed lookup that has no reviews.
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = '/dev/null';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-gate-'));
const repo = (name, branch) => {
  const dir = path.join(tmp, name);
  execFileSync('git', ['init', '-q', '-b', branch, dir]);
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
};
const onMain = repo('main-repo', 'main'), feat = repo('feat-repo', 'feat');
git(onMain, 'branch', 'other');

const kind = (cmd, dir = feat) => {
  const why = check(cmd, dir);
  return why === null ? 'allow' : why.startsWith('Merge blocked') ? 'merge' : why.startsWith('Push blocked') ? 'main' : why;
};
const cases = {
  merge: [
    'gh pr merge 42 --squash',
    'gh -R org/repo pr merge 42',
    'rtk bypass gh pr merge 42 --squash',
    'bash -c "gh pr merge 42 --squash"',
    'if true; then gh pr merge 42; fi',
    'for n in 42; do gh pr merge $n; done',
    'git fetch && ! gh pr merge 42',
    'timeout 30 gh pr merge 42',
    'env GH_PAGER=cat gh pr merge 42',
    'time gh pr merge 42 --rebase',
    'echo 42 | xargs gh pr merge',
    'gh pr \\\n  merge 42 --squash',
    'GH_TOKEN=foo /opt/homebrew/bin/gh pr merge 42',
    'cd repo && gh pr merge --auto 42',
  ],
  main: [
    'git push origin main',
    'time git push origin main',
    'git -C ../app push origin main',
    'git push --force-with-lease origin main',
    'git push origin --force main',
    'git push origin main -f',
    'git push origin HEAD:main',
    'git push origin +feature:main',
    'git push origin feature:refs/heads/main',
    'git push origin :main',
    'git push origin --delete main',
    'git push --all origin',
    'git push --mirror origin',
    'bash -c \'git push origin main\'',
    'timeout 60 git push \\\n  origin main',
    'if git status; then env GIT_TRACE=1 git push origin :refs/heads/main; fi',
  ],
  allow: [
    'git commit -m "avoid gh pr merge here"',
    'git commit -m "never run git push origin main"',
    'echo "gh pr merge 42"',
    'echo "git push origin main"',
    'grep -rn "gh pr merge" claude/',
    'rg "git push origin main" docs/',
    'cat <<\'EOF\' > notes.md\nDo not run gh pr merge 42\nor git push origin main\nEOF',
    'git push origin main-fix',
    'git push origin feature/main',
    'git push origin HEAD:main-fix',
    'git push origin --delete main-fix',
    'git push origin v1.2.3',
    'git push origin refs/tags/main',
    'git push -u origin develop',
    'gh pr comment 42 --body "after gh pr merge 42"',
  ],
};
const more = {
  merge: [
    'eval "gh pr merge 5"', 'bash -lc "gh pr merge 5"', 'sudo -u bob timeout -k 5 60 gh pr merge 5', 'nohup gh pr merge 5 &',
    'x=$(gh pr merge 5)', 'echo "$(gh pr merge 5)"', "bash <<'EOF'\ngh pr merge 5\nEOF", "cat <<'EOF' | sh\ngh pr merge 5\nEOF",
    'gh api repos/o/r/pulls/5/merge --method=PUT', "gh api graphql -f query='mutation { mergePullRequest }'",
  ],
  main: [
    'git -c a.b=c push origin main', 'git push -d origin main', 'git push --branches', 'git push origin :', 'git push origin "$B" ',
    'eval "git push origin main"', "bash <<'EOF'\ngit push origin main\nEOF", "cat <<'EOF' > f && git push origin main\nx\nEOF",
    "# don't\ngit push origin main", "bash -euo pipefail -c 'git push origin main'", 'git push -o ci.skip origin main 2>&1 | tail',
    'git push origin main>log', '(cd . && git push origin main)',
  ],
  allow: [
    'git push', 'git push -u origin HEAD 2>&1 | tail -3', 'git push origin main:feature', 'git push origin tag main', 'git push --tags',
    'git stash push -m main', 'git push origin feat &>/dev/null', 'echo \'gh api -X PUT repos/o/r/pulls/5/merge\'',
    'git commit -m "$(cat <<\'EOF\'\ndon\'t run gh pr merge 5 (or\ngit push origin main\nEOF\n)"', 'echo $((1<<2)); git push',
  ],
};
for (const table of [cases, more])
  for (const [expect, list] of Object.entries(table))
    for (const cmd of list) assert.strictEqual(kind(cmd), expect, cmd);

// Pushes that depend on the current branch.
for (const cmd of ['git push', 'git push origin', 'git push -u origin HEAD', 'git push origin @', 'git checkout README.md && git push'])
  assert.strictEqual(kind(cmd, onMain), 'main', cmd);
for (const cmd of ['git checkout -b new && git push -u origin HEAD', 'git switch -c new && git push', 'git checkout other && git push', 'git push origin other'])
  assert.strictEqual(kind(cmd, onMain), 'allow', cmd);
for (const cmd of ['git checkout main && git push', 'git switch main && git push', `cd ${onMain} && git push`, `git -C ${onMain} push`, 'cd ../main-repo && git push origin HEAD'])
  assert.strictEqual(kind(cmd), 'main', cmd);
assert.strictEqual(kind(`(cd ${onMain}); git push`), 'allow');
assert.match(check('git push', tmp), /cannot tell/);
assert.throws(() => check("git push origin 'main", feat), /unterminated/); // the hook process turns this into exit 2

for (const cmd of ['git checkout - && git push', 'git checkout "$B" && git push', 'git switch - && git push',
  'git push origin "refs/heads/*"', 'git push origin heads/main'])
  assert.strictEqual(kind(cmd), 'main', cmd);
for (const cmd of ['git checkout README.md && git push', 'git push origin "refs/heads/feature/*"'])
  assert.strictEqual(kind(cmd), 'allow', cmd);

// @{push} decides over the branch name.
const tracking = repo('tracking-repo', 'feat');
git(tracking, 'remote', 'add', 'origin', tmp);
git(tracking, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
for (const [key, value] of [['branch.feat.remote', 'origin'], ['branch.feat.merge', 'refs/heads/main'], ['push.default', 'upstream']])
  git(tracking, 'config', key, value);
assert.strictEqual(kind('git push', tracking), 'main');

// As a hook process.
const hook = input => spawnSync(process.execPath, [path.join(__dirname, 'merge-gate.js')], { input, encoding: 'utf8' });
const run = command => hook(JSON.stringify({ tool_input: { command }, cwd: feat }));
assert.strictEqual(run('git push origin main').status, 2);
assert.match(run('git push origin main').stderr, /owner's action.*open a PR/);
assert.strictEqual(run('gh pr merge --merge').status, 2);
assert.strictEqual(run('ls').status, 0);
assert.strictEqual(run('git push origin feat').status, 0);
assert.strictEqual(hook('not json').status, 2);
assert.strictEqual(hook('{}').status, 2);
for (const w of ['gtimeout 60', 'nice -n 5', 'caffeinate -i'])
  assert.match(check(`${w} gh pr merge --merge`, '.'), /Merge blocked/, w);
assert.strictEqual(check('docker push "x', '.'), null); // unparsable, but nothing to guard
// Folder changes and a checkout earlier in the same command.
{
  const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gate-'));
  const repo = (name, branch) => {
    fs.mkdirSync(path.join(root, name, 'sub'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', branch, path.join(root, name)]);
    return path.join(root, name);
  };
  const topic = repo('topic', 'topic'), main = repo('main', 'main');
  const blocked = (cmd, cwd) => /Push blocked/.test(check(cmd, cwd) ?? '');
  assert(blocked('git checkout main && cd sub && git push', topic));
  assert(blocked('git switch -t origin/main && git push', topic));
  assert(blocked('git branch -M main && git push -u origin HEAD', topic));
  assert(!blocked('git checkout main && cd ../topic && git push', main));
  assert(blocked('pushd ../topic && git status && popd && git push', main));
  assert(blocked('cd ../topic && ls && cd - && git push', main));
  assert(!blocked('cd ../main && ls && cd - && git push', topic));
  fs.rmSync(root, { recursive: true });
}
assert.strictEqual(check("gh pr comment 1 --body $'don\\'t merge yet'", '.'), null);
// Commands run through hc.
for (const cmd of [
  'hc exec -- gh pr merge 5', 'hc run --bg -- gh pr merge 5', 'hc exec gh pr merge 5', '~/.local/bin/hc --json run gh pr merge 5',
  'hc run --cwd /tmp --env A=1 --on vps --timeout 5 --name x --label k=v --parent t1 gh pr merge 5',
  'hc exec --cwd=/tmp --timeout=5 gh pr merge 5', 'hc run "gh pr merge 5"', 'hc exec -- "true; gh pr merge 5"',
  'hc run --bg bash -c "gh pr merge 5"', 'rtk hc exec env A=1 gh pr merge 5', "cat <<'EOF' | hc exec -i sh\ngh pr merge 5\nEOF",
]) assert.strictEqual(kind(cmd), 'merge', cmd);
for (const cmd of [
  'hc exec -- git push origin main', 'hc run --bg "cd app && git push origin main"', `hc exec --cwd ${onMain} git push`,
  `hc run --cwd=${onMain} -- git push`, 'hc run --cwd ../main-repo git push origin HEAD', 'hc exec --on vps git push',
  'hc exec git checkout main && git push',
  `hc run --on vps "cd ${feat} && git push"`, `hc exec --on vps -- bash -c "cd ${feat} && git push origin HEAD"`,
  `hc exec --on vps hc exec --cwd ${feat} git push`, 'git checkout -b new && hc exec --on vps git push',
  'hc run --on vps "git checkout -b new && git push -u origin HEAD"',
  'hc exec --on a git checkout -b new && hc exec --on b git push',
  'hc run --cwd ../main-repo hc exec --cwd . git push',
]) assert.strictEqual(kind(cmd), 'main', cmd);
for (const cmd of [
  'hc run --bg --name w-5 --cwd /tmp claude "do not run gh pr merge"', 'hc send t1 "gh pr merge was blocked"', 'hc ls',
  'hc exec -- git push origin feat', 'hc exec --on vps git push origin feat', 'hc run echo --cwd x',
]) assert.strictEqual(kind(cmd), 'allow', cmd);
assert.strictEqual(kind(`hc exec --cwd ${feat} git push`, onMain), 'allow');
assert.strictEqual(kind(`hc exec --cwd ${onMain} ls && git push`), 'allow'); // hc's folder ends with its command
assert.strictEqual(kind(`hc exec -- cd ${feat} && git push`, onMain), 'main');
assert.strictEqual(kind('hc run --on vps "git checkout -b new && git push -u origin new"'), 'allow');
assert.strictEqual(kind('hc exec --on vps ls && git push'), 'allow');
const worker = require('../queue/worker-gate');
for (const cmd of ['hc exec -- gh issue close 1', 'hc run "queue merge a#1"']) assert.ok(worker.problem(cmd), cmd);
fs.rmSync(tmp, { recursive: true });
console.log('ok');
