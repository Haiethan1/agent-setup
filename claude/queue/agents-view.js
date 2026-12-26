#!/usr/bin/env node
// Report what instruction files, skills, and MODEL settings each agent sees on disk.
// Usage: node claude/queue/agents-view.js [--json]
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { REPOS } = require('./queue');

const ROOT = path.resolve(__dirname, '..', '..');
const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const isEnvFile = p => /^\.env(\.|$)/i.test(path.basename(p));

function defaultRepos(root = ROOT) {
  let base;
  try {
    const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    base = path.dirname(path.dirname(common));
  } catch { base = path.dirname(root); }
  return [...new Set([root, ...Object.keys(REPOS).map(name => path.join(base, name))])];
}

function checkFile(file, { noSymlink = false } = {}) {
  try {
    if (noSymlink && fs.lstatSync(file).isSymbolicLink()) return { path: file, status: 'error', reason: 'symlink refused' };
    return fs.statSync(file).isFile() ? { path: file, status: 'ok' } : { path: file, status: 'error', reason: 'not a file' };
  } catch (e) {
    return e.code === 'ENOENT' ? { path: file, status: 'missing' } : { path: file, status: 'error', reason: e.code || 'unreadable' };
  }
}

function readIncludes(file, { markdown = false } = {}, seen = new Set()) {
  if (isEnvFile(file)) return [{ path: file, status: 'error', reason: '.env skipped' }];
  const info = checkFile(file);
  if (info.status !== 'ok') return [info];
  let key = path.resolve(file);
  try { key = fs.realpathSync(file); } catch {}
  if (seen.has(key)) return [];
  seen.add(key);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return [{ path: file, status: 'error', reason: e.code || 'unreadable' }]; }
  const out = [info];
  for (const line of text.split(/\r?\n/)) {
    const m = markdown ? line.match(/^@\[[^\]]*\]\(([^)]+)\)/) : line.match(/^@(\S.*)$/);
    if (!m) continue;
    const target = path.resolve(path.dirname(file), m[1].trim());
    out.push(...readIncludes(target, { markdown }, seen));
  }
  return out;
}

function listSkills(dirs) {
  const skills = new Set(), sources = [];
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      sources.push({ path: dir, status: e.code === 'ENOENT' ? 'missing' : 'error', ...(e.code !== 'ENOENT' && { reason: e.code || 'unreadable' }) });
      continue;
    }
    sources.push({ path: dir, status: 'ok' });
    for (const entry of entries) {
      const md = path.join(dir, entry.name, 'SKILL.md');
      try { if (fs.statSync(md).isFile()) skills.add(entry.name); } catch {}
    }
  }
  return { sources, skills: [...skills].sort() };
}

function readModelEnv(file) {
  if (isEnvFile(file)) return { path: file, status: 'error', reason: '.env skipped', models: {} };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { return { path: file, status: e.code === 'ENOENT' ? 'missing' : 'error', ...(e.code !== 'ENOENT' && { reason: e.code || 'unreadable' }), models: {} }; }
  let data;
  try { data = JSON.parse(text); } catch { return { path: file, status: 'error', reason: 'invalid JSON', models: {} }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { path: file, status: 'error', reason: 'invalid JSON', models: {} };
  const models = {};
  if (data.env && typeof data.env === 'object' && !Array.isArray(data.env)) {
    // Ends with, not contains: MODEL_API_KEY is a secret.
    for (const [k, v] of Object.entries(data.env)) if (/(^|_)MODEL$/.test(k)) models[k] = String(v);
  }
  if (typeof data.model === 'string') models.model = data.model;
  return { path: file, status: 'ok', models };
}

function readWrapperModel(file, re) {
  try {
    const m = fs.readFileSync(file, 'utf8').match(re);
    return m ? { path: file, status: 'ok', model: m[1] } : { path: file, status: 'error', reason: 'default not found', model: null };
  } catch (e) {
    return { path: file, status: e.code === 'ENOENT' ? 'missing' : 'error', ...(e.code !== 'ENOENT' && { reason: e.code || 'unreadable' }), model: null };
  }
}

function agentsView(home = os.homedir(), repos = defaultRepos(), { root = ROOT } = {}) {
  const flags = [];
  const flag = (kind, message) => flags.push({ kind, message: clean(message) });
  const checkAgy = (label, model) => {
    if (model && !model.startsWith('gemini-helium-')) flag('agy-model', `${label}: AGY_MODEL is ${model} (expected gemini-helium-*)`);
  };

  const wrappers = {
    'agy-run.sh': readWrapperModel(path.join(root, 'claude/skills/antigravity/scripts/agy-run.sh'), /model="\$\{AGY_MODEL:-([^"}]+)\}"/),
    'agy-tab.sh': readWrapperModel(path.join(root, 'claude/skills/antigravity/scripts/agy-tab.sh'), /model="\$\{AGY_MODEL:-([^"}]+)\}"/),
    'codex-run.js': readWrapperModel(path.join(root, 'claude/skills/codex/scripts/codex-run.js'), /process\.env\.CODEX_MODEL\s*\?\?\s*'([^']+)'/),
  };
  for (const [name, w] of Object.entries(wrappers)) if (name.startsWith('agy-')) checkAgy(name, w.model);

  const agents = [
    { name: 'Claude Code', instructions: readIncludes(path.join(home, '.claude', 'CLAUDE.md')),
      ...listSkills([path.join(home, '.claude', 'skills')]), defaults: {} },
    { name: 'Gemini via agy', instructions: readIncludes(path.join(home, '.gemini', 'config', 'AGENTS.md'), { markdown: true }),
      ...listSkills([path.join(home, '.gemini', 'config', 'skills'), path.join(home, '.agents', 'skills')]),
      defaults: { 'agy-run.sh': wrappers['agy-run.sh'], 'agy-tab.sh': wrappers['agy-tab.sh'] } },
    { name: 'Codex', instructions: [checkFile(path.join(home, '.codex', 'AGENTS.md')), checkFile(path.join(root, 'agy', 'AGENTS.md'))],
      sources: [], skills: null, defaults: { 'codex-run.js': wrappers['codex-run.js'] } },
  ];
  for (const a of agents) for (const f of a.instructions) if (f.status !== 'ok') flag('missing-instruction', `${a.name}: ${f.status} ${f.path}`);

  const withSkills = agents.filter(a => Array.isArray(a.skills));
  const allSkills = [...new Set(withSkills.flatMap(a => a.skills))].sort();
  for (const skill of allSkills) {
    const has = withSkills.filter(a => a.skills.includes(skill)).map(a => a.name);
    if (has.length < withSkills.length) flag('skill-mismatch', `${skill}: only in ${has.join(', ')}`);
  }

  const settings = ['settings.json', 'settings.local.json'].map(n => readModelEnv(path.join(home, '.claude', n)));
  for (const s of settings) if ('AGY_MODEL' in s.models) checkAgy(s.path, s.models.AGY_MODEL);

  const repoViews = repos.map(dir => {
    const instructions = {
      'Claude Code': checkFile(path.join(dir, 'CLAUDE.md')),
      'Gemini via agy': checkFile(path.join(dir, 'AGENTS.md')),
      Codex: checkFile(path.join(dir, 'AGENTS.md'), { noSymlink: true }),
    };
    for (const [agent, f] of Object.entries(instructions)) if (f.status !== 'ok') flag('missing-instruction', `${path.basename(dir)} (${agent}): ${f.status} ${f.path}`);
    const repoSettings = ['settings.json', 'settings.local.json'].map(n => readModelEnv(path.join(dir, '.claude', n)));
    for (const s of repoSettings) {
      for (const [k, v] of Object.entries(s.models)) {
        flag('repo-model-override', `${s.path}: ${k}=${v}`);
        if (k === 'AGY_MODEL') checkAgy(s.path, v);
      }
    }
    return { path: dir, name: path.basename(dir), instructions, settings: repoSettings };
  });

  return { agents, settings, repos: repoViews, flags };
}

function fmtFile(f) { return `${f.path} [${f.status}${f.reason ? `: ${f.reason}` : ''}]`; }
function fmtModels(s) {
  const entries = Object.entries(s.models).map(([k, v]) => `${k}=${v}`);
  return `${fmtFile(s)}${entries.length ? ` ${entries.join(', ')}` : ''}`;
}
function formatText(view) {
  const out = [];
  for (const a of view.agents) {
    out.push(`== ${a.name} ==`);
    for (const f of a.instructions) out.push(`  instruction: ${fmtFile(f)}`);
    out.push(a.skills === null ? '  skills: (no documented skills folder)' : `  skills (${a.skills.length}): ${a.skills.join(', ') || '(none)'}`);
    for (const s of a.sources) if (s.status !== 'ok') out.push(`  skills dir: ${fmtFile(s)}`);
    for (const [name, w] of Object.entries(a.defaults)) out.push(`  default (${name}): ${w.model ?? `[${w.status}${w.reason ? `: ${w.reason}` : ''}]`}`);
  }
  out.push('== User settings ==', ...view.settings.map(s => `  ${fmtModels(s)}`));
  for (const r of view.repos) {
    out.push(`== Repo: ${r.name} (${r.path}) ==`);
    for (const [agent, f] of Object.entries(r.instructions)) out.push(`  ${agent}: ${fmtFile(f)}`);
    for (const s of r.settings) out.push(`  ${fmtModels(s)}`);
  }
  out.push('== Flags ==', ...(view.flags.length ? view.flags.map(f => `  [${f.kind}] ${f.message}`) : ['  none']));
  return out.map(clean).join('\n');
}

module.exports = { agentsView, formatText, defaultRepos };

if (require.main === module) {
  const view = agentsView();
  console.log(process.argv.includes('--json') ? JSON.stringify(view, null, 2) : formatText(view));
}
