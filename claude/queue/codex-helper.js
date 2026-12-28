// Trusted queue process. The socket carries a mode and brief only.
const fs = require('fs'), net = require('net'), path = require('path');
const { run, quota } = require('../skills/codex/scripts/codex-run');
const { record } = require('../skills/codex/scripts/call-log');

const CODEX = { repos: ['ValorantApp', 'party-games'], write: true };
const MAX_REQUEST = 200 * 1024;
const MAX_CONNECTIONS = 8;
const MIN_QUOTA = 20;

function identity(folder) {
  const real = fs.realpathSync(folder);
  const stat = fs.statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Codex worktree is not a directory');
  return [real, String(stat.dev), String(stat.ino)];
}

function socketPath(dir, name) {
  const socket = path.join(dir, 'workers', `${name}.codex.sock`);
  if (Buffer.byteLength(socket) > 103) throw new Error('Codex socket path exceeds 103 bytes');
  return socket;
}

function request(line) {
  try {
    const value = JSON.parse(line);
    if (!value || Object.keys(value).length !== 2 || typeof value.prompt !== 'string') return;
    if (value.mode === 'quota' ? value.prompt === '' : ['read', 'write'].includes(value.mode) && value.prompt.trim()) return value;
  } catch { /* invalid JSON */ }
}

function serve({ socket, folder, original, mainRepo, issue, audit, deny, readOnly, write, timeout = 1800 }) {
  const clients = new Set();
  const quotaCwd = process.cwd();
  let job, stopping = false;

  function checkWorktree() {
    try {
      if (identity(folder).every((part, index) => part === original[index])) return;
    } catch { /* missing or unreadable */ }
    throw new Error('Codex worktree changed');
  }

  async function work({ mode, prompt }, signal) {
    checkWorktree();
    if (mode === 'quota') {
      try { return { exitCode: 0, quota: await quota({ signal, cwd: quotaCwd }) }; }
      catch { return { exitCode: 1, error: 'could not read Codex quota' }; }
    }
    if (mode === 'write' && !write) return { exitCode: 6, error: 'Codex writes are off for this repo' };
    const time = new Date().toISOString(), model = 'gpt-6.1-terra';
    let result;
    try {
      result = await run(mode, `Read the repo's AGENTS.md in the sandbox if present.\n\n${prompt}`, {
        repo: { worktree: folder, mainRepo },
        model, effort: 'medium', timeout, minQuota: MIN_QUOTA,
        quotaCwd, deny, readOnly, signal, checkWorktree,
        beforeExec: mode === 'write' ? () => {
          fs.mkdirSync(path.dirname(audit), { recursive: true, mode: 0o700 });
          fs.appendFileSync(audit, JSON.stringify({ time: new Date().toISOString(), issue, mode }) + '\n', { mode: 0o600 });
        } : undefined,
      });
      return result;
    } finally {
      // Derive the calls path from audit, avoiding a new option in workers.js.
      const file = path.join(path.dirname(audit), '..', 'calls', path.basename(audit));
      record({ time, agent: 'codex', model, mode, session: null, worktree: folder, issue, exit: result?.exitCode ?? null, ok: !signal.aborted && result?.exitCode === 0 }, file);
    }
  }

  const server = net.createServer(client => {
    if (stopping) return client.destroy();
    clients.add(client);
    const reply = result => {
      client.removeAllListeners('data');
      client.setTimeout(5000);
      client.end(JSON.stringify(result) + '\n');
    };
    const refuse = error => reply({ exitCode: 2, error });
    const input = [];
    let bytes = 0, active;
    client.on('error', () => client.destroy());
    client.on('close', () => { clients.delete(client); active?.abort(); });
    client.on('end', () => active?.abort());
    client.setTimeout(5000, () => client.destroy());
    client.on('data', chunk => {
      if (active) { client.destroy(); return; }
      bytes += chunk.length;
      if (bytes > MAX_REQUEST + 1) return refuse('Codex request exceeds 200 KB');
      input.push(chunk);
      const end = chunk.indexOf(10);
      if (end < 0) return;
      const value = end === chunk.length - 1 && request(Buffer.concat(input, bytes - 1).toString('utf8'));
      input.length = 0;
      if (!value) return refuse('invalid Codex request');
      if (job) return refuse('Codex is already running a job');

      active = job = new AbortController();
      client.setTimeout(0);
      const timer = setTimeout(() => active.abort(), timeout * 1000);
      work(value, active.signal).then(result => {
        if (!client.destroyed) reply(active.signal.aborted ? { exitCode: 1, timedOut: true } : result);
      }, err => {
        if (!client.destroyed) reply(active.signal.aborted ? { exitCode: 1, timedOut: true } : { exitCode: 5, error: err.message });
      }).finally(() => {
        clearTimeout(timer);
        job = undefined;
      });
    });
  });
  server.maxConnections = MAX_CONNECTIONS;

  const stop = () => {
    stopping = true;
    job?.abort();
    for (const client of clients) client.destroy();
    server.close();
    process.stdin.destroy();
  };
  process.stdin.on('end', stop).on('error', stop).resume();
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, stop);

  const failed = error => {
    console.error(`Codex helper: ${error.message}`);
    process.exitCode = 1;
    stop();
  };
  // After a crash the socket may remain. Only remove a socket with no listener.
  server.once('error', err => {
    server.on('error', failed);
    if (err.code !== 'EADDRINUSE') return failed(err);
    try {
      const old = fs.lstatSync(socket);
      if (!old.isSocket()) return failed(err);
      const probe = net.createConnection(socket);
      probe.on('connect', () => { probe.destroy(); failed(err); });
      probe.on('error', error => {
        if (stopping) return;
        if (error.code !== 'ECONNREFUSED') return failed(error);
        try {
          const current = fs.lstatSync(socket);
          if (old.dev !== current.dev || old.ino !== current.ino) return failed(err);
          fs.unlinkSync(socket);
          server.listen(socket);
        } catch (e) { failed(e); }
      });
    } catch (e) { failed(e); }
  });
  server.listen(socket);
}

if (require.main === module) {
  process.umask(0o077);
  serve(JSON.parse(process.argv[2]));
}

module.exports = { CODEX, identity, socketPath };
