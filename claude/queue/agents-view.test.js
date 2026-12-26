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
  });

  console.log('ok');
}

main();
