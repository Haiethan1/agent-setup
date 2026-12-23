// node check-registered.js: exits 1, naming them, when settings.json lacks a hook listed in ../settings.hooks.json.
const fs = require('fs'), os = require('os'), path = require('path');

const covers = (matcher, tool) => {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(tool); } catch { return false; }
};
const script = command => /[\w-]+\.js/.exec(command)[0];

function problems(file) {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\u{FEFF}/u, ''));
  } catch (e) {
    return [`cannot read ${file} (${e.code || 'not valid JSON'})`];
  }
  if (settings?.disableAllHooks) return [`disableAllHooks is set in ${file}`];
  const have = [].concat(settings?.hooks?.PreToolUse ?? []);
  const wanted = require('../settings.hooks.json').hooks.PreToolUse;
  return wanted.flatMap(({ matcher, hooks }) => hooks.filter(want => !have.some(entry =>
    covers(entry?.matcher, matcher) && [].concat(entry?.hooks ?? []).some(h => h?.type === 'command' &&
      String(h.command).replace(/\\/g, '/').includes(`hooks/${script(want.command)}`) &&
      (!want.onFailure || h.onFailure === want.onFailure))))
    .map(want => `${script(want.command)} is not registered (PreToolUse, matcher ${matcher}${want.onFailure ? `, onFailure ${want.onFailure}` : ''})`));
}

if (require.main === module) {
  const found = problems(path.join(os.homedir(), '.claude', 'settings.json'));
  for (const p of found) console.error(p);
  process.exit(found.length ? 1 : 0);
}
