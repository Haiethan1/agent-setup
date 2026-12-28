#!/usr/bin/env node
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync } = require('child_process');
const SHA = /^[0-9a-f]{40}$/;
const COPY = /^[0-9a-f]{40}((\.baseline)?\.new)?$/; // excludes copies renamed aside
const WORKFLOW = '.github/workflows/test.yml';
const read = file => fs.readFileSync(file, 'utf8');
const exists = file => { try { fs.lstatSync(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const atomic = (file, text) => { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const defaultRun = (cmd, args, opts = {}) => {
  if (cmd === 'launchctl' && process.env.HOME !== os.userInfo().homedir) throw new Error('launchctl refused with a temporary HOME');
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, ...opts });
};
const request = (token, port = 47620) => new Promise((resolve, reject) => {
  const req = http.get(`http://127.0.0.1:${port}/api/version`, { headers: { Authorization: `Bearer ${token}` }, timeout: 2000 }, res => {
    let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('timeout', () => req.destroy(new Error('timeout'))); // without an error it would never settle
  req.on('error', reject);
});
async function main(args, deps = {}) {
  const log = deps.log || console.log, run = deps.run || defaultRun, sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const home = deps.home || os.homedir(), platform = deps.platform || process.platform;
  const queue = path.join(home, '.claude/queue'), live = path.join(queue, 'live'), current = path.join(live, 'current');
  const journalFile = path.join(live, 'state.json'), lock = path.join(live, 'lock');
  const uiPlist = path.join(home, 'Library/LaunchAgents/com.agent-setup.queue-ui.plist');
  const timerPlist = path.join(home, 'Library/LaunchAgents/com.agent-setup.queue.plist');
  const failCheck = args.length === 2 && args[1] === '--fail-check';
  if (!(args.length === 1 && (args[0] === 'rollback' || SHA.test(args[0]))) && !(failCheck && SHA.test(args[0]))) {
    log('usage: node update.js <40-hex sha> [--fail-check] | rollback'); return 1;
  }
  if (platform !== 'darwin') { log('macOS only'); return 1; }
  let locked = false, journal = {}, switched = false, firstCurrent = false, oldRoot = '', rollbackTarget, priorPrevious, drained;
  const save = () => atomic(journalFile, JSON.stringify(journal, null, 2) + '\n');
  const runAt = (cmd, argv, cwd, opts) => run(cmd, argv, { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, ...opts });
  const state = () => JSON.parse(read(path.join(queue, 'state.json')));
  const shaOfCurrent = () => {
    if (!exists(current)) return null;
    if (!fs.lstatSync(current).isSymbolicLink()) throw new Error('current is not a symlink');
    const target = path.resolve(live, fs.readlinkSync(current)), name = path.basename(target);
    if (path.dirname(target) !== live || !SHA.test(name) || !fs.statSync(target).isDirectory()) throw new Error('invalid current target');
    return name;
  };
  const point = sha => { const tmp = path.join(live, `current.${process.pid}.tmp`); if (exists(tmp)) fs.unlinkSync(tmp); fs.symlinkSync(path.join(live, sha), tmp); fs.renameSync(tmp, current); };
  const check = root => {
    runAt(process.execPath, [path.join(root, 'claude/hooks/check-registered.js')], root);
    runAt(process.execPath, ['-e', `require(${JSON.stringify(path.join(root, 'claude/queue/workers'))}).reposDir()`], root);
  };
  const names = root => JSON.parse(runAt(process.execPath, ['-e', `console.log(JSON.stringify([...require(${JSON.stringify(path.join(root, 'claude/queue/workers'))}).liveNames()]))`], root)).filter(n => typeof n === 'string' && n.startsWith('q-'));
  // Queue code comes from the copy named: the one being left may be what is broken.
  const pause = (action, root = current) => runAt(process.execPath, [path.join(root, 'claude/queue/queue.js'), action], root);
  const restore = () => {
    if (journal.pausedByUpdate) {
      if ((state().streak || []).length < 3) pause('resume', switched ? current : drained); else log('Queue stays paused: failure streak has at least 3 entries');
      journal.pausedByUpdate = false; save();
    }
  };
  const idle = root => state().paused && !names(root).length;
  const drain = async (root = current) => {
    drained = root;
    names(root);
    if (!state().paused) { journal.pausedByUpdate = true; save(); pause('pause', root); }
    for (let elapsed = 0; ; elapsed += 30000) {
      const running = names(root);
      if (!running.length) break;
      if (elapsed >= 4 * 60 * 60 * 1000) throw new Error('timed out waiting for workers');
      log(`Waiting for workers: ${running.join(', ')}`); await sleep(30000);
    }
    if (!idle(root)) throw new Error('queue is not paused or workers are still running');
  };
  const pathEnv = () => {
    if (!exists(timerPlist)) return process.env.PATH || '';
    const match = read(timerPlist).match(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/);
    if (!match) throw new Error('queue plist has no PATH');
    return match[1].replace(/&(amp|lt|gt|quot|apos);|&#(x[\da-f]+|\d+);/gi, (all, entity, num) => num ? String.fromCodePoint(num[0].toLowerCase() === 'x' ? parseInt(num.slice(1), 16) : Number(num)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity]);
  };
  const launch = (...argv) => runAt('launchctl', argv);
  const job = `gui/${deps.uid ?? process.getuid()}/com.agent-setup.queue-ui`, domain = `gui/${deps.uid ?? process.getuid()}`;
  const isLoaded = () => { try { launch('print', job); return true; } catch { return false; } };
  // Always unloaded and loaded again: only that makes launchd read a plist the installer rewrote, even one it half-finished.
  const restart = async () => {
    if (!journal.uiLoaded) { log('Queue page is not running; skipping page check'); return; }
    if (isLoaded()) try { launch('bootout', job); } catch {} // if it is still loaded, the bootstrap below fails
    let error;
    for (let i = 0; i < 30; i++) { try { launch('bootstrap', domain, uiPlist); return; } catch (e) { error = e; await sleep(1000); } } // bootout finishes later
    throw error;
  };
  const imports = () => {
    if (!oldRoot) return;
    for (const [file, suffix] of [[path.join(home, '.claude/CLAUDE.md'), 'claude/CLAUDE.md'], [path.join(home, '.gemini/config/AGENTS.md'), 'agy/AGENTS.md']]) {
      if (!exists(file)) continue;
      const text = read(file), next = text.split(path.join(oldRoot, suffix)).join(path.join(current, suffix));
      if (next !== text) { fs.copyFileSync(file, `${file}.bak`); atomic(file, next); }
    }
  };
  // recover: where "rollback" goes if this switch is cut short.
  const apply = async (target, previous, recover) => {
    journal.previous = previous; journal.target = target; journal.recover = recover; journal.inProgress = true; save(); switched = true;
    point(target); imports();
    run('bash', [path.join(current, 'install.sh')], { cwd: current, stdio: 'inherit', env: { ...process.env, HOME: home, USERPROFILE: home, PATH: pathEnv() } });
    await restart(); check(current);
  };
  // The stable copy that "rollback" is run from, so it must never be left half written.
  const keep = from => {
    const to = path.join(live, 'update.js');
    if (!exists(to) || fs.realpathSync(from) !== fs.realpathSync(to)) atomic(to, read(from));
  };
  const resume = () => { try { restore(); } catch (e) { log(`The queue is still paused, run "queue resume": ${e.message}`); } };
  const byHand = sha => `By hand:\nln -sfn ${path.join(live, sha)} ${current}\nlaunchctl bootstrap gui/$(id -u) ${uiPlist}   (already loaded: launchctl kickstart -k gui/$(id -u)/com.agent-setup.queue-ui)\nthen run "rollback" again`;
  const page = async target => {
    if (!journal.uiLoaded) return;
    const old = !read(path.join(current, 'claude/queue/ui.js')).includes('/api/version');
    const token = read(path.join(queue, 'ui-token')).trim();
    for (let elapsed = 0; elapsed <= 90000; elapsed += 3000) {
      try { const result = await (deps.fetch || request)(token); if (old || (result.status === 200 && JSON.parse(result.body).version === target)) return; } catch {}
      if (elapsed < 90000) await sleep(3000);
    }
    throw new Error('queue page did not report the target version');
  };
  // Skills and CLAUDE.md are edited through their links, which lands in a copy.
  const hasLocalChanges = dir => exists(path.join(dir, '.git')) &&
    (runAt('git', ['status', '--porcelain', '--untracked-files=all'], dir).trim() !== '' ||
     runAt('git', ['rev-parse', 'HEAD'], dir).trim() !== path.basename(dir) || runAt('git', ['stash', 'list'], dir).trim() !== '');
  const replaceCopy = (staged, dest) => {
    let preserve;
    try { preserve = hasLocalChanges(dest); } catch { preserve = true; }
    if (preserve) {
      let time = Date.now();
      while (exists(`${dest}.kept-${time}`)) time++;
      const kept = `${dest}.kept-${time}`;
      fs.renameSync(dest, kept);
      log(`Kept old copy as ${path.basename(kept)}`);
    } else fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staged, dest);
  };
  // Never throws: the switch is done, and an error here would roll a good update back.
  const prune = () => {
    try {
      const keeping = [shaOfCurrent(), journal.previous];
      // Without a rollback copy that is really there, or with workers about, nothing is removed.
      if (keeping[0] !== journal.target || !SHA.test(keeping[1] || '') || keeping[0] === keeping[1] ||
          !fs.lstatSync(path.join(live, keeping[1])).isDirectory() || !idle(current)) return log('Old copies were kept');
      const commands = run('ps', ['-axww', '-o', 'command=']), real = fs.realpathSync(live); // node names its script by real path
      for (const entry of fs.readdirSync(live, { withFileTypes: true })) { // a link is not a directory here
        if (!entry.isDirectory() || !COPY.test(entry.name) || keeping.includes(entry.name)) continue;
        const dir = path.join(live, entry.name);
        try {
          if (commands.includes(path.join(real, entry.name) + path.sep)) { log(`Kept old copy ${entry.name}: a process is running from it`); continue; }
          if (SHA.test(entry.name) && hasLocalChanges(dir)) { log(`Kept old copy ${entry.name}: it has local changes`); continue; }
          fs.rmSync(dir, { recursive: true, force: true }); log(`Removed old copy ${entry.name}`);
        }
        catch (e) { log(`Could not remove old copy ${entry.name}: ${e.message}`); }
      }
    } catch (e) { log(`Old copies were kept: ${e.message}`); }
  };
  try {
    if (exists(live) && (!fs.lstatSync(live).isDirectory() || fs.lstatSync(live).isSymbolicLink())) throw new Error('live must be a directory');
    fs.mkdirSync(live, { recursive: true });
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(read(lock)); if (!Number.isInteger(pid) || pid <= 0) throw new Error('invalid update lock');
      try { process.kill(pid, 0); throw new Error(`update locked by pid ${pid}`); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      fs.unlinkSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    }
    locked = true;
    if (exists(journalFile)) journal = JSON.parse(read(journalFile));
    let old = shaOfCurrent();
    // Left by a run stopped while it waited: the pause may be yours by now, so it is not lifted for you.
    if (journal.pausedByUpdate && !journal.inProgress) {
      journal.pausedByUpdate = false; save();
      if (state().paused) log('The queue is already paused (an interrupted update may have done it) and stays paused: "queue resume"');
    }
    if (args[0] === 'rollback') {
      const target = journal.inProgress ? journal.recover : journal.previous;
      if (!old || !SHA.test(target || '') || !fs.existsSync(path.join(live, target))) throw new Error('no previous live copy');
      rollbackTarget = old;
      oldRoot = journal.oldRoot || '';
      const good = path.join(live, target);
      await drain(good);
      journal.uiLoaded = Boolean((journal.inProgress && journal.uiLoaded) || isLoaded()); save();
      if (!idle(good)) throw new Error('queue is not paused or workers are still running');
      await apply(target, old, target); await page(target);
      journal.inProgress = false; save(); resume();
      log(`Rolled back to ${target}`); return 0;
    }
    const target = args[0];
    if (journal.inProgress) throw new Error('unfinished switch: run rollback first');
    // Without a journalled switch, "current" was only prepared: nothing reads it yet.
    if (old === target && journal.target) { log('Already current'); return 0; }
    const ci = JSON.parse(runAt('gh', ['api', `repos/Haiethan1/agent-setup/actions/runs?head_sha=${target}&event=push&branch=main&per_page=100`]));
    const runs = ci.workflow_runs.filter(r => r.path === WORKFLOW).sort ( (a, b) => (b.run_number || 0) - (a.run_number || 0));
    if (!runs.length || runs[0].status !== 'completed' || runs[0].conclusion !== 'success') throw new Error('CI is not green');
    const staged = path.join(live, `${target}.new`), dest = path.join(live, target);
    fs.rmSync(staged, { recursive: true, force: true });
    runAt('gh', ['repo', 'clone', 'Haiethan1/agent-setup', staged]);
    runAt('git', ['merge-base', '--is-ancestor', target, 'origin/main'], staged);
    runAt('git', ['checkout', '--detach', target], staged);
    runAt(process.execPath, ['scripts/test.js'], staged, { stdio: 'inherit' });
    if (runAt('git', ['rev-parse', 'HEAD'], staged).trim() !== target || runAt('git', ['status', '--porcelain'], staged).trim()) throw new Error('staged clone changed during tests');
    check(staged);
    if (!old) {
      oldRoot = path.resolve(fs.realpathSync(path.join(home, '.local/bin/queue')), '../../..');
      if (runAt('git', ['status', '--porcelain', '--untracked-files=no'], oldRoot).trim()) throw new Error('installed checkout has tracked changes');
      if (!read(path.join(home, '.claude/CLAUDE.md')).split('\n').some(line => line.includes(`@${path.join(oldRoot, 'claude/CLAUDE.md')}`))) throw new Error('CLAUDE.md is missing the installed checkout import');
      old = runAt('git', ['rev-parse', 'HEAD'], oldRoot).trim();
      if (!SHA.test(old)) throw new Error('invalid checkout HEAD');
      const baseline = path.join(live, old);
      if (old !== target) {
        const baseNew = `${baseline}.baseline.new`; fs.rmSync(baseNew, { recursive: true, force: true });
        runAt('git', ['clone', oldRoot, baseNew]); runAt('git', ['checkout', '--detach', old], baseNew);
        replaceCopy(baseNew, baseline);
      }
      journal.oldRoot = oldRoot; save();
      if (old === target) replaceCopy(staged, dest);
      point(old); firstCurrent = true;
    } else oldRoot = journal.oldRoot || '';
    if (old !== target) replaceCopy(staged, dest);
    else fs.rmSync(staged, { recursive: true, force: true });
    keep(__filename);
    await drain();
    journal.uiLoaded = isLoaded(); save();
    if (!idle(current)) throw new Error('queue is not paused or workers are still running');
    rollbackTarget = old; priorPrevious = journal.previous === target ? undefined : journal.previous;
    await apply(target, old, old);
    if (failCheck) throw new Error('simulated post-switch failure');
    await page(target);
    if (exists(path.join(current, 'scripts/update.js'))) keep(path.join(current, 'scripts/update.js'));
    journal.inProgress = false; save(); prune(); resume();
    log(`Updated to ${target}`); return 0;
  } catch (e) {
    log(`Update failed: ${e.message}`);
    if (switched && args[0] === 'rollback') {
      // Never switch back to what is being left: stay here, paused, so that running it again finishes the job.
      log(`The rollback is unfinished and the queue stays paused. Run "rollback" again. ${byHand(journal.recover)}`);
    } else if (switched) {
      try {
        const good = path.join(live, rollbackTarget);
        if (!idle(good)) await drain(good);
        await apply(rollbackTarget, priorPrevious, rollbackTarget); await page(rollbackTarget); journal.inProgress = false; save(); resume();
      } catch (error) { log(`Rollback failed: ${error.message}\n${byHand(rollbackTarget)}`); }
      try { runAt('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "agent-setup update"', '-e', 'end run', 'Update failed; check rollback']); } catch {}
    } else if (journal.pausedByUpdate && !journal.inProgress && exists(current)) { try { restore(); } catch (error) { log(`Could not restore pause: ${error.message}`); } }
    if (!switched && firstCurrent && exists(current)) fs.unlinkSync(current);
    return 1;
  } finally { if (locked) fs.unlinkSync(lock); }
}
module.exports = { main, request, WORKFLOW };
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(e => { console.error(e.message); process.exitCode = 1; });
