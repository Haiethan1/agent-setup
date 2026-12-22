// node queue.test.js
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { review, serve, hook, showDraft, list, publish, termName } = require('./queue');
const { post, hash, start } = require('./review');

const ME = 'owner';
const REPO = 'org/app';
const BASE = '1'.repeat(40);
const OLD_HEAD = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const httpError = (status, msg = `HTTP ${status}: error`) => Object.assign(new Error(msg), { stderr: `gh: ${msg} (HTTP ${status})` });
const apiStub = (routes, calls = []) => (...args) => {
  calls.push(args);
  const url = args[1] ?? '';
  for (const [match, val] of routes) {
    if (typeof match === 'string' ? url === match : match.test(url)) {
      return typeof val === 'function' ? val(args) : typeof val === 'string' ? val : JSON.stringify(val);
    }
  }
  throw new Error(`unexpected gh call: ${args.join(' ')}`);
};
const prObj = (overrides = {}) => ({
  number: 7,
  title: 'Fix bug',
  body: 'Details',
  user: { login: ME },
  assignees: [],
  requested_reviewers: [],
  additions: 10,
  deletions: 5,
  head: { sha: HEAD, ref: 'feat', repo: { full_name: REPO } },
  base: { sha: BASE, repo: { full_name: REPO } },
  ...overrides,
});
const ev = (type, actor, after) => ({ activity_type: type, actor: { login: actor }, after });
const ownerHistory = (head = HEAD) => [ev('branch_creation', ME, BASE), ev('push', ME, head)];

const prRoutes = (pr = prObj(), activity = [ownerHistory()]) => [
  ['user', { login: ME }],
  [`repos/${REPO}/pulls/7`, pr],
  [`repos/${REPO}/issues/7/timeline?per_page=100`, [[]]],
  [`repos/${REPO}/activity?ref=refs%2Fheads%2Ffeat&per_page=100`, activity],
];

const mkDraft = (stateDir, name, meta, body, { posted } = {}) => {
  const dir = path.join(stateDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  if (body !== null) fs.writeFileSync(path.join(dir, 'draft.md'), body);
  if (posted) fs.writeFileSync(path.join(dir, 'posted'), posted);
  return dir;
};

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-home-'));
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-app-'));
  const oldHome = process.env.HOME;
  const oldUserProfile = process.env.USERPROFILE;
  const oldPin = process.env.REVIEW_PIN;
  const oldPath = process.env.PATH;

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.REVIEW_PIN;

  const configDir = path.join(home, '.config');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'agent-queue.json'), JSON.stringify({ repos: { App: appDir } }));
  const stateDir = path.join(home, '.claude', 'review-drafts');

  try {
    // 1. review('App#7'): hc argv, space chosen by name not folder, refusals
    {
      const hcCalls = [];
      const sh = (cmd, args) => {
        if (cmd === 'gh' && args[0] === 'repo') return JSON.stringify({ nameWithOwner: REPO });
        if (cmd === 'herdr-app' && args[0] === 'ls') {
          return JSON.stringify({
            spaces: [
              { id: 'sp-folder-match', name: 'Other', folder: appDir },
              { id: 'sp-named-app', name: 'App', folder: '/elsewhere' },
            ],
          });
        }
        if (cmd === 'hc' && args[0] === 'run') {
          hcCalls.push(args);
          return '';
        }
        throw new Error(`unexpected sh: ${cmd} ${args.join(' ')}`);
      };
      const out = review('App#7', sh, apiStub(prRoutes()));
      assert.match(out, /Review App #7/);
      assert.strictEqual(hcCalls.length, 1);
      const args = hcCalls[0];
      for (const flag of ['--name', '--no-parent', '--outlive-parent']) {
        assert.ok(args.includes(flag), `missing ${flag}`);
      }
      const labelIdx = args.indexOf('--label');
      assert.ok(labelIdx !== -1 && args[labelIdx + 1] === 'herdr.space=sp-named-app');
      const dashIdx = args.indexOf('--');
      assert.ok(dashIdx !== -1);
      const after = args.slice(dashIdx + 1);
      assert.ok(after.includes(`REVIEW_PIN=${REPO}#7@${HEAD}`));
      assert.match(after.at(-1), /post nothing/);
      const rcIdx = after.indexOf('--remote-control');
      assert.ok(rcIdx !== -1 && after[rcIdx + 1] === 'Review App #7');

      // Not involved => throws and no hc run happens
      const refusedHc = [];
      const shRefused = (cmd, args) => {
        if (cmd === 'hc') refusedHc.push(args);
        return sh(cmd, args);
      };
      const strangerPr = prObj({ user: { login: 'stranger' } });
      assert.throws(() => review('App#7', shRefused, apiStub(prRoutes(strangerPr))), /refused/);
      assert.strictEqual(refusedHc.length, 0);

      // Unknown repo and malformed specs throw
      assert.throws(() => review('Unknown#7', sh, apiStub([])), /unknown repo/);
      for (const bad of ['App#7; ls', 'App', 'App#0']) {
        assert.throws(() => review(bad, sh, apiStub([])), /usage/);
      }
    }

    // 2. herdr-app failing (window closed) uses cached space id
    {
      const hcCalls = [];
      const sh = (cmd, args) => {
        if (cmd === 'gh' && args[0] === 'repo') return JSON.stringify({ nameWithOwner: REPO });
        if (cmd === 'herdr-app') throw new Error('window closed');
        if (cmd === 'hc' && args[0] === 'run') {
          hcCalls.push(args);
          return '';
        }
        throw new Error(`unexpected sh: ${cmd} ${args.join(' ')}`);
      };
      review('App#7', sh, apiStub(prRoutes()));
      assert.strictEqual(hcCalls.length, 1);
      const labelIdx = hcCalls[0].indexOf('--label');
      assert.ok(labelIdx !== -1 && hcCalls[0][labelIdx + 1] === 'herdr.space=sp-named-app');
    }

    // 3. serve(): starts one server per repo with onFailure: 'block'; second run skips live
    {
      const hcRuns = [];
      const sh1 = (cmd, args) => {
        if (cmd === 'hc' && args[0] === 'ls') return JSON.stringify([]);
        if (cmd === 'herdr-app' && args[0] === 'ls') return JSON.stringify({ spaces: [{ id: 'sp-named-app', name: 'App' }] });
        if (cmd === 'hc' && args[0] === 'run') { hcRuns.push(args); return ''; }
        throw new Error(`unexpected sh: ${cmd} ${args.join(' ')}`);
      };
      assert.deepStrictEqual(serve(sh1), ['App']);
      assert.strictEqual(hcRuns.length, 1);
      const after = hcRuns[0].slice(hcRuns[0].indexOf('--') + 1);
      assert.strictEqual(after[0], 'claude');
      assert.strictEqual(after[1], 'remote-control');
      assert.strictEqual(after[after.indexOf('--spawn') + 1], 'same-dir'); // without it, first start stops to ask
      const settingsIdx = after.indexOf('--settings');
      assert.ok(settingsIdx !== -1);
      const settingsFile = after[settingsIdx + 1];
      assert.strictEqual(fs.existsSync(settingsFile), true);
      const cfg = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      const hookDefs = Object.values(cfg.hooks).flatMap(arr => arr.flatMap(entry => entry.hooks));
      assert.strictEqual(cfg.disableAllHooks, false);
      assert.ok(hookDefs.length > 0);
      for (const h of hookDefs) assert.strictEqual(h.onFailure, 'block');

      const hcRuns2 = [];
      const sh2 = (cmd, args) => {
        if (cmd === 'hc' && args[0] === 'ls') return JSON.stringify([{ name: termName('rc', 'App'), agent: 'claude' }]);
        if (cmd === 'herdr-app' && args[0] === 'ls') return JSON.stringify({ spaces: [{ id: 'sp-named-app', name: 'App' }] });
        if (cmd === 'hc' && args[0] === 'run') { hcRuns2.push(args); return ''; }
        throw new Error(`unexpected sh: ${cmd} ${args.join(' ')}`);
      };
      assert.deepStrictEqual(serve(sh2), []);
      assert.strictEqual(hcRuns2.length, 0);

      // the name came back as a shell: killed, then started
      const calls = [];
      const sh3 = (cmd, args) => {
        if (cmd === 'hc' && args[0] === 'ls') return JSON.stringify([{ name: termName('rc', 'App'), agent: 'zsh' }]);
        if (cmd === 'hc') { calls.push(args[0]); if (args[0] === 'kill') throw new Error('t9 was removed'); return ''; }
        return sh2(cmd, args);
      };
      assert.deepStrictEqual(serve(sh3), ['App']);
      assert.deepStrictEqual(calls, ['kill', 'run']);
    }

    // 4. hook(): PreToolUse allow/deny, SessionStart context, CLI invalid stdin exits 2
    {
      const decision = ev => hook(ev).hookSpecificOutput.permissionDecision;
      assert.strictEqual(decision({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'queue review App#7' } }), 'allow');
      for (const cmd of [
        'queue review App#7; gh pr view 7',
        'queue review App#7 && ls',
        'queue review App#7\nls',
        'queue post App#7',
        'gh pr view 7',
      ]) {
        assert.strictEqual(decision({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } }), 'deny', `should deny: ${cmd}`);
      }
      assert.strictEqual(decision({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: 'queue review App#7' } }), 'deny');
      assert.strictEqual(decision({ hook_event_name: 'PreToolUse', tool_name: 'REPL', tool_input: { command: 'queue review App#7' } }), 'deny');

      const startOut = hook({ hook_event_name: 'SessionStart', cwd: appDir });
      assert.match(startOut.hookSpecificOutput.additionalContext, /App/);

      const child = spawnSync(process.execPath, [path.join(__dirname, 'queue.js'), 'hook'], {
        input: 'not valid json',
        encoding: 'utf8',
      });
      assert.strictEqual(child.status, 2);
    }

    // 5. showDraft: block only for prompt 'draft' with a valid pin
    {
      const pin = `${REPO}#7@${HEAD}`;
      mkDraft(stateDir, `org-app-7-${HEAD.slice(0, 7)}`, { repo: REPO, number: 7, head: HEAD }, 'Draft text here');
      const res = showDraft({ prompt: 'draft' }, pin);
      assert.ok(res);
      assert.strictEqual(res.decision, 'block');
      assert.strictEqual(res.reason, 'Draft text here');
      assert.strictEqual(showDraft({ prompt: 'other' }, pin), null);
      assert.strictEqual(showDraft({ prompt: 'draft' }, 'bad-pin'), null);
      assert.strictEqual(showDraft({ prompt: 'draft' }, ''), null);
      assert.strictEqual(showDraft({ prompt: 'draft' }, `${REPO}#7@${HEAD.slice(0, 7)}`), null);
    }

    // 6. list(false) vs list(true), skipping posted and missing draft.md
    {
      fs.rmSync(stateDir, { recursive: true, force: true });
      const waitingBody = 'SUPER SECRET DRAFT BODY';
      mkDraft(stateDir, `org-app-7-${HEAD.slice(0, 7)}`, { repo: REPO, number: 7, head: HEAD }, waitingBody);
      mkDraft(stateDir, `org-app-8-${HEAD.slice(0, 7)}`, { repo: REPO, number: 8, head: HEAD }, 'POSTED BODY', { posted: 'https://example.com/c/1' });
      mkDraft(stateDir, `org-app-9-${HEAD.slice(0, 7)}`, { repo: REPO, number: 9, head: HEAD }, null);

      const nonTty = list(false);
      assert.strictEqual(nonTty.includes(waitingBody), false);
      assert.match(nonTty, /org\/app#7/);
      assert.strictEqual(nonTty.includes('org/app#8'), false);
      assert.strictEqual(nonTty.includes('org/app#9'), false);

      const tty = list(true);
      assert.strictEqual(tty.includes(waitingBody), true);
      assert.strictEqual(tty.includes('POSTED BODY'), false);
      assert.strictEqual(tty.includes('org/app#8'), false);
      assert.strictEqual(tty.includes('org/app#9'), false);
    }

    // 7. publish: tty check, stale head, picks current head, 'n', changed during confirm, 'y', second publish refused
    {
      fs.rmSync(stateDir, { recursive: true, force: true });
      const oldBody = 'Older draft body\n';
      const curBody = 'Current draft body\n';
      const oldDir = mkDraft(stateDir, `org-app-7-${OLD_HEAD.slice(0, 7)}`, { repo: REPO, number: 7, head: OLD_HEAD }, oldBody);

      // Refuses without tty
      await assert.rejects(() => publish('App#7', { tty: false, api: apiStub([]), confirm: async () => 'y' }), /terminal/);

      // Refuses and posts nothing when only an older-head draft exists
      const staleCalls = [];
      const staleApi = apiStub([[`repos/${REPO}/pulls/7`, { head: { sha: HEAD } }]], staleCalls);
      await assert.rejects(() => publish('App#7', { tty: true, api: staleApi, confirm: async () => 'y' }), /older commit/);
      assert.strictEqual(staleCalls.some(c => c[1].includes('/comments')), false);

      // Two dirs exist: picks current head's draft
      const curDir = mkDraft(stateDir, `org-app-7-${HEAD.slice(0, 7)}`, { repo: REPO, number: 7, head: HEAD }, curBody);

      // Answer 'n' posts nothing
      const noCalls = [];
      const noApi = apiStub([[`repos/${REPO}/pulls/7`, { head: { sha: HEAD } }]], noCalls);
      assert.strictEqual(await publish('App#7', { tty: true, api: noApi, confirm: async () => 'n' }), 'Not posted.');
      assert.strictEqual(noCalls.some(c => c[1].includes('/comments')), false);

      // Draft file changed during confirm => refused
      const changeCalls = [];
      const changeApi = apiStub([[`repos/${REPO}/pulls/7`, { head: { sha: HEAD } }]], changeCalls);
      await assert.rejects(() => publish('App#7', {
        tty: true,
        api: changeApi,
        confirm: async () => {
          fs.writeFileSync(path.join(curDir, 'draft.md'), 'Tampered body\n');
          return 'y';
        },
      }), /not the text/);
      assert.strictEqual(changeCalls.some(c => c[1].includes('/comments')), false);
      fs.writeFileSync(path.join(curDir, 'draft.md'), curBody);

      // Hidden control characters: refused, nothing posted
      fs.writeFileSync(path.join(curDir, 'draft.md'), 'body ' + String.fromCharCode(0x9b) + '2J');
      await assert.rejects(() => publish('App#7', { tty: true, api: noApi, confirm: async () => 'y' }), /control characters/);
      assert.strictEqual(noCalls.some(c => c[1].includes('/comments')), false);
      fs.writeFileSync(path.join(curDir, 'draft.md'), curBody);

      // Answer 'y' posts exact shown body once
      const okCalls = [];
      const okApi = apiStub([
        [`repos/${REPO}/pulls/7`, { head: { sha: HEAD } }],
        [`repos/${REPO}/issues/7/comments`, 'https://github.com/org/app/pull/7#issuecomment-42\n'],
      ], okCalls);
      const postedUrl = await publish('App#7', { tty: true, api: okApi, confirm: async () => 'y' });
      assert.strictEqual(postedUrl, 'https://github.com/org/app/pull/7#issuecomment-42');
      const commentPosts = okCalls.filter(c => c[1] === `repos/${REPO}/issues/7/comments`);
      assert.strictEqual(commentPosts.length, 1);
      assert.deepStrictEqual(commentPosts[0], ['api', `repos/${REPO}/issues/7/comments`, '-f', `body=${curBody}`, '-q', '.html_url']);

      // Second publish refused (current draft already posted; only oldDir left)
      await assert.rejects(() => publish('App#7', { tty: true, api: okApi, confirm: async () => 'y' }), /older commit/);
      assert.ok(fs.existsSync(oldDir));
    }

    // 8. review.js start() REVIEW_PIN behavior and post() refusing a second post
    {
      const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-bin-'));
      const marker = path.join(fakeBin, 'claude-ran');
      fs.writeFileSync(path.join(fakeBin, 'claude'), `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`, { mode: 0o755 });
      process.env.PATH = `${fakeBin}${path.delimiter}${oldPath}`;
      try {
        // Pin for this PR to OLD_HEAD while fake PR head is newer HEAD (mine:true path)
        process.env.REVIEW_PIN = `${REPO}#7@${OLD_HEAD}`;
        const pinnedApi = apiStub([
          ...prRoutes(prObj({ head: { sha: HEAD, ref: 'feat', repo: { full_name: REPO } } }), [ownerHistory(OLD_HEAD)]),
          [`repos/${REPO}/activity?ref=refs%2Fheads%2Fdevelop&per_page=100`, [[ev('branch_creation', ME, BASE)]]],
          [`repos/${REPO}/compare/${BASE}...${OLD_HEAD}`, '+const x = 1;\n'],
          [/contents\//, () => { throw httpError(404, 'Not Found'); }],
        ]);
        const pinnedRes = await start(`${REPO}#7`, undefined, pinnedApi);
        assert.strictEqual(pinnedRes.head, OLD_HEAD);
        assert.strictEqual(pinnedRes.mine, true);
        assert.strictEqual(fs.existsSync(marker), false);

        // Pin for another PR is ignored
        process.env.REVIEW_PIN = `other/repo#99@${OLD_HEAD}`;
        const unpinnedApi = apiStub([
          ...prRoutes(prObj({ head: { sha: HEAD, ref: 'feat', repo: { full_name: REPO } } }), [ownerHistory(HEAD)]),
          [`repos/${REPO}/activity?ref=refs%2Fheads%2Fdevelop&per_page=100`, [[ev('branch_creation', ME, BASE)]]],
          [`repos/${REPO}/compare/${BASE}...${HEAD}`, '+const x = 1;\n'],
          [/contents\//, () => { throw httpError(404, 'Not Found'); }],
        ]);
        const unpinnedRes = await start(`${REPO}#7`, undefined, unpinnedApi);
        assert.strictEqual(unpinnedRes.head, HEAD);
        assert.strictEqual(unpinnedRes.mine, true);
        assert.strictEqual(fs.existsSync(marker), false);
      } finally {
        delete process.env.REVIEW_PIN;
        process.env.PATH = oldPath;
        fs.rmSync(fakeBin, { recursive: true, force: true });
      }

      // review.js post() refuses a second post
      const postDir = mkDraft(stateDir, 'post-twice-test', { repo: REPO, number: 7, head: HEAD }, 'Review body\n');
      const approved = hash('Review body\n');
      const postApi = apiStub([
        [`repos/${REPO}/pulls/7`, { head: { sha: HEAD } }],
        [`repos/${REPO}/issues/7/comments`, 'https://github.com/org/app/pull/7#issuecomment-99\n'],
      ]);
      assert.strictEqual(post(postApi, postDir, approved), 'https://github.com/org/app/pull/7#issuecomment-99');
      assert.throws(() => post(postApi, postDir, approved), /already posted/);
    }

    console.log('ok');
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
    if (oldPin === undefined) delete process.env.REVIEW_PIN; else process.env.REVIEW_PIN = oldPin;
    process.env.PATH = oldPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
})().catch(e => {
  console.error(e);
  process.exit(1);
});
