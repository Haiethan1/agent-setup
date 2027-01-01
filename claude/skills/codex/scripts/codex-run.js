#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { record } = require('./call-log');

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR'];
const QUOTA_TIMEOUT_MS = 20000;
const MAX_CHECK_OUTPUT = 1024 * 1024;
const USAGE = 'usage: codex-run.js <read|write> "<prompt>" | codex-run.js quota [--json]';

function getHome() {
  return process.env.HOME || '';
}

function getCodexBin() {
  return path.join(getHome(), '.local', 'bin', 'codex');
}

function buildCleanEnv() {
  const env = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function getSettings(opts = {}) {
  const model = opts.model ?? process.env.CODEX_MODEL ?? 'gpt-6.1-terra';
  const effort = opts.effort ?? process.env.CODEX_EFFORT ?? 'medium';
  const timeoutRaw = opts.timeout ?? process.env.CODEX_TIMEOUT ?? '600';
  const minQuotaRaw = opts.minQuota ?? process.env.CODEX_MIN_QUOTA ?? '3';
  const timeoutSec = Number(timeoutRaw);
  const minQuota = Number(minQuotaRaw);
  return { model, effort, timeoutSec, minQuota };
}

function resolveWorktree(cwd) {
  const topRes = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (topRes.error || topRes.status !== 0) return null;
  const commonRes = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
  });
  if (commonRes.error || commonRes.status !== 0) return null;
  const topRaw = topRes.stdout.trim();
  const commonRaw = commonRes.stdout.trim();
  if (!topRaw || !commonRaw) return null;
  try {
    const worktree = fs.realpathSync(topRaw);
    const mainRepo = fs.realpathSync(path.dirname(commonRaw));
    return { worktree, mainRepo };
  } catch {
    return null;
  }
}

function buildProjectsArg(worktree, mainRepo) {
  const paths = worktree === mainRepo ? [worktree] : [worktree, mainRepo];
  const entries = paths.map((p) => `${JSON.stringify(p)}={trust_level="untrusted"}`);
  return `projects={${entries.join(',')}}`;
}

function configSetsSandboxMode(home) {
  const configPath = path.join(home, '.codex', 'config.toml');
  let stat;
  try {
    stat = fs.lstatSync(configPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    return true;
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return true;
  try {
    const content = fs.readFileSync(configPath, 'utf8');
    // Any line that is not a comment: the key can be quoted, dotted or inside an inline table.
    return /^(?!\s*#).*sandbox_mode/m.test(content);
  } catch {
    return true;
  }
}

function parseWindow(name, win) {
  if (!win || typeof win !== 'object') return null;
  const usedPercent = Number(win.usedPercent);
  if (!Number.isFinite(usedPercent)) return null;
  const windowDurationMins = Number.isFinite(Number(win.windowDurationMins))
    ? Number(win.windowDurationMins)
    : null;
  const resetsAt = Number.isFinite(Number(win.resetsAt)) ? Number(win.resetsAt) : null;
  let label = name;
  if (windowDurationMins === 300) label = '5-hour';
  else if (windowDurationMins === 10080) label = 'weekly';
  else if (windowDurationMins !== null) label = `${windowDurationMins}m`;
  return {
    name,
    label,
    usedPercent,
    remaining: Math.max(0, Math.min(100, 100 - usedPercent)),
    windowDurationMins,
    resetsAt,
  };
}

// The pipe closes even on SIGKILL. Keep it in the watchdog alone, never in Codex or its tools.
const WATCH_GROUP = `
  open(my $life, "<&=3") or die "missing lifetime pipe";
  my $group = getpgrp();
  defined(my $watch = fork()) or die "cannot fork watchdog";
  if (!$watch) {
    close STDIN; close STDOUT; close STDERR;
    $SIG{TERM} = 'IGNORE';
    $SIG{ALRM} = sub { close $life };
    alarm shift;
    sysread($life, my $byte, 1);
    kill 'TERM', -$group;
    select undef, undef, undef, 0.5;
    kill 'KILL', -$group;
    exit;
  }
  close $life;
  shift;
  exec @ARGV or die "cannot start codex";
`;

function killGroup(child, signal = 'SIGKILL') {
  if (child.pid) try { process.kill(-child.pid, signal); } catch {}
}

function watchedSpawn(command, args, options, seconds, signal) {
  signal.throwIfAborted();
  const child = spawn('/usr/bin/perl', ['-e', WATCH_GROUP, String(Math.ceil(seconds) + 6), command, ...args], {
    ...options, detached: true, stdio: [...options.stdio, 'pipe'],
  });
  child.stdio[3].on('error', () => {});
  const stop = () => {
    killGroup(child, 'SIGTERM');
    const timer = setTimeout(() => killGroup(child), 500);
    child.once('close', () => clearTimeout(timer));
  };
  signal.addEventListener('abort', stop, { once: true });
  child.once('exit', () => killGroup(child));
  child.once('close', () => {
    signal.removeEventListener('abort', stop);
    child.stdio[3].destroy();
  });
  return child;
}

function checkCodex(command, args, options, signal) {
  if (!signal) return spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 60000 });
  return new Promise(resolve => {
    const child = watchedSpawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'] }, 60, signal);
    let stdout = '';
    const timer = setTimeout(() => killGroup(child), 60000);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length > MAX_CHECK_OUTPUT) killGroup(child);
    });
    child.on('error', () => {});
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout });
    });
  });
}

function quota({ signal, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const home = getHome();
    if (!home) {
      reject(new Error('HOME is not set'));
      return;
    }
    const codexBin = getCodexBin();
    const cleanEnv = buildCleanEnv();
    let settled = false;
    let buf = '';
    let outputBytes = 0;
    let child;
    let timer;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (child && signal) {
        killGroup(child);
      } else if (child && !child.killed) {
        try { child.stdin.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 250);
        if (killTimer.unref) killTimer.unref();
      }
    };

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(val);
    };

    try {
      const options = { cwd, env: cleanEnv, stdio: ['pipe', 'pipe', 'ignore'] };
      const args = cwd ? ['app-server', '--disable', 'plugins', '--disable', 'apps'] : ['app-server'];
      child = signal ? watchedSpawn(codexBin, args, options, 20, signal) : spawn(codexBin, args, options);
    } catch (err) {
      done(err);
      return;
    }

    timer = setTimeout(() => {
      done(new Error('quota check timed out after 20s'));
    }, QUOTA_TIMEOUT_MS);

    child.stdin.on('error', () => {});
    child.on('error', (err) => done(new Error(`failed to start codex app-server: ${err.message}`)));

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id === 0) {
        if (msg.error) {
          done(new Error(`initialize failed: ${msg.error.message || 'unknown error'}`));
          return;
        }
        try {
          child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
          child.stdin.write(`${JSON.stringify({ id: 1, method: 'account/rateLimits/read' })}\n`);
        } catch (err) {
          done(err);
        }
      } else if (msg.id === 1) {
        if (msg.error) {
          done(new Error(`rateLimits/read failed: ${msg.error.message || 'unknown error'}`));
          return;
        }
        const limits = msg.result && msg.result.rateLimits;
        if (!limits || typeof limits !== 'object') {
          done(new Error('missing result.rateLimits in response'));
          return;
        }
        const windows = [];
        const primary = parseWindow('primary', limits.primary);
        const secondary = parseWindow('secondary', limits.secondary);
        if (primary) windows.push(primary);
        if (secondary) windows.push(secondary);
        if (windows.length === 0) {
          done(new Error('no rate limit windows in response'));
          return;
        }
        done(null, { windows, rateLimits: limits });
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_CHECK_OUTPUT) {
        done(new Error('codex app-server output exceeds 1 MiB'));
        return;
      }
      buf += chunk;
      let nl;
      while (!settled && (nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.on('close', (code) => {
      if (!settled && buf.trim()) handleLine(buf);
      if (!settled) {
        done(new Error(`codex app-server exited before replying (code ${code})`));
      }
    });

    try {
      child.stdin.write(
        `${JSON.stringify({
          id: 0,
          method: 'initialize',
          params: { clientInfo: { name: 'agent_setup', title: 'agent-setup', version: '1' } },
        })}\n`
      );
    } catch (err) {
      done(err);
    }
  });
}

function parseMcpList(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.servers)
      ? parsed.servers
      : null;
  if (!list) return null;
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name) {
      return null;
    }
  }
  return list;
}

function getEnabledMcpNames(list) {
  return list.filter((s) => s.enabled !== false).map((s) => s.name);
}

function readAgentSetupRules() {
  const root = fs.realpathSync(path.resolve(__dirname, '../../../..'));
  return fs.readFileSync(path.join(root, 'agy', 'AGENTS.md'), 'utf8');
}

function readWorktreeAgentsMd(worktree) {
  const candidate = path.join(worktree, 'AGENTS.md');
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, content: null };
    return { ok: false, error: 'refused: cannot stat worktree AGENTS.md' };
  }
  // No links at all: one could point at a login file, or at a .env that Codex itself may not read.
  if (!stat.isFile()) {
    return { ok: false, error: 'refused: worktree AGENTS.md is not a regular file' };
  }
  try {
    return { ok: true, content: fs.readFileSync(candidate, 'utf8') };
  } catch {
    return { ok: false, error: 'refused: cannot read worktree AGENTS.md' };
  }
}

function runCodexExec({ codexBin, cleanEnv, cwd, timeoutSec, mode, projectsArg, mcpFlags, model, effort, prompt, signal }) {
  return new Promise((resolve) => {
    const argv = [
      'exec',
      '-p',
      `worker-${mode}`,
      '--ephemeral',
      '--json',
      '--no-subagents',
      '--web-search',
      'disabled',
      '--disable',
      'plugins',
      '--disable',
      'apps',
      '-c',
      projectsArg,
      ...mcpFlags,
      '-m',
      model,
      '--effort',
      effort,
      '-',
    ];

    let child;
    try {
      const options = { cwd, env: cleanEnv, detached: true, stdio: ['pipe', 'pipe', 'pipe'] };
      child = signal
        ? watchedSpawn(codexBin, argv, options, timeoutSec, signal)
        : spawn('/usr/bin/perl', ['-e', 'alarm shift; exec @ARGV', String(Math.ceil(timeoutSec) + 10), codexBin, ...argv], options);
    } catch (err) {
      resolve({
        exitCode: 1,
        message: '',
        commands: [],
        usage: null,
        errorEvents: [`failed to spawn codex: ${err.message}`],
        stderrLines: [],
        timedOut: false,
      });
      return;
    }

    let timedOut = false;
    let finished = false;
    let outBuf = '';
    let errBuf = '';
    let lastMessage = '';
    let turnCompleted = false;
    let usage = null;
    const commands = new Map(); // by item, so a command still running at the end counts too
    const errorEvents = [];
    const stderrLines = [];

    // Codex runs each command in its own process group, which only Codex can stop: ask it first.
    // shortcut: a wrapper killed outright leaves only the perl alarm, which can orphan a running command.
    let graceTimer;
    const stop = () => {
      killGroup(child, 'SIGTERM');
      graceTimer ??= setTimeout(() => killGroup(child), 5000);
    };

    const timeoutTimer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      stop();
    }, timeoutSec * 1000);

    let signalled = 0;
    const onSignal = (sig) => {
      if (finished) return;
      signalled = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[sig];
      stop(); // and exit once Codex has
    };

    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, onSignal);
    }

    const detachSignals = () => {
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.removeListener(sig, onSignal);
      }
    };

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (ev.item?.type === 'command_execution' && typeof ev.item.command === 'string') {
        commands.set(ev.item.id ?? commands.size, ev.item.command);
      }
      if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
          lastMessage = ev.item.text;
        }
      } else if (ev.type === 'turn.completed') {
        turnCompleted = true;
        if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
      } else if (ev.type === 'error' || ev.type === 'turn.failed') {
        const msg = ev.message || (ev.error && ev.error.message) || JSON.stringify(ev);
        errorEvents.push(msg);
      }
    };

    child.stdout.setEncoding('utf8'); // a character can be split between two chunks
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      let nl;
      while ((nl = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        processLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
      let nl;
      while ((nl = errBuf.indexOf('\n')) !== -1) {
        const line = errBuf.slice(0, nl);
        errBuf = errBuf.slice(nl + 1);
        if (line.trim()) stderrLines.push(line);
      }
    });

    child.stdin.on('error', () => {});

    const finish = (code, spawnErr) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      killGroup(child); // whatever is left in Codex's own group
      if (signalled) process.exit(signalled);
      detachSignals();
      if (outBuf.trim()) processLine(outBuf);
      if (errBuf.trim()) stderrLines.push(errBuf.trim());
      if (spawnErr) errorEvents.push(spawnErr.message);

      const ok = !timedOut && !spawnErr && code === 0 && turnCompleted && lastMessage.trim().length > 0;
      resolve({
        exitCode: ok ? 0 : 1,
        message: lastMessage,
        commands: [...commands.values()],
        usage,
        errorEvents,
        stderrLines: stderrLines.slice(-20),
        timedOut,
        childCode: code,
      });
    };

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code, null));

    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch {}
  });
}

const globChars = /[*?\[\]]/;

function canonicalPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(canonicalPath(parent), path.basename(p));
  }
}

function within(child, parent) {
  return child === parent || child.startsWith(path.join(parent, path.sep));
}

function filesystemOverride(mode, deny, readOnly, home, top) {
  if (!deny.length && !readOnly.length) return [];
  const profile = `worker-${mode}`;
  const file = path.resolve(__dirname, '../../../../codex', `${profile}.config.toml`);
  const key = `permissions.${profile}.filesystem`;
  const absolute = new Map(), workspace = new Map();
  let section;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      section = line === `[${key}]` ? absolute : line === `[${key}.":workspace_roots"]` ? workspace : undefined;
    } else if (section) {
      const rule = line.match(/^("(?:[^"\\]|\\.)*")\s*=\s*"(read|write|deny)"$/);
      if (!rule) throw new Error('invalid worker filesystem profile');
      section.set(JSON.parse(rule[1]), rule[2]);
    }
  }
  if (absolute.get('~/.codex/auth.json') !== 'deny' || workspace.get('**/.env*') !== 'deny') {
    throw new Error('incomplete worker filesystem profile');
  }
  for (const p of deny) {
    // Codex treats these keys as deny globs. Literal escaping has not been verified.
    if (globChars.test(p)) throw new Error(`cannot encode literal Codex deny path ${JSON.stringify(p)}`);
    absolute.set(p, 'deny');
  }
  if (mode === 'write') {
    // Claude can load project settings outside its sandbox. Cover new names on case-insensitive disks too.
    const claude = '.[cC][lL][aA][uU][dD][eE]';
    workspace.set(claude, 'deny');
    workspace.set(`${claude}/**`, 'deny');
  }
  const denied = [...absolute].filter(([, access]) => access === 'deny').flatMap(([p]) => {
    const expanded = p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(p);
    return [expanded, canonicalPath(expanded)];
  });
  const roots = [top, canonicalPath(top)];
  for (const p of readOnly) {
    if (absolute.has(p)) continue;
    const candidates = [path.resolve(p), canonicalPath(path.resolve(p))];
    if (candidates.some(candidate => denied.some(d => within(candidate, d)))) continue;
    const workspaceDenied = candidates.some(candidate => roots.some(root => {
      if (!within(candidate, root)) return false;
      const parts = path.relative(root, candidate).split(path.sep);
      return parts.some(part => part.startsWith('.env')) || (mode === 'write' && parts[0].toLowerCase() === '.claude');
    }));
    if (workspaceDenied) continue;
    if (globChars.test(p)) {
      // The read-only profile grants no write roots. A workspace profile may grant writes here.
      // The same holds in write mode outside the folders a workspace profile can write.
      const writable = [...roots, '/tmp', '/private/tmp', ...(process.env.TMPDIR ? [canonicalPath(process.env.TMPDIR), path.resolve(process.env.TMPDIR)] : [])];
      if (mode === 'read' || !candidates.some(c => writable.some(w => within(c.toLowerCase(), w.toLowerCase())))) continue;
      throw new Error(`cannot encode literal Codex read path ${JSON.stringify(p)}`);
    }
    absolute.set(p, 'read');
  }
  const entries = rules => [...rules].map(([p, access]) => `${JSON.stringify(p)}=${JSON.stringify(access)}`).join(',');
  // CLI overrides split keys at dots, including dots inside quotes. Replace the table in one value.
  return ['-c', `${key}={${entries(absolute)},":workspace_roots"={${entries(workspace)}}}`];
}

async function run(mode, brief, opts = {}) {
  const { signal, checkWorktree, deny = [], readOnly = [], beforeExec } = opts;
  const cwd = opts.cwd || process.cwd();
  if ((mode !== 'read' && mode !== 'write') || typeof brief !== 'string' || !brief.trim()) {
    return { exitCode: 2, error: USAGE };
  }

  const { model, effort, timeoutSec, minQuota } = getSettings(opts);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || !Number.isFinite(minQuota)) {
    return { exitCode: 2, error: 'CODEX_TIMEOUT must be > 0 and CODEX_MIN_QUOTA must be a number' };
  }

  const home = getHome();
  if (!home) {
    return { exitCode: 2, error: 'HOME is not set' };
  }
  const codexBin = getCodexBin();
  const cleanEnv = buildCleanEnv();

  // 1. Resolve worktree and main repo; verify config.toml and sandbox isolation.
  const repo = opts.repo || resolveWorktree(cwd);
  if (!repo) {
    return { exitCode: 2, error: 'not inside a git worktree' };
  }

  if (configSetsSandboxMode(home)) {
    return { exitCode: 5, error: 'refused: ~/.codex/config.toml sets sandbox_mode' };
  }

  // Everything Codex does starts at the top: the profiles' ".env" rule only covers what is below its folder.
  const top = repo.worktree;

  const projectsArg = buildProjectsArg(repo.worktree, repo.mainRepo);
  const features = ['--disable', 'plugins', '--disable', 'apps', '-c', projectsArg];
  let permissions;
  try {
    permissions = filesystemOverride(mode, deny, readOnly, home, top);
  } catch (err) {
    return { exitCode: 5, error: `refused: ${err.message}` };
  }
  const check = (args, cwd) => {
    signal?.throwIfAborted();
    checkWorktree?.();
    return checkCodex(codexBin, args, { cwd, env: cleanEnv }, signal);
  };
  const sandboxCheck = await check([
    'sandbox', '-p', `worker-${mode}`, ...features, ...permissions, '--', '/bin/sh', '-c',
    'test -r . && ! test -r "$HOME/.codex/auth.json"',
  ], top);
  if (sandboxCheck.error || sandboxCheck.status !== 0) {
    return { exitCode: 5, error: `refused: sandbox check failed for profile worker-${mode}` };
  }

  // 2. Disable enabled MCP servers and verify none remain enabled.
  const mcpBaseArgs = ['mcp', 'list', '--json', ...features];
  const warnings = [];

  const firstMcp = await check(mcpBaseArgs, top);
  if (firstMcp.error || firstMcp.status !== 0) {
    return { exitCode: 5, error: 'refused: could not list MCP servers' };
  }
  const firstList = parseMcpList(firstMcp.stdout);
  if (!firstList) {
    return { exitCode: 5, error: 'refused: could not parse MCP server list' };
  }

  const toDisable = getEnabledMcpNames(firstList);
  const mcpFlags = [];
  if (toDisable.length > 0) {
    warnings.push(`disabling MCP servers: ${toDisable.join(', ')}`);
    for (const name of toDisable) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) return { exitCode: 5, error: 'refused: invalid MCP server name' };
      mcpFlags.push('-c', `mcp_servers.${name}.enabled=false`);
    }
    const secondMcp = await check([...mcpBaseArgs, ...mcpFlags], top);
    if (secondMcp.error || secondMcp.status !== 0) {
      return { exitCode: 5, error: 'refused: could not verify MCP servers are disabled' };
    }
    const secondList = parseMcpList(secondMcp.stdout);
    if (!secondList) {
      return { exitCode: 5, error: 'refused: could not parse MCP server list on re-check' };
    }
    const stillEnabled = getEnabledMcpNames(secondList);
    if (stillEnabled.length > 0) {
      return {
        exitCode: 5,
        error: `refused: MCP servers still enabled: ${stillEnabled.join(', ')}`,
      };
    }
  }

  // 3. Quota check.
  try {
    const q = await quota({ signal, cwd: opts.quotaCwd });
    for (const win of q.windows) {
      if (win.remaining < minQuota) {
        return {
          exitCode: 4,
          error: `quota low: ${win.label} window has ${win.remaining}% remaining (below ${minQuota}%)`,
          quota: q,
        };
      }
    }
  } catch (err) {
    if (signal) return { exitCode: 4, error: 'refused: could not read Codex quota' };
    warnings.push(`warning: could not read quota (${err.message}); continuing`);
  }

  // 4 & 5. Build prompt (never reading inside the worktree in run()) and run codex exec.
  const agyRules = readAgentSetupRules();
  const prompt = `${agyRules}\n\nYou may run commands in this folder.\n\n${brief}`;

  signal?.throwIfAborted();
  checkWorktree?.();
  beforeExec?.();
  const result = await runCodexExec({
    codexBin,
    cleanEnv,
    cwd: top,
    timeoutSec,
    mode,
    projectsArg,
    mcpFlags: [...permissions, ...mcpFlags],
    model,
    effort,
    prompt,
    signal,
  });

  if (result.exitCode === 0 && result.commands.length === 0) {
    warnings.push('warning: no commands were run; the answer may be a guess');
  }

  return { ...result, warnings };
}

function formatQuotaLine(win) {
  const reset = win.resetsAt !== null ? new Date(win.resetsAt * 1000).toISOString() : 'unknown';
  return `${win.label}\t${win.remaining}%\tresets ${reset}`;
}

async function queueRequest(socket, mode, prompt) {
  const request = JSON.stringify({ mode, prompt });
  if (Buffer.byteLength(request) > 200 * 1024) return { exitCode: 2, error: 'Codex request exceeds 200 KB' };
  const until = Date.now() + 2000;
  while (true) {
    try {
      return await new Promise((resolve, reject) => {
        const client = net.createConnection(socket);
        let reply = '';
        client.on('connect', () => client.write(request + '\n'));
        client.setEncoding('utf8').on('data', chunk => { reply += chunk; });
        client.on('error', reject);
        client.on('close', () => {
          try { resolve(JSON.parse(reply)); }
          catch { reject(new Error('helper closed without a reply')); }
        });
      });
    } catch (err) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(err.code) || Date.now() >= until) {
        return { exitCode: 1, error: `could not reach the Codex helper: ${err.message}` };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const worker = Boolean(process.env.QUEUE_WORKER);
  const socket = process.env.QUEUE_CODEX;
  if (worker && !socket) {
    process.stderr.write('Codex is off for this repo\n');
    process.exitCode = 6;
    return;
  }
  if (args[0] === 'quota' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))) {
    try {
      const result = worker ? await queueRequest(socket, 'quota', '') : { exitCode: 0, quota: await quota() };
      if (result.exitCode !== 0) {
        process.stderr.write(`${result.error}\n`);
        process.exitCode = result.exitCode;
        return;
      }
      const q = result.quota;
      if (args[1] === '--json') process.stdout.write(`${JSON.stringify(q, null, 2)}\n`);
      else for (const win of q.windows) process.stdout.write(`${formatQuotaLine(win)}\n`);
      process.exitCode = 0;
    } catch (err) {
      process.stderr.write(`error: could not read quota: ${err.message}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.length !== 2 || (args[0] !== 'read' && args[0] !== 'write') || !args[1].trim()) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  const [mode, rawBrief] = args;
  let res;
  if (worker) {
    res = await queueRequest(socket, mode, rawBrief);
  } else {
    const cwd = process.cwd();
    const repo = resolveWorktree(cwd);
    if (!repo) {
      process.stderr.write('error: not inside a git worktree\n');
      process.exitCode = 2;
      return;
    }

    const wtAgents = readWorktreeAgentsMd(repo.worktree);
    if (!wtAgents.ok) {
      process.stderr.write(`${wtAgents.error}\n`);
      process.exitCode = 5;
      return;
    }

    const brief = wtAgents.content !== null ? `${wtAgents.content}\n\n${rawBrief}` : rawBrief;
    const time = new Date().toISOString();
    process.once('exit', code => record({ time, agent: 'codex', model: getSettings().model, mode, worktree: repo.worktree, exit: code, ok: code === 0 }));
    res = await run(mode, brief, { cwd });
  }

  if (Array.isArray(res.warnings)) {
    for (const w of res.warnings) process.stderr.write(`${w}\n`);
  }

  if (res.usage) {
    const inp = res.usage.input_tokens ?? 0;
    const cached = res.usage.cached_input_tokens ?? 0;
    const out = res.usage.output_tokens ?? 0;
    process.stderr.write(`tokens: input=${inp} cached=${cached} output=${out}\n`);
  }

  if (Array.isArray(res.commands) && res.commands.length > 0) {
    for (const cmd of res.commands) process.stderr.write(`cmd: ${cmd}\n`);
  }

  if (res.exitCode !== 0) {
    if (res.timedOut) {
      process.stderr.write('error: codex timed out\n');
    } else if (res.error) {
      process.stderr.write(`${res.error}\n`);
    } else {
      for (const e of res.errorEvents || []) process.stderr.write(`error: ${e}\n`);
      for (const l of res.stderrLines || []) process.stderr.write(`${l}\n`);
      if ((!res.errorEvents || res.errorEvents.length === 0) && (!res.stderrLines || res.stderrLines.length === 0)) {
        process.stderr.write('error: codex did not produce a completed answer\n');
      }
    }
    process.exitCode = res.exitCode;
    return;
  }

  const text = res.message.endsWith('\n') ? res.message : `${res.message}\n`;
  process.stdout.write(text);
  process.exitCode = 0;
}

module.exports = { run, quota };

if (require.main === module) {
  main();
}
