// node claude/queue/agents-view.test.js
require('./test-home');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { agentsView, formatText, defaultRepos } = require('./agents-view');
const q = require('./queue'), w = require('./workers');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-view-test-'));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function main() {
  withTemp(dir => {
    const home = path.join(dir, 'home'), state = path.join(home, '.claude', 'queue');
    const root = path.join(dir, 'copy'), repos = path.join(dir, 'repos');
    const settings = path.join(state, 'settings.json');
    for (const value of [undefined, 12, 'relative', path.join(dir, 'missing'), repos]) {
      write(settings, JSON.stringify({ repos_dir: value }));
      if (value === repos) fs.mkdirSync(repos);
      assert.throws(() => w.reposDir(state), e => e instanceof q.Refused && e.message.includes(settings) && e.message.includes('repos_dir'));
      assert.deepStrictEqual(defaultRepos(root, home), [root]);
    }
    for (const name of Object.keys(q.REPOS)) fs.mkdirSync(path.join(repos, name, '.git'), { recursive: true });
    write(settings, JSON.stringify({ repos_dir: repos }));
    assert.strictEqual(w.reposDir(state), fs.realpathSync(repos));
    assert.ok(defaultRepos(root, home).includes(path.join(fs.realpathSync(repos), Object.keys(q.REPOS)[0])));
    assert.ok(w.guarded({ home, root, repos, env: { PATH: '' } }).folders.includes(path.join(repos, 'agent-setup')));
  });
  withTemp(dir => {
    const home = path.join(dir, 'home');
    const root = path.join(dir, 'root');
    const repo = path.join(dir, 'repo');
    const SECRET = 'SUPER_SECRET_TOKEN_VALUE_12345';

    // Wrapper defaults
    write(path.join(root, 'claude/skills/antigravity/scripts/agy-run.sh'), 'model="${AGY_MODEL:-gemini-helium-medium}"\n');
    write(path.join(root, 'claude/skills/antigravity/scripts/agy-tab.sh'), 'model="${AGY_MODEL:-gemini-helium-medium}"\n');
    write(path.join(root, 'claude/skills/codex/scripts/codex-run.js'), "const model = process.env.CODEX_MODEL ?? 'gpt-6.1-terra';\n");
    write(path.join(root, 'agy/AGENTS.md'), '# Worker rules\n');

    // Instruction files (~/.codex/AGENTS.md and repo/CLAUDE.md are missing on purpose)
    const inc = path.join(root, 'claude/CLAUDE.md');
    write(path.join(home, '.claude/CLAUDE.md'), `@${inc}\n`);
    write(inc, '# Global\n@RTK.md\n');
    write(path.join(root, 'claude/RTK.md'), '# RTK\n');
    write(path.join(home, '.gemini/config/AGENTS.md'), `@[Worker rules](${path.join(root, 'agy/AGENTS.md')})\n`);
    write(path.join(repo, 'AGENTS.md'), '# Repo\n');

    // Skills (shared + Claude-only)
    write(path.join(home, '.claude/skills/shared/SKILL.md'), 'ok\n');
    write(path.join(home, '.gemini/config/skills/shared/SKILL.md'), 'ok\n');
    write(path.join(home, '.agents/skills/shared/SKILL.md'), 'ok\n');
    write(path.join(home, '.claude/skills/claude-only/SKILL.md'), 'ok\n');

    // Settings: user secret + broken JSON in repo settings.json + leftover AGY_MODEL override in repo settings.local.json
    write(path.join(home, '.claude/settings.json'), JSON.stringify({
      env: { ANTHROPIC_API_KEY: SECRET, MODEL_API_KEY: SECRET, CLAUDE_MODEL: 'claude-sonnet-4-6' },
      model: 'opus',
      apiKeyHelper: SECRET,
    }));
    write(path.join(repo, '.claude/settings.json'), `{ "env": { "API_KEY": "${SECRET}" `);
    write(path.join(repo, '.claude/settings.local.json'), JSON.stringify({
      env: { AGY_MODEL: 'gemini-argon-high', SECRET_KEY: SECRET },
    }));

    const view = agentsView(home, [repo], { root });
    const text = formatText(view);
    const json = JSON.stringify(view, null, 2);

    // 1. Secret value never appears in either format.
    assert.ok(!text.includes(SECRET), 'secret leaked in text output');
    assert.ok(!json.includes(SECRET), 'secret leaked in JSON output');

    // 2. Per-repo model override and non-gemini-helium AGY_MODEL are flagged.
    assert.ok(view.flags.some(f => f.kind === 'repo-model-override' && f.message.includes('AGY_MODEL=gemini-argon-high')));
    assert.ok(view.flags.some(f => f.kind === 'agy-model' && f.message.includes('gemini-argon-high')));

    // 3. Missing instruction files and broken settings file are reported without crashing.
    assert.ok(view.flags.some(f => f.kind === 'missing-instruction' && f.message.includes(path.join(home, '.codex/AGENTS.md'))));
    // With no CLAUDE.md, Claude Code reads AGENTS.md: nothing is missing.
    assert.deepStrictEqual(view.repos[0].instructions['Claude Code'].map(f => f.path), [path.join(repo, 'AGENTS.md')]);
    assert.ok(!view.flags.some(f => f.message.includes(path.join(repo, 'CLAUDE.md'))));
    assert.strictEqual(view.repos[0].settings[0].status, 'error');
    assert.strictEqual(view.repos[0].settings[0].reason, 'invalid JSON');

    // 4. Skill mismatch flagged; Claude @-include resolved.
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message.includes('claude-only')));
    assert.ok(!view.flags.some(f => f.kind === 'skill-mismatch' && f.message.includes('shared')));
    const claudeInst = view.agents.find(a => a.name === 'Claude Code').instructions;
    assert.strictEqual(claudeInst.length, 3);
    assert.ok(claudeInst.every(f => f.status === 'ok'));

    // 5. Text output shows MODEL values and wrapper defaults.
    assert.ok(text.includes('CLAUDE_MODEL=claude-sonnet-4-6, model=opus'));
    assert.ok(text.includes('gemini-helium-medium'));
    assert.ok(text.includes('gpt-6.1-terra'));
    assert.ok(text.includes('plugin skills are not listed'));
  });

  // Findings 1–4: repo skills + mismatches, @ import parsing, repo CLAUDE.md imports + loops, own repo not flagged.
  withTemp(dir => {
    const home = path.join(dir, 'home');
    const root = path.join(dir, 'agent-setup');
    const repo = path.join(dir, 'my-repo');

    write(path.join(home, '.claude/CLAUDE.md'), [
      'Read @~/notes/top.md please.',
      'Ignore `@inline-ignored.md` and email@example.com.',
      '```',
      '@fenced-ignored.md',
      '```',
      '~~~',
      '@tilde-fenced-ignored.md',
      '~~~',
      'Inline ```@not-fence.md``` then @~/notes/after.md.',
    ].join('\n'));
    write(path.join(home, 'notes/top.md'), 'See @sub/rel.md and `` `@double-inline.md` ``.\n');
    write(path.join(home, 'notes/sub/rel.md'), '# Relative\n');
    write(path.join(home, 'notes/after.md'), '# After\n');
    write(path.join(home, '.gemini/config/AGENTS.md'), '# G\n');
    write(path.join(home, '.codex/AGENTS.md'), '# C\n');
    write(path.join(root, 'agy/AGENTS.md'), '# W\n');

    // Repo with CLAUDE.md importing AGENTS.md (which contains an inline @scope/pkg and loops back to CLAUDE.md) + missing import.
    write(path.join(repo, 'CLAUDE.md'), '@AGENTS.md\nAlso see @missing-doc.md.\n');
    write(path.join(repo, 'AGENTS.md'), 'Uses `@scope/pkg` and loops to @CLAUDE.md.\n');

    // Repo skills: shared in both, claude-only in .claude/skills, agents-only in .agents/skills.
    write(path.join(repo, '.claude/skills/repo-shared/SKILL.md'), 'ok\n');
    write(path.join(repo, '.agents/skills/repo-shared/SKILL.md'), 'ok\n');
    write(path.join(repo, '.claude/skills/repo-claude/SKILL.md'), 'ok\n');
    write(path.join(repo, '.agents/skills/repo-agents/SKILL.md'), 'ok\n');

    const view = agentsView(home, [root, repo], { root });
    const text = formatText(view);
    const json = JSON.parse(JSON.stringify(view));

    // 1. Repo skills in text, JSON, and mismatch flags.
    const rv = json.repos.find(r => r.name === 'my-repo');
    assert.deepStrictEqual(rv.skills['Claude Code'].skills, ['repo-claude', 'repo-shared']);
    assert.deepStrictEqual(rv.skills['Gemini via agy'].skills, ['repo-agents', 'repo-shared']);
    assert.deepStrictEqual(rv.skills.Codex.skills, ['repo-agents', 'repo-shared']);
    assert.ok(text.includes('Claude Code skills (2): repo-claude, repo-shared'));
    assert.ok(text.includes('Gemini via agy skills (2): repo-agents, repo-shared'));
    assert.ok(text.includes('Codex skills (2): repo-agents, repo-shared'));
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message === 'my-repo: repo-claude: only in Claude Code'));
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message === 'my-repo: repo-agents: only in Gemini via agy, Codex'));
    assert.ok(!view.flags.some(f => f.kind === 'skill-mismatch' && f.message.includes('repo-shared')));

    // 2. Claude @ imports: ~/ expansion, mid-line, relative to containing file, code ignored.
    const claudePaths = view.agents.find(a => a.name === 'Claude Code').instructions.map(f => path.basename(f.path));
    assert.deepStrictEqual(claudePaths, ['CLAUDE.md', 'top.md', 'rel.md', 'after.md']);
    assert.ok(!view.flags.some(f => /ignored|example\.com|not-fence/.test(f.message)));

    // 3. Repo CLAUDE.md follows @AGENTS.md, guards import loop, ignores inline @scope/pkg, flags missing import.
    const repoClaude = rv.instructions['Claude Code'];
    assert.deepStrictEqual(repoClaude.map(f => [path.basename(f.path), f.status]), [
      ['CLAUDE.md', 'ok'], ['AGENTS.md', 'ok'], ['missing-doc.md', 'missing'],
    ]);
    assert.ok(view.flags.some(f => f.kind === 'missing-instruction' && f.message.includes(path.join(repo, 'missing-doc.md'))));
    assert.ok(!view.flags.some(f => f.message.includes('@scope/pkg')));

    // 4. Own repo (agent-setup) has no root CLAUDE.md/AGENTS.md: still listed, not flagged for missing instruction files.
    assert.ok(json.repos.some(r => r.name === 'agent-setup'));
    assert.ok(text.includes('== Repo: agent-setup'));
    assert.ok(!view.flags.some(f => f.kind === 'missing-instruction' && f.message.startsWith('agent-setup (')));
  });

  // Reviewer fixes 1-6 (one assertion group each, temp dirs only).
  withTemp(dir => {
    const home = path.join(dir, 'home');
    const root = path.join(dir, 'agent-setup');
    const manifestRepo = path.join(dir, 'manifest-repo');
    const dotClaudeRepo = path.join(dir, 'dot-claude-repo');
    const TOML_SECRET = 'TOML_SECRET_NEVER_PRINT_999';

    write(path.join(home, '.gemini/config/AGENTS.md'), '# G\n');
    write(path.join(home, '.codex/AGENTS.md'), '# C\n');
    write(path.join(root, 'agy/AGENTS.md'), '# W\n');
    write(path.join(root, 'claude/skills/codex/scripts/codex-run.js'), "const model = process.env.CODEX_MODEL ?? 'gpt-6.1-terra';\n");

    // 1. .agents/skills.json resolves relative to repo root, honors exclude, listed for Gemini with Codex note.
    write(path.join(manifestRepo, 'AGENTS.md'), '# M\n');
    write(path.join(manifestRepo, 'CLAUDE.md'), '# M\n');
    write(path.join(manifestRepo, '.claude/skills/keep-me/SKILL.md'), 'ok\n');
    write(path.join(manifestRepo, '.claude/skills/deploy-nas/SKILL.md'), 'ok\n');
    write(path.join(manifestRepo, '.agents/skills.json'), JSON.stringify({
      entries: [{ path: '.claude/skills', exclude: ['deploy-nas'] }],
    }));

    // 2. Codex user skills from ~/.agents/skills included in listing and user mismatch check.
    write(path.join(home, '.agents/skills/codex-only-shared/SKILL.md'), 'ok\n');

    // 3. .claude/CLAUDE.md (without root CLAUDE.md) and CLAUDE.local.md loaded with imports; absence not flagged.
    write(path.join(dotClaudeRepo, 'AGENTS.md'), '# D\n');
    write(path.join(dotClaudeRepo, '.claude/CLAUDE.md'), '@sub.md\n');
    write(path.join(dotClaudeRepo, '.claude/sub.md'), '# Sub\n');
    write(path.join(dotClaudeRepo, 'CLAUDE.local.md'), '@local-note.txt\n');
    write(path.join(dotClaudeRepo, 'local-note.txt'), '# Local\n');

    // 4. Codex direct default model read only from top-level model before first [section].
    write(path.join(home, '.codex/config.toml'), [
      `api_key = "${TOML_SECRET}"`,
      'model = "gpt-5.4-direct"',
      '[profiles.other]',
      `model = "${TOML_SECRET}"`,
    ].join('\n'));

    // 5. Symlink to .env refused via realpathSync; other files are listed but not opened.
    const envTarget = path.join(dir, '.env');
    write(envTarget, '@should-not-follow.md\nSECRET=1\n');
    fs.symlinkSync(envTarget, path.join(manifestRepo, 'innocent.md'));
    write(path.join(manifestRepo, 'script.js'), '@also-not-followed.md\n');
    for (let i = 1; i <= 5; i++) write(path.join(manifestRepo, `hop${i}.md`), `@hop${i + 1}.md\n`);
    write(path.join(manifestRepo, 'readme.markdown'), '# Md\n');
    write(path.join(manifestRepo, 'NOEXT'), '@not-followed-either.md\n');
    write(path.join(manifestRepo, 'CLAUDE.md'), '@innocent.md\n@script.js\n@readme.markdown\n@NOEXT\nAsk @someone about @types/node.\n@hop1.md\n');

    // 6. Own repo: top-level missing AGENTS.md not flagged, missing import from existing CLAUDE.md still flagged.
    write(path.join(root, 'CLAUDE.md'), '@missing-from-root.md\n');

    const view = agentsView(home, [root, manifestRepo, dotClaudeRepo], { root });
    const text = formatText(view);
    const json = JSON.stringify(view);

    // Assert 1
    const mv = view.repos.find(r => r.name === 'manifest-repo');
    assert.deepStrictEqual(mv.skills['Gemini via agy'].skills, ['keep-me']);
    assert.ok(text.includes('Codex note: .agents/skills.json not checked for Codex'));

    // Assert 2
    assert.deepStrictEqual(view.agents.find(a => a.name === 'Codex').skills, ['codex-only-shared']);
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message === 'codex-only-shared: only in Gemini via agy, Codex'));

    // Assert 3
    const dv = view.repos.find(r => r.name === 'dot-claude-repo');
    assert.deepStrictEqual(dv.instructions['Claude Code'].map(f => [path.basename(f.path), f.status]), [
      ['CLAUDE.md', 'ok'], ['sub.md', 'ok'], ['CLAUDE.local.md', 'ok'], ['local-note.txt', 'ok'],
    ]);
    assert.ok(!view.flags.some(f => f.kind === 'missing-instruction' && f.message.startsWith('dot-claude-repo (')));

    // Assert 4
    assert.ok(text.includes('default (codex started directly): gpt-5.4-direct'));
    assert.ok(!text.includes(TOML_SECRET) && !json.includes(TOML_SECRET));

    // Assert 5
    const mi = mv.instructions['Claude Code'];
    assert.deepStrictEqual(mi.map(f => [path.basename(f.path), f.status]), [
      ['CLAUDE.md', 'ok'], ['innocent.md', 'error'], ['script.js', 'ok'], ['readme.markdown', 'ok'], ['NOEXT', 'ok'],
      ['hop1.md', 'ok'], ['hop2.md', 'ok'], ['hop3.md', 'ok'], ['hop4.md', 'ok'],
    ]);
    assert.ok(mi.find(f => path.basename(f.path) === 'innocent.md').reason === '.env skipped');
    assert.ok(!view.flags.some(f => /script\.js|followed|someone|types/.test(f.message)));

    // Assert 6
    assert.ok(view.flags.some(f => f.kind === 'missing-instruction' && f.message.includes(path.join(root, 'missing-from-root.md'))));
    assert.ok(!view.flags.some(f => f.kind === 'missing-instruction' && f.message.endsWith(path.join(root, 'AGENTS.md'))));
  });

  // Review fixes: user+repo skill union, Codex counted for .agents/skills with manifest, hop-depth revisit, folder mention skipped.
  withTemp(dir => {
    const home = path.join(dir, 'home');
    const root = path.join(dir, 'agent-setup');
    const repo = path.join(dir, 'combo-repo');

    write(path.join(home, '.gemini/config/AGENTS.md'), '# G\n');
    write(path.join(home, '.codex/AGENTS.md'), '# C\n');
    write(path.join(root, 'agy/AGENTS.md'), '# W\n');

    // 1. Skill in Claude user dir + repo .agents/skills is usable by all three agents in the repo.
    write(path.join(home, '.claude/skills/global-claude/SKILL.md'), 'ok\n');
    write(path.join(repo, '.agents/skills/global-claude/SKILL.md'), 'ok\n');

    // 2. Repo with .agents/skills.json still counts .agents/skills for Codex; manifest-only overlap is skipped for Codex.
    write(path.join(repo, '.claude/skills/keep-me/SKILL.md'), 'ok\n');
    write(path.join(repo, '.claude/skills/deploy-nas/SKILL.md'), 'ok\n');
    write(path.join(repo, '.agents/skills/manifest-agents/SKILL.md'), 'ok\n');
    write(path.join(repo, '.agents/skills.json'), JSON.stringify({
      entries: [{ path: '.claude/skills', exclude: ['deploy-nas'] }],
    }));

    // 3. File first reached at hop 0 is re-read when reached again with hops left.
    write(path.join(repo, 'AGENTS.md'), '# A\n');
    write(path.join(repo, 'CLAUDE.md'), 'Ask @claude to look.\n@h1.md\n@shared-deep.md\n');
    write(path.join(repo, 'h1.md'), '@h2.md\n');
    write(path.join(repo, 'h2.md'), '@h3.md\n');
    write(path.join(repo, 'h3.md'), '@shared-deep.md\n');
    write(path.join(repo, 'shared-deep.md'), '@after-shared.md\n');
    write(path.join(repo, 'after-shared.md'), '# After\n');

    // 4. Extensionless prose matching a folder (@claude next to claude/) is ignored.
    fs.mkdirSync(path.join(repo, 'claude'), { recursive: true });

    const view = agentsView(home, [repo], { root });
    const rv = view.repos[0];

    // Assert 1
    assert.ok(!view.flags.some(f => f.kind === 'skill-mismatch' && f.message.startsWith('combo-repo: global-claude')));

    // Assert 2
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message === 'combo-repo: manifest-agents: only in Gemini via agy, Codex'));
    assert.ok(!view.flags.some(f => f.kind === 'skill-mismatch' && f.message.startsWith('combo-repo: keep-me')));
    assert.ok(view.flags.some(f => f.kind === 'skill-mismatch' && f.message === 'combo-repo: deploy-nas: only in Claude Code'));

    // Assert 3
    const names = rv.instructions['Claude Code'].map(f => path.basename(f.path));
    assert.deepStrictEqual(names, ['CLAUDE.md', 'h1.md', 'h2.md', 'h3.md', 'shared-deep.md', 'after-shared.md']);

    // Assert 4
    assert.ok(!names.includes('claude'));
    assert.ok(!view.flags.some(f => f.kind === 'missing-instruction' && f.message.includes(path.join(repo, 'claude'))));
  });

  console.log('ok');
}

main();
