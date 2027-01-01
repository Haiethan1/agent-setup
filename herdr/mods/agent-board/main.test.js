// Renders the usage block with stub elements, since gpui only exists inside herdr.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace('export default class', 'return class');

function render({ floating = false, width = 268, data = false }) {
  const texts = [], tips = [];
  const el = () => {
    const kids = [];
    const p = new Proxy({}, {
      get: (_, k) => k === 'kids' ? kids : (...a) => {
        if (k === 'child') kids.push(a[0]);
        if (k === 'tooltip') tips.push(a[0]);
        if (k === 'when' && a[0]) a[1](p);
        return p;
      },
    });
    return p;
  };
  const deps = {
    View: class {}, div: el, svg: el, v_flex: el, h_flex: el,
    home: () => '', hc: null, exec: null, appHome: () => '', checking: () => false, theme: () => ({}),
    layout: () => ({ id: 'root', children: [{ id: 'sidebar', size: { px: width } }] }),
    placement: () => floating ? { edge: 'right' } : null,
    window: () => ({ visible: false }),
  };
  const view = new (new Function(...Object.keys(deps), src)(...Object.values(deps)))();
  view.init({}, {});
  if (data) {
    view.claude = { fiveHour: { pct: 78, resetText: 'resets 1:10 PM' }, week: { pct: 96, resetText: '' } };
    view.claudeAt = Date.now() - 120000;
    view.quota = { fiveHour: null, week: { pct: 85, resetText: '' } };
  }
  const walk = (n) => typeof n === 'string' ? texts.push(n) : n && n.kids.forEach(walk);
  walk(view.render({}));
  return { text: texts.join(' '), tips: tips.join('\n') };
}

const wide = render({ data: true });
assert.strictEqual(wide.text, 'Usage left 5h week Claude 78% 96% Gemini – 85% Codex – –');
assert.match(wide.tips, /Claude · 5 hours: 78% left, resets 1:10 PM · week: 96% left · read 2m ago/);
assert.match(wide.tips, /Codex · not checked, press refresh/);

assert.strictEqual(render({}).text, 'Usage left 5h week Claude – – Gemini – – Codex – –');
// Folded: one number each, the week's when there is no 5-hour one.
assert.strictEqual(render({ data: true, width: 44 }).text, '78% 85% –');
// A floating copy ignores the sidebar width.
assert.strictEqual(render({ data: true, width: 44, floating: true }).text, wide.text);
console.log('ok');
