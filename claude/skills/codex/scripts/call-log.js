'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function record(entry, file) {
  try {
    const worker = process.env.QUEUE_WORKER || null;
    const cwd = process.cwd();
    const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const worktree = git.status === 0 ? git.stdout.trim() || cwd : cwd;
    const line = {
      time: entry.time ?? null, agent: entry.agent ?? null, model: entry.model ?? null,
      mode: entry.mode ?? null, session: entry.session === undefined ? process.env.CLAUDE_CODE_SESSION_ID || null : entry.session,
      worktree: entry.worktree ?? worktree, issue: entry.issue === undefined ? worker : entry.issue,
      exit: entry.exit ?? null, ok: entry.ok === true,
    };
    const target = file || path.join(process.env.HOME, '.claude', worker ? 'agent-calls' : 'queue/calls', worker ? 'worker.jsonl' : 'attended.jsonl');
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.appendFileSync(target, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch {
    try { process.stderr.write('warning: could not record delegate call\n'); } catch {}
  }
}

module.exports = { record };

if (require.main === module) {
  const [time, agent, model, mode, exit, ok] = process.argv.slice(2);
  record({ time, agent, model, mode, exit: exit === '' ? null : Number(exit), ok: ok === 'true' });
}
