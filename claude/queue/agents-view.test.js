// node claude/queue/agents-view.test.js
require('./test-home');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { agentsView, formatText } = require('./agents-view');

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
    const home = path.join(dir, 'home');
    const root = path.join(dir, 'root');
    const repo = path.join(dir, 'repo');
    const SECRET = 'SUPER_SECRET_TOKEN_VALUE_12345';

    // Wrapper defaults
    write(path.join(root, 'claude/skills/antigravity/scripts/agy-run.sh'), 'model="${AGY_MODEL:-gemini-helium-medium}"\n');
    write(path.join(root, 'claude/skills/antigravity/scripts/agy-tab.sh'), 'model="${AGY_MODEL:-gemini-helium-medium}"\n');
    write(path.join(root, 'claude/skills/codex/scripts/codex-run.js'), "const model = process.env.CODEX_MODEL ?? 'gpt-6.1-terra';\n");
    write(path.join(root, 'agy/AGENTS.md'), '# Worker rules\n');

    // Instruction files (intentionally leave ~/.codex/AGENTS.md and repo/CLAUDE.md missing)
    const inc = path.join(root, 'claude/CLAUDE.md');
    write(path.join(home, '.claude/CLAUDE.md'), `@${inc}\n`);
    write(inc, '# Global\n@RTK.md\n');
    write(path.join(root, 'claude/RTK.md'), '# RTK\n');
    write(path.join(home, '.gemini/config/AGENTS.md'), `@[Worker rules](${path.join(root, 'agy/AGENTS.md')})\n`);
    write(path.join(repo, 'AGENTS.md'), '# Repo\n');

    // Skills (shared + Claude-only)
    write(path.join(home, '.claude/skills/shared/SKILL.md'), 'ok\n');
    write(path.join(home, '.gemini/config/skills/shared/SKILL.md'), 'ok\n');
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
    assert.ok(view.flags.some(f => f.kind === 'missing-instruction' && f.message.includes(path.join(repo, 'CLAUDE.md'))));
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

  console.log('ok');
}

main();
