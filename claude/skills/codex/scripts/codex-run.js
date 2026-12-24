#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ALLOWED_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR'];
const QUOTA_TIMEOUT_MS = 20000;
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

function quota() {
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
    let child;
    let timer;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (child && !child.killed) {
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
      child = spawn(codexBin, ['app-server'], {
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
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
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.on('close', (code) => {
      if (buf.trim()) handleLine(buf);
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

function runCodexExec({ codexBin, cleanEnv, cwd, timeoutSec, mode, projectsArg, mcpFlags, model, effort, prompt }) {
  return new Promise((resolve) => {
    const argv = [
      '-e',
      'alarm shift; exec @ARGV',
      String(Math.ceil(timeoutSec) + 10), // later than our own timer, which lets Codex clean up
      codexBin,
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
      child = spawn('perl', argv, {
        cwd,
        env: cleanEnv,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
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

    const killGroup = (sig) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };

    // Codex runs each command in its own process group, which only Codex can stop: ask it first.
    // shortcut: a wrapper killed outright leaves only the perl alarm, which can orphan a running command.
    let graceTimer;
    const stop = () => {
      killGroup('SIGTERM');
      graceTimer ??= setTimeout(() => killGroup('SIGKILL'), 5000);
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
      killGroup('SIGKILL'); // whatever is left in Codex's own group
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

async function run(mode, brief, opts = {}) {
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
  const repo = resolveWorktree(cwd);
  if (!repo) {
    return { exitCode: 2, error: 'not inside a git worktree' };
  }

  if (configSetsSandboxMode(home)) {
    return { exitCode: 5, error: 'refused: ~/.codex/config.toml sets sandbox_mode' };
  }

  // Everything Codex does starts at the top: the profiles' ".env" rule only covers what is below its folder.
  const top = repo.worktree;

  const sandboxCheck = spawnSync(
    codexBin,
    [
      'sandbox',
      '-p',
      `worker-${mode}`,
      '--',
      '/bin/sh',
      '-c',
      'test -r . && ! test -r "$HOME/.codex/auth.json"',
    ],
    { cwd: top, env: cleanEnv, encoding: 'utf8', timeout: 60000 }
  );
  if (sandboxCheck.error || sandboxCheck.status !== 0) {
    return { exitCode: 5, error: `refused: sandbox check failed for profile worker-${mode}` };
  }

  // 2. Disable enabled MCP servers and verify none remain enabled.
  const projectsArg = buildProjectsArg(repo.worktree, repo.mainRepo);
  const mcpBaseArgs = ['mcp', 'list', '--json', '--disable', 'plugins', '--disable', 'apps', '-c', projectsArg];
  const warnings = [];

  const firstMcp = spawnSync(codexBin, mcpBaseArgs, { cwd: top, env: cleanEnv, encoding: 'utf8', timeout: 60000 });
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
      mcpFlags.push('-c', `mcp_servers.${name}.enabled=false`);
    }
    const secondMcp = spawnSync(codexBin, [...mcpBaseArgs, ...mcpFlags], {
      cwd: top,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 60000,
    });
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
    const q = await quota();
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
    warnings.push(`warning: could not read quota (${err.message}); continuing`);
  }

  // 4 & 5. Build prompt (never reading inside the worktree in run()) and run codex exec.
  const agyRules = readAgentSetupRules();
  const prompt = `${agyRules}\n\nYou may run commands in this folder.\n\n${brief}`;

  const result = await runCodexExec({
    codexBin,
    cleanEnv,
    cwd: top,
    timeoutSec,
    mode,
    projectsArg,
    mcpFlags,
    model,
    effort,
    prompt,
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

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === 'quota' || (args.length === 2 && args[0] === 'quota' && args[1] === '--json')) {
    const asJson = args[1] === '--json';
    try {
      const q = await quota();
      if (asJson) {
        process.stdout.write(`${JSON.stringify(q, null, 2)}\n`);
      } else {
        for (const win of q.windows) {
          process.stdout.write(`${formatQuotaLine(win)}\n`);
        }
      }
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
  const cwd = process.cwd();
  const repo = resolveWorktree(cwd);
  if (!repo) {
    process.stderr.write('error: not inside a git worktree\n');
    process.exitCode = 2;
    return;
  }

  // CLI reads worktree AGENTS.md (refusing symlinks outside the worktree).
  const wtAgents = readWorktreeAgentsMd(repo.worktree);
  if (!wtAgents.ok) {
    process.stderr.write(`${wtAgents.error}\n`);
    process.exitCode = 5;
    return;
  }

  const brief = wtAgents.content !== null ? `${wtAgents.content}\n\n${rawBrief}` : rawBrief;
  const res = await run(mode, brief, { cwd });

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
