// Run the complete installer only against a temporary copy and home.
require('../claude/queue/test-home');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install test '));
const repo = path.join(root, 'repo copy'), home = path.join(root, 'home');
const source = path.resolve(__dirname, '..');
try {
  fs.mkdirSync(repo); fs.mkdirSync(home);
  for (const name of ['install.sh', 'claude', 'agy', 'codex', 'herdr']) {
    fs.cpSync(path.join(source, name), path.join(repo, name), { recursive: true, filter: p => !path.basename(p).startsWith('.env') });
  }
  const claude = path.join(home, '.claude'), skills = path.join(claude, 'skills');
  fs.mkdirSync(claude);
  fs.copyFileSync(path.join(repo, 'claude/settings.hooks.json'), path.join(claude, 'settings.json'));
  const run = (pathPrefix = '') => spawnSync('/bin/bash', [path.join(repo, 'install.sh')], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, PATH: pathPrefix ? `${pathPrefix}${path.delimiter}${process.env.PATH}` : process.env.PATH },
  });
  const list = path.join(claude, 'agent-setup-links');
  let r = run(); assert.strictEqual(r.status, 0, r.stderr);
  const first = fs.readFileSync(list, 'utf8');
  assert(first.includes(`${path.join(skills, 'pr-reply')}\t${path.join(repo, 'claude/skills/pr-reply')}\n`));
  r = run(); assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(list, 'utf8'), first);
  assert(!fs.existsSync(path.join(claude, 'agent-setup-backup')));
  if (process.platform !== 'win32') {
    const bin = path.join(root, 'bin'), stamp = '20261228-123456';
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'date'), `#!/bin/sh\nif [ "$1" = '+%Y%m%d-%H%M%S' ]; then echo ${stamp}; else exec /bin/date "$@"; fi\n`, { mode: 0o755 });
    const reply = path.join(skills, 'pr-reply');
    for (const content of ['one', 'two']) {
      fs.unlinkSync(reply); fs.writeFileSync(reply, content);
      r = run(bin); assert.strictEqual(r.status, 0, r.stderr);
      assert(fs.lstatSync(reply).isSymbolicLink());
    }
    const backups = path.join(claude, 'agent-setup-backup');
    const folders = fs.readdirSync(backups);
    assert.strictEqual(folders.length, 2);
    assert(folders.every(folder => folder.startsWith(stamp)));
    assert.deepStrictEqual(folders.map(folder => fs.readFileSync(path.join(backups, folder, 'claude-pr-reply'), 'utf8')).sort(), ['one', 'two']);
    // Dangling CLAUDE.md and RTK.md symlinks must be backed up instead of written through.
    const claudeMd = path.join(claude, 'CLAUDE.md'), rtkMd = path.join(claude, 'RTK.md');
    const danglingClaude = path.join(root, 'missing-claude.md'), danglingRtk = path.join(root, 'missing-rtk.md');
    const prevBackups = new Set(folders);
    fs.unlinkSync(claudeMd);
    fs.symlinkSync(danglingClaude, claudeMd);
    fs.symlinkSync(danglingRtk, rtkMd);
    r = run(); assert.strictEqual(r.status, 0, r.stderr);
    assert(!fs.existsSync(danglingClaude), 'must not write through dangling CLAUDE.md symlink');
    assert(!fs.lstatSync(claudeMd).isSymbolicLink());
    assert(!fs.existsSync(rtkMd) && !(() => { try { fs.lstatSync(rtkMd); return true; } catch { return false; } })());
    const newBackup = fs.readdirSync(backups).find(f => !prevBackups.has(f));
    assert(newBackup, 'expected a backup folder for dangling symlinks');
    assert.strictEqual(fs.readlinkSync(path.join(backups, newBackup, 'CLAUDE.md')), danglingClaude);
    assert.strictEqual(fs.readlinkSync(path.join(backups, newBackup, 'RTK.md')), danglingRtk);
  }
  const untrackedTarget = path.join(repo, 'claude/skills/install-untracked-test');
  fs.mkdirSync(untrackedTarget);
  const untracked = path.join(skills, 'install-untracked-test');
  fs.symlinkSync(untrackedTarget, untracked);
  r = run(); assert.strictEqual(r.status, 0, r.stderr);
  assert(!fs.readFileSync(list, 'utf8').includes(`${untracked}\t`));
  const names = ['install-delete-test', 'install-repoint-test', 'install-file-test', 'install-dir-test'];
  for (const name of names) fs.mkdirSync(path.join(repo, 'claude/skills', name));
  r = run(); assert.strictEqual(r.status, 0, r.stderr);
  for (const name of names) fs.rmSync(path.join(repo, 'claude/skills', name), { recursive: true });
  const repointed = path.join(skills, names[1]), file = path.join(skills, names[2]), dir = path.join(skills, names[3]);
  fs.unlinkSync(repointed); fs.symlinkSync(path.join(root, 'user-target'), repointed);
  fs.unlinkSync(file); fs.writeFileSync(file, 'mine');
  fs.unlinkSync(dir); fs.mkdirSync(dir);
  fs.rmSync(untrackedTarget, { recursive: true }); // unrecorded link to a deleted skill: not ours to remove
  const userLink = path.join(skills, 'user-dangling'); fs.symlinkSync(path.join(root, 'missing'), userLink);
  const geminiLink = path.join(home, '.gemini/config/skills/user-dangling'); fs.symlinkSync(path.join(root, 'missing'), geminiLink);
  fs.mkdirSync(path.join(repo, 'claude/skills/install-new-test'));
  fs.unlinkSync(path.join(claude, 'settings.json'));
  r = run(); assert.strictEqual(r.status, 1, r.stderr); assert.match(r.stderr, /WARNING: HOOKS ARE NOT SET UP/);
  assert.doesNotMatch(r.stdout, /^OK$/m);
  assert(fs.lstatSync(path.join(skills, 'install-new-test')).isSymbolicLink());
  assert(!fs.existsSync(path.join(skills, names[0])) && !fs.lstatSync(skills).isSymbolicLink());
  assert.strictEqual(fs.readlinkSync(repointed), path.join(root, 'user-target'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'mine'); assert(fs.statSync(dir).isDirectory());
  assert(fs.lstatSync(userLink).isSymbolicLink()); assert(fs.lstatSync(geminiLink).isSymbolicLink());
  assert(r.stdout.includes(userLink)); assert(r.stdout.includes(geminiLink));
  assert(fs.lstatSync(untracked).isSymbolicLink()); assert(r.stdout.includes(untracked));
  const after = fs.readFileSync(list, 'utf8');
  for (const name of names) assert(!after.includes(`${path.join(skills, name)}\t`));
  assert(!after.includes(`${userLink}\t`));
  // A missing source from a different checkout must never be pruned.
  const oldPath = path.join(skills, 'old-checkout');
  const oldTarget = path.join(root, 'unmounted checkout/claude/skills/old-checkout');
  fs.symlinkSync(oldTarget, oldPath);
  fs.appendFileSync(list, `${oldPath}\t${oldTarget}\n`);
  r = run(); assert.strictEqual(r.status, 1, r.stderr);
  assert(fs.lstatSync(oldPath).isSymbolicLink());
  assert(fs.readFileSync(list, 'utf8').includes(`${oldPath}\t${oldTarget}\n`));
  console.log('ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
