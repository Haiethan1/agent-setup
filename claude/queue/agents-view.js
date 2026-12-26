#!/usr/bin/env node
// Report what instruction files, skills, and MODEL settings each agent sees on disk.
// Usage: node claude/queue/agents-view.js [--json]
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { REPOS } = require('./queue');

const ROOT = path.resolve(__dirname, '..', '..');
const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const isEnvName = p => /^\.env(\.|$)/i.test(path.basename(p));
function isEnvFile(p) {
  if (isEnvName(p)) return true;
  try { return isEnvName(fs.realpathSync(p)); } catch { return false; }
}
// Only these are opened to look for more imports; an extensionless file could be a private key.
const isText = p => ['.md', '.markdown', '.txt'].includes(path.extname(p).toLowerCase());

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

// Claude Code follows imports four hops deep.
function readIncludes(file, { markdown = false, home = os.homedir(), hops = 4 } = {}, seen = new Map()) {
  if (isEnvFile(file)) return [{ path: file, status: 'error', reason: '.env skipped' }];
  let key = path.resolve(file);
  try { key = fs.realpathSync(file); } catch {}
  const info = checkFile(file);
  const isDir = () => { try { return fs.statSync(file).isDirectory(); } catch { return false; } };
  if (!path.extname(file) && (info.status === 'missing' || (info.reason === 'not a file' && isDir()))) return []; // prose such as @someone, @types/node, or @claude next to claude/
  if (info.status !== 'ok') return [info];
  const prev = seen.get(key);
  if (prev !== undefined && hops <= prev) return [];
  seen.set(key, hops);
  if (!isText(file) || !isText(key)) return prev === undefined ? [{ ...info, reason: 'not opened to look for imports' }] : [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return prev === undefined ? [{ path: file, status: 'error', reason: e.code || 'unreadable' }] : []; }
  const out = prev === undefined ? [info] : [];
  if (!hops) return out;
  const next = { markdown, home, hops: hops - 1 };
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const fm = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) fence = null;
      continue;
    }
    if (fm && !(fm[1][0] === '`' && fm[2].includes('`'))) { fence = fm[1]; continue; }
    if (markdown) {
      const m = line.match(/^@\[[^\]]*\]\(([^)]+)\)/);
      if (m) out.push(...readIncludes(path.resolve(path.dirname(file), m[1].trim()), next, seen));
      continue;
    }
    const stripped = line.replace(/(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g, ' ');
    for (const m of stripped.matchAll(/(?:^|[\s(])@([^\s"'()<>[\]]+)/g)) {
      const raw = m[1].replace(/[.,:;!?]+$/, '');
      if (!raw) continue;
      const target = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.resolve(path.dirname(file), raw);
      out.push(...readIncludes(target, next, seen));
    }
  }
  return out;
}

function flagSkillMismatches(entries, flag, prefix = '', only = null) {
  const allSkills = [...new Set(only ?? entries.flatMap(a => a.skills))].sort();
  for (const skill of allSkills) {
    const known = entries.filter(a => !a.unknown?.(skill));
    const has = known.filter(a => a.skills.includes(skill)).map(a => a.name);
    if (has.length < known.length) flag('skill-mismatch', `${prefix}${skill}: only in ${has.join(', ')}`);
  }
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

function readSkillsJson(repoDir) {
  const file = path.join(repoDir, '.agents', 'skills.json');
  if (isEnvFile(file)) return { sources: [{ path: file, status: 'error', reason: '.env skipped' }], skills: [], hasManifest: true };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    return e.code === 'ENOENT' ? { sources: [], skills: [], hasManifest: false }
      : { sources: [{ path: file, status: 'error', reason: e.code || 'unreadable' }], skills: [], hasManifest: true };
  }
  let data;
  try { data = JSON.parse(text); } catch { return { sources: [{ path: file, status: 'error', reason: 'invalid JSON' }], skills: [], hasManifest: true }; }
  if (!data || !Array.isArray(data.entries)) return { sources: [{ path: file, status: 'error', reason: 'invalid skills.json' }], skills: [], hasManifest: true };
  const skills = new Set(), sources = [{ path: file, status: 'ok' }];
  for (const entry of data.entries) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
    const exclude = new Set(Array.isArray(entry.exclude) ? entry.exclude : []);
    const sub = listSkills([path.resolve(repoDir, entry.path)]);
    sources.push(...sub.sources);
    for (const s of sub.skills) if (!exclude.has(s)) skills.add(s);
  }
  return { sources, skills: [...skills].sort(), hasManifest: true };
}

function readCodexModel(file) {
  if (isEnvFile(file)) return { path: file, status: 'error', reason: '.env skipped', model: null };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    return { path: file, status: e.code === 'ENOENT' ? 'missing' : 'error', ...(e.code !== 'ENOENT' && { reason: e.code || 'unreadable' }), model: null };
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*model\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/);
    if (m) return { path: file, status: 'ok', model: m[1] ?? m[2] };
  }
  return { path: file, status: 'error', reason: 'default not found', model: null };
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
    { name: 'Claude Code', instructions: readIncludes(path.join(home, '.claude', 'CLAUDE.md'), { home }),
      ...listSkills([path.join(home, '.claude', 'skills')]), defaults: {} },
    { name: 'Gemini via agy', instructions: readIncludes(path.join(home, '.gemini', 'config', 'AGENTS.md'), { markdown: true, home }),
      ...listSkills([path.join(home, '.gemini', 'config', 'skills'), path.join(home, '.agents', 'skills')]),
      defaults: { 'agy-run.sh': wrappers['agy-run.sh'], 'agy-tab.sh': wrappers['agy-tab.sh'] } },
    { name: 'Codex', instructions: [checkFile(path.join(home, '.codex', 'AGENTS.md')), checkFile(path.join(root, 'agy', 'AGENTS.md'))],
      ...listSkills([path.join(home, '.agents', 'skills')]),
      defaults: { 'codex-run.js': wrappers['codex-run.js'], 'codex started directly': readCodexModel(path.join(home, '.codex', 'config.toml')) } },
  ];
  for (const a of agents) for (const f of a.instructions) if (f.status !== 'ok') flag('missing-instruction', `${a.name}: ${f.status} ${f.path}`);

  flagSkillMismatches(agents, flag);

  const settings = ['settings.json', 'settings.local.json'].map(n => readModelEnv(path.join(home, '.claude', n)));
  for (const s of settings) if ('AGY_MODEL' in s.models) checkAgy(s.path, s.models.AGY_MODEL);

  const repoViews = repos.map(dir => {
    const isOwnRepo = path.resolve(dir) === path.resolve(root);
    const claudeMain = path.join(dir, 'CLAUDE.md');
    const claudeDot = path.join(dir, '.claude', 'CLAUDE.md');
    const claudeLocal = path.join(dir, 'CLAUDE.local.md');
    const agentsMain = path.join(dir, 'AGENTS.md');
    const claudeSeen = new Map();
    const claudeMainInst = readIncludes(claudeMain, { home }, claudeSeen);
    const claudeDotInst = checkFile(claudeDot).status === 'missing' ? [] : readIncludes(claudeDot, { home }, claudeSeen);
    const claudeLocalInst = checkFile(claudeLocal).status === 'missing' ? [] : readIncludes(claudeLocal, { home }, claudeSeen);
    const hasOtherDoc = claudeDotInst.length > 0 || claudeLocalInst.length > 0;
    // With none of its own files, Claude Code reads AGENTS.md.
    const readsAgents = claudeMainInst[0]?.status === 'missing' && !hasOtherDoc && checkFile(agentsMain).status === 'ok';
    const instructions = {
      'Claude Code': [
        ...(readsAgents ? readIncludes(agentsMain, { home }) : hasOtherDoc && claudeMainInst[0]?.status === 'missing' ? [] : claudeMainInst),
        ...claudeDotInst,
        ...claudeLocalInst,
      ],
      'Gemini via agy': readIncludes(agentsMain, { markdown: true, home }),
      Codex: [checkFile(agentsMain, { noSymlink: true })],
    };
    const topLevelMissing = new Set([claudeMain, agentsMain]);
    for (const [agent, files] of Object.entries(instructions)) {
      files.forEach((f, i) => {
        if (f.status !== 'ok' && !(isOwnRepo && i === 0 && f.status === 'missing' && topLevelMissing.has(f.path))) {
          flag('missing-instruction', `${path.basename(dir)} (${agent}): ${f.status} ${f.path}`);
        }
      });
    }
    const claudeSkills = listSkills([path.join(dir, '.claude', 'skills')]);
    const agentsSkills = listSkills([path.join(dir, '.agents', 'skills')]);
    const manifestSkills = readSkillsJson(dir);
    const geminiSkills = {
      sources: [...agentsSkills.sources, ...manifestSkills.sources],
      skills: [...new Set([...agentsSkills.skills, ...manifestSkills.skills])].sort(),
    };
    const codexSkills = manifestSkills.hasManifest
      ? { ...agentsSkills, note: '.agents/skills.json not checked for Codex (undocumented)' }
      : agentsSkills;
    const userSkills = Object.fromEntries(agents.map(a => [a.name, a.skills]));
    const skills = { 'Claude Code': claudeSkills, 'Gemini via agy': geminiSkills, Codex: codexSkills };
    const manifestBad = manifestSkills.hasManifest && manifestSkills.sources.some(s => s.status === 'error');
    const manifestSet = new Set(manifestSkills.skills);
    const effective = Object.entries(skills).map(([name, s]) => {
      const merged = [...new Set([...userSkills[name], ...s.skills])];
      return { name, skills: merged, unknown: s.note ? skill => !merged.includes(skill) && (manifestBad || manifestSet.has(skill)) : null };
    });
    flagSkillMismatches(effective, flag, `${path.basename(dir)}: `, Object.values(skills).flatMap(s => s.skills));
    const repoSettings = ['settings.json', 'settings.local.json'].map(n => readModelEnv(path.join(dir, '.claude', n)));
    for (const s of repoSettings) {
      for (const [k, v] of Object.entries(s.models)) {
        flag('repo-model-override', `${s.path}: ${k}=${v}`);
        if (k === 'AGY_MODEL') checkAgy(s.path, v);
      }
    }
    return { path: dir, name: path.basename(dir), instructions, skills, settings: repoSettings };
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
    out.push(`  skills (${a.skills.length}): ${a.skills.join(', ') || '(none)'}`);
    if (a.name !== 'Codex') out.push('  note: plugin skills are not listed');
    for (const s of a.sources) if (s.status !== 'ok') out.push(`  skills dir: ${fmtFile(s)}`);
    for (const [name, w] of Object.entries(a.defaults)) out.push(`  default (${name}): ${w.model ?? `[${w.status}${w.reason ? `: ${w.reason}` : ''}]`}`);
  }
  out.push('== User settings ==', ...view.settings.map(s => `  ${fmtModels(s)}`));
  for (const r of view.repos) {
    out.push(`== Repo: ${r.name} (${r.path}) ==`);
    for (const [agent, files] of Object.entries(r.instructions)) for (const f of files) out.push(`  ${agent}: ${fmtFile(f)}`);
    for (const [agent, s] of Object.entries(r.skills)) {
      out.push(`  ${agent} skills (${s.skills.length}): ${s.skills.join(', ') || '(none)'}`);
      if (s.note) out.push(`  ${agent} note: ${s.note}`);
      for (const d of s.sources) if (d.status === 'error') out.push(`  ${agent} skills dir: ${fmtFile(d)}`);
    }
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
