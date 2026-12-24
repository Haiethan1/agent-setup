// node claude/queue/status.test.js
require('./test-home');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { status, listed, lock } = require('./queue');

const OWNER = 'Haiethan1';
const MARK = '<!-- queue-status -->';
const T0 = '2026-11-30T10:00:00Z';
const T1 = '2026-12-01T10:00:00Z';
const T2 = '2026-12-02T10:00:00Z';
const T3 = '2026-12-03T10:00:00Z';
const T4 = '2026-12-04T10:00:00Z';

function makeIssue(number, opts = {}) {
  const labels = opts.labels ?? ['agent:ready'];
  const labelEvents = opts.labelEvents ?? labels.map(name => ({
    __typename: 'LabeledEvent',
    createdAt: opts.approvedAt ?? T2,
    actor: { login: opts.labelActor ?? OWNER },
    label: { name, updatedAt: T0 },
  }));
  const renameEvents = opts.renameEvents ?? [];
  return {
    number,
    title: opts.title ?? `Issue ${number}`,
    state: opts.state ?? 'OPEN',
    stateReason: opts.stateReason ?? null,
    body: opts.body ?? '',
    author: opts.author !== undefined ? opts.author : { login: OWNER },
    editor: opts.editor !== undefined ? opts.editor : null,
    lastEditedAt: opts.lastEditedAt ?? null,
    labels: { nodes: labels.map(name => ({ name })) },
    assignees: { nodes: (opts.assignees ?? []).map(login => ({ login })) },
    subIssues: { totalCount: opts.subIssues ?? 0 },
    blockedBy: { nodes: (opts.blockedBy ?? []).map(b => ({
      number: b.number,
      state: b.state ?? 'OPEN',
      stateReason: b.stateReason ?? null,
      repository: { name: b.repo ?? 'ValorantApp' },
    })) },
    closedByPullRequestsReferences: { nodes: (opts.prs ?? []).map(p => ({
      number: p.number,
      state: p.state ?? 'OPEN',
    })) },
    timelineItems: { nodes: labelEvents },
    renames: { nodes: renameEvents },
  };
}

function makeWorld(mutate = () => {}) {
  const world = {
    me: OWNER,
    repos: {
      ValorantApp: {
        issues: {
          179: makeIssue(179, { title: 'Roadmap', body: '## Releases\n1. #100\n', labels: [] }),
          100: makeIssue(100, { title: 'Release 1', body: '## Up next\n', labels: [] }),
        },
        comments: {},
      },
      'party-games': {
        issues: {
          1: makeIssue(1, { title: 'Roadmap', body: '## Releases\n1. #10\n', labels: [] }),
          10: makeIssue(10, { title: 'Release 1', body: '## Up next\n', labels: [] }),
        },
        comments: {},
      },
    },
    failGraphql: null,
    calls: [],
    createdComments: [],
    patchedComments: [],
  };
  mutate(world);
  return world;
}

function addIssue(world, repo, issue, { listInRelease } = {}) {
  world.repos[repo].issues[issue.number] = issue;
  if (listInRelease !== undefined) {
    const rel = world.repos[repo].issues[listInRelease];
    rel.body += `1. #${issue.number}\n`;
  }
}

function fakeGh(world) {
  return (...args) => {
    world.calls.push(args);
    const [cmd, ...rest] = args;
    if (cmd === 'api' && rest[0] === 'user') {
      return JSON.stringify({ login: world.me });
    }
    if (cmd === 'api' && rest[0] === 'graphql') {
      assert.strictEqual(rest[1], '-f');
      const q = rest[2].replace(/^query=/, '');
      const m = q.match(/repository\(owner:"([^"]+)",name:"([^"]+)"\)\{(.*)\}$/s);
      assert.ok(m, `unexpected graphql query: ${q}`);
      const [, owner, name, fields] = m;
      assert.strictEqual(owner, OWNER);
      if (world.failGraphql && world.failGraphql(name, fields)) throw new Error(`HTTP 500 for ${name}`);
      const repo = world.repos[name];
      if (!repo) throw new Error(`unknown repo ${name}`);
      if (fields.includes('labels:["agent:ready"]')) {
        const nodes = Object.values(repo.issues)
          .filter(i => i.state === 'OPEN' && i.labels.nodes.some(l => l.name === 'agent:ready'))
          .map(i => ({ number: i.number }));
        return JSON.stringify({ data: { repository: { issues: { totalCount: nodes.length, nodes } } } });
      }
      const data = {};
      for (const match of fields.matchAll(/i(\d+):\s*issue\(number:(\d+)\)/g)) {
        const num = Number(match[2]);
        data[`i${match[1]}`] = repo.issues[num] || null;
      }
      return JSON.stringify({ data: { repository: data } });
    }
    if (cmd === 'api' && typeof rest[0] === 'string') {
      const url = rest[0];
      const listMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/issues\/(\d+)\/comments\?per_page=100$/);
      if (listMatch) {
        assert.deepStrictEqual(rest.slice(1), ['--paginate', '--slurp']);
        const [, repo, num] = listMatch;
        return JSON.stringify([world.repos[repo].comments[num] || []]);
      }
      const createMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/issues\/(\d+)\/comments$/);
      if (createMatch) {
        assert.strictEqual(rest[1], '-f');
        assert.ok(rest[2].startsWith('body='));
        const body = rest[2].slice(5);
        world.createdComments.push({ repo: createMatch[1], issue: Number(createMatch[2]), body, args });
        return '{}';
      }
      const patchMatch = url.match(/^repos\/Haiethan1\/([^/]+)\/issues\/comments\/(\d+)$/);
      if (patchMatch) {
        assert.strictEqual(rest[1], '-X');
        assert.strictEqual(rest[2], 'PATCH');
        assert.strictEqual(rest[3], '-f');
        assert.ok(rest[4].startsWith('body='));
        const body = rest[4].slice(5);
        world.patchedComments.push({ repo: patchMatch[1], commentId: Number(patchMatch[2]), body, args });
        return '{}';
      }
    }
    throw new Error(`unexpected gh args: ${JSON.stringify(args)}`);
  };
}

async function runStatus(world, { comment = false, state, settings } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-status-test-'));
  try {
    if (typeof state === 'string') fs.writeFileSync(path.join(dir, 'state.json'), state);
    else if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    if (typeof settings === 'string') fs.writeFileSync(path.join(dir, 'settings.json'), settings);
    else if (settings) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
    const logs = [];
    const out = await status({ comment }, { login: () => fakeGh(world), log: e => logs.push(e), dir });
    const stateAfter = fs.existsSync(path.join(dir, 'state.json')) ? fs.readFileSync(path.join(dir, 'state.json'), 'utf8') : null;
    return { ...out, logs, stateAfter };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function wouldRunOrder(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(l => l.startsWith('Would run,'));
  if (start < 0) return [];
  const out = [];
  for (const line of lines.slice(start + 1)) {
    const m = line.match(/^\s+\d+\.\s+(\S+)/);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

async function main() {
  // 1. Approval: only agent:ready whose latest labeled event is by Haiethan1;
  //    removed then re-added by another account is ignored;
  //    bug/urgent added by another account do not make an urgent bug.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { title: 'Approved by owner' }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, {
        title: 'Re-added by other',
        labels: ['agent:ready'],
        labelEvents: [
          { __typename: 'LabeledEvent', createdAt: T1, actor: { login: OWNER }, label: { name: 'agent:ready', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T2, actor: { login: 'stranger' }, label: { name: 'agent:ready', updatedAt: T0 } },
        ],
      }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103, {
        title: 'Fake urgent bug',
        labels: ['agent:ready', 'bug', 'urgent'],
        labelEvents: [
          { __typename: 'LabeledEvent', createdAt: T1, actor: { login: OWNER }, label: { name: 'agent:ready', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T2, actor: { login: 'stranger' }, label: { name: 'bug', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T2, actor: { login: 'stranger' }, label: { name: 'urgent', updatedAt: T0 } },
        ],
      }));
      addIssue(w, 'ValorantApp', makeIssue(104, {
        title: 'Owner bug stranger urgent',
        labels: ['agent:ready', 'bug', 'urgent'],
        labelEvents: [
          { __typename: 'LabeledEvent', createdAt: T1, actor: { login: OWNER }, label: { name: 'agent:ready', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T1, actor: { login: OWNER }, label: { name: 'bug', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T2, actor: { login: 'stranger' }, label: { name: 'urgent', updatedAt: T0 } },
        ],
      }), { listInRelease: 100 });
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#101', 'ValorantApp#104']);
    assert.match(out.text, /ValorantApp#102\s+agent:ready was not added by Haiethan1/);
    assert.match(out.text, /ValorantApp#103\s+not in the active release, and not an urgent bug/);
    assert.match(out.text, /ValorantApp#104\s+next in the active release/);
  }

  // 2. Must be listed in the active release, or have both bug and urgent.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:ready'] }));
      addIssue(w, 'ValorantApp', makeIssue(102, { labels: ['agent:ready', 'bug'] }));
      addIssue(w, 'ValorantApp', makeIssue(103, { labels: ['agent:ready', 'urgent'] }));
      addIssue(w, 'ValorantApp', makeIssue(104, { labels: ['agent:ready', 'bug', 'urgent'] }));
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#104']);
    assert.match(out.text, /ValorantApp#101\s+not in the active release, and not an urgent bug/);
    assert.match(out.text, /ValorantApp#102\s+not in the active release, and not an urgent bug/);
    assert.match(out.text, /ValorantApp#103\s+not in the active release, and not an urgent bug/);
    assert.match(out.text, /ValorantApp#104\s+urgent bug/);
  }

  // 3. First open release is active; a later one is not used while it is open; closing it moves to the next.
  {
    const w = makeWorld(w => {
      w.repos.ValorantApp.issues[179].body = '## Releases\n1. #100\n2. #200\n';
      w.repos.ValorantApp.issues[200] = makeIssue(200, { title: 'Release 2', body: '## Up next\n1. #201\n', labels: [] });
      addIssue(w, 'ValorantApp', makeIssue(101), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(201));
    });
    const first = await runStatus(w);
    assert.strictEqual(first.ok, true);
    assert.match(first.text, /ValorantApp: active release #100 Release 1/);
    assert.deepStrictEqual(wouldRunOrder(first.text), ['ValorantApp#101']);
    assert.match(first.text, /ValorantApp#201\s+not in the active release/);

    w.repos.ValorantApp.issues[100].state = 'CLOSED';
    w.repos.ValorantApp.issues[100].closed = { nodes: [{ actor: { login: 'stranger' } }] };
    assert.match((await runStatus(w)).text, /ValorantApp#100 was not closed by Haiethan1/);
    w.repos.ValorantApp.issues[100].closed = { nodes: [{ actor: { login: OWNER } }] };
    const second = await runStatus(w);
    assert.strictEqual(second.ok, true);
    assert.match(second.text, /ValorantApp: active release #200 Release 2/);
    assert.deepStrictEqual(wouldRunOrder(second.text), ['ValorantApp#201']);
  }

  // 4. Skip rules: blocked, blocker NOT_PLANNED, held (state), taken (state),
  //    hold labels (needs-owner, blocked, decision), agent:developing, open linked PR, assigned to someone else.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { blockedBy: [{ number: 50, state: 'OPEN' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { blockedBy: [{ number: 51, state: 'CLOSED', stateReason: 'NOT_PLANNED' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(104), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(105, { labels: ['agent:ready', 'needs-owner'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(106, { labels: ['agent:ready', 'blocked'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(107, { labels: ['agent:ready', 'decision'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(108, { labels: ['agent:ready', 'agent:developing'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(109, { prs: [{ number: 77, state: 'OPEN' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(110, { assignees: ['someone'] }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { state: { held: { 'ValorantApp#103': 'waiting on design' }, taken: ['ValorantApp#104'] } });
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), []);
    assert.match(out.text, /ValorantApp#101\s+blocked by ValorantApp#50/);
    assert.match(out.text, /ValorantApp#102\s+its blocker ValorantApp#51 was closed as not planned/);
    assert.match(out.text, /ValorantApp#103\s+held: waiting on design/);
    assert.match(out.text, /ValorantApp#104\s+taken by you/);
    assert.match(out.text, /ValorantApp#105\s+labelled needs-owner/);
    assert.match(out.text, /ValorantApp#106\s+labelled blocked/);
    assert.match(out.text, /ValorantApp#107\s+labelled decision/);
    assert.match(out.text, /ValorantApp#108\s+already labelled agent:developing/);
    assert.match(out.text, /ValorantApp#109\s+has an open PR #77/);
    assert.match(out.text, /ValorantApp#110\s+assigned to someone/);
  }

  // 5. Order: urgent bugs (also outside any release), then handed-off (even if agent:developing instead of agent:ready),
  //    then release list order alternating between repos; lastRepo goes second; blocked-by beats list order.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { blockedBy: [{ number: 102, state: 'OPEN' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103), { listInRelease: 100 });
      addIssue(w, 'party-games', makeIssue(11), { listInRelease: 10 });
      addIssue(w, 'party-games', makeIssue(12), { listInRelease: 10 });
      addIssue(w, 'party-games', makeIssue(13, { labels: ['agent:developing'] }), { listInRelease: 10 });
      addIssue(w, 'ValorantApp', makeIssue(199, { labels: ['agent:ready', 'bug', 'urgent'] }));
    });
    const out = await runStatus(w, { state: { handoff: { 'party-games#13': T3 }, lastRepo: 'ValorantApp' } });
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), [
      'ValorantApp#199', // urgent bug outside release
      'party-games#13',  // handed off even with agent:developing
      'party-games#11',  // lastRepo is ValorantApp, so party-games goes first
      'ValorantApp#102', // 101 is blocked by 102, so 102 beats list order
      'party-games#12',
      'ValorantApp#103',
    ]);
    assert.match(out.text, /ValorantApp#101\s+blocked by ValorantApp#102/);
  }

  // 6. Umbrella label or sub-issues never run.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:ready', 'umbrella'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { subIssues: 2 }), { listInRelease: 100 });
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), []);
    assert.match(out.text, /ValorantApp#101\s+umbrella issue/);
    assert.match(out.text, /ValorantApp#102\s+umbrella issue/);
  }

  // 7. Body edit or title rename after approval holds; edit before approval does not; relabelling after edit releases it.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { approvedAt: T2, lastEditedAt: T3 }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, {
        approvedAt: T2,
        renameEvents: [{ __typename: 'RenamedTitleEvent', createdAt: T3 }],
      }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103, { approvedAt: T2, lastEditedAt: T1 }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(104, {
        approvedAt: T4,
        lastEditedAt: T3,
        labelEvents: [
          { __typename: 'LabeledEvent', createdAt: T1, actor: { login: OWNER }, label: { name: 'agent:ready', updatedAt: T0 } },
          { __typename: 'LabeledEvent', createdAt: T4, actor: { login: OWNER }, label: { name: 'agent:ready', updatedAt: T0 } },
        ],
      }), { listInRelease: 100 });
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#103', 'ValorantApp#104']);
    assert.match(out.text, /ValorantApp#101\s+text changed after approval/);
    assert.match(out.text, /ValorantApp#102\s+text changed after approval/);
  }

  // 8. Refused cases and parsing edge cases.
  {
    // Failed read in the second repo: ok false, "nothing would start", no partial plan.
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101), { listInRelease: 100 });
      w.failGraphql = name => name === 'party-games';
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
    assert.ok(!out.text.includes('ValorantApp#101'), 'no partial plan');
  }
  {
    // Damaged state.json.
    const out = await runStatus(makeWorld(), { state: '{bad json' });
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
  }
  {
    // Login not Haiethan1.
    const out = await runStatus(makeWorld(w => { w.me = 'other'; }));
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
  }
  {
    // Roadmap authored by someone else.
    const out = await runStatus(makeWorld(w => { w.repos.ValorantApp.issues[179].author = { login: 'other' }; }));
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
  }
  {
    // Roadmap last edited by someone else.
    const out = await runStatus(makeWorld(w => { w.repos.ValorantApp.issues[179].editor = { login: 'other' }; }));
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
  }
  {
    // Unreadable numbered list line.
    const out = await runStatus(makeWorld(w => {
      w.repos.ValorantApp.issues[100].body = '## Up next\n1. missing hash\n';
    }));
    assert.strictEqual(out.ok, false);
    assert.match(out.text, /nothing would start/);
  }
  {
    // "## Last release" heading and second #N on a list line are ignored; CRLF bodies work.
    const w = makeWorld(w => {
      w.repos.ValorantApp.issues[179].body = '## Last release\r\n1. #999\r\n\r\n## Releases\r\n1. #100 (replaces #888)\r\n';
      w.repos.ValorantApp.issues[100].body = '## Up next\r\n1. #101 (see #999)\r\n\r\n## Last release\r\n1. #777\r\n';
      addIssue(w, 'ValorantApp', makeIssue(101));
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#101']);
  }

  // 9. Status without comment never writes and never changes state.json.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101), { listInRelease: 100 });
    });
    const initial = JSON.stringify({ held: {}, taken: [], handoff: {}, lastRepo: 'party-games' });
    const out = await runStatus(w, { comment: false, state: initial });
    assert.strictEqual(out.ok, true, out.text);
    assert.strictEqual(w.calls.some(args => args.some(a => typeof a === 'string' && a.startsWith('body='))), false);
    assert.strictEqual(out.stateAfter, initial);
  }

  // 10. comment: true creates one comment per active release; PATCHes own marker comment;
  //     leaves another account's marker comment alone; never edits issue bodies;
  //     no issue titles or held reason text in the comment.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { title: 'Secret Issue Title' }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { title: 'Held Secret Title' }), { listInRelease: 100 });
      addIssue(w, 'party-games', makeIssue(11, { title: 'Other Title' }), { listInRelease: 10 });
    });
    const out = await runStatus(w, { comment: true, state: { held: { 'ValorantApp#102': 'private reason xyz' } } });
    assert.strictEqual(out.ok, true, out.text);
    assert.strictEqual(w.createdComments.length, 2);
    assert.strictEqual(w.patchedComments.length, 0);
    for (const c of w.createdComments) {
      assert.ok(c.body.startsWith(MARK));
      assert.ok(!c.body.includes('Secret Issue Title'));
      assert.ok(!c.body.includes('Held Secret Title'));
      assert.ok(!c.body.includes('Other Title'));
      assert.ok(!c.body.includes('private reason xyz'));
    }
    assert.strictEqual(w.calls.some(args => args.includes('PATCH') && /\/issues\/\d+$/.test(args[1])), false);
  }
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101), { listInRelease: 100 });
      addIssue(w, 'party-games', makeIssue(11), { listInRelease: 10 });
      w.repos.ValorantApp.comments[100] = [
        { id: 500, user: { login: OWNER }, body: `${MARK}\nold` },
      ];
      w.repos['party-games'].comments[10] = [
        { id: 600, user: { login: 'stranger' }, body: `${MARK}\nfake` },
      ];
    });
    const out = await runStatus(w, { comment: true });
    assert.strictEqual(out.ok, true, out.text);
    assert.strictEqual(w.patchedComments.length, 1);
    assert.strictEqual(w.patchedComments[0].commentId, 500);
    assert.strictEqual(w.createdComments.length, 1);
    assert.strictEqual(w.createdComments[0].repo, 'party-games');
    assert.strictEqual(w.createdComments[0].issue, 10);
  }

  // 11. Control characters in titles are stripped.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { title: 'Bad\x1b[31m\r\nTitle\x07\x7fHere' }), { listInRelease: 100 });
    });
    const out = await runStatus(w);
    assert.strictEqual(out.ok, true, out.text);
    const line = out.text.split('\n').find(l => l.includes('ValorantApp#101'));
    assert.ok(line);
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(line), `control character left in: ${JSON.stringify(line)}`);
    assert.ok(line.includes('Bad [31m  Title  Here'));
  }

  // 12. One script at a time; lists and pages that cannot be read whole; dropped blockers; handoffs.
  {
    const server = await lock(47610);
    try {
      const w = makeWorld();
      const out = await runStatus(w, { comment: true });
      assert.match(out.text, /nothing would start: another queue script is running/);
      assert.strictEqual(w.createdComments.length, 0);
      assert.strictEqual((await runStatus(makeWorld())).ok, true); // plain status does not need the lock
    } finally {
      server.close();
    }
  }
  for (const line of ['1.#5', '- #5', '1) #5', '**1.** #5', '| 1 | #5 |', '#5', '1 #5', '1: #5', '**#5**', '[#5](x)', '> 1. #5'])
    assert.throws(() => listed(`## Releases\n${line}\n2. #6`, 'Releases', 'main'), /cannot read the list line/, line);
  assert.deepStrictEqual(listed('## Releases\n1. #5\n\nRelease 1 on #179.', 'Releases', 'main'), [5]);
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { blockedBy: [{ number: 50, state: 'CLOSED', stateReason: 'DUPLICATE' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { blockedBy: [{ number: 51, state: 'CLOSED', stateReason: 'COMPLETED' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103, { labels: [] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(104, { labels: ['agent:developing'], lastEditedAt: T2 }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { state: { handoff: { 'ValorantApp#103': T3, 'ValorantApp#104': '2026-12-02T10:00:00.500Z' } } });
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#104', 'ValorantApp#102']);
    assert.match(out.text, /ValorantApp#101\s+its blocker ValorantApp#50 was closed as duplicate/);
    assert.match(out.text, /ValorantApp#103\s+needs agent:ready/);
  }
  {
    const w = makeWorld(w => {
      const issue = makeIssue(101);
      issue.labels.pageInfo = { hasNextPage: true };
      addIssue(w, 'ValorantApp', issue, { listInRelease: 100 });
    });
    assert.match((await runStatus(w)).text, /did not list all of labels for ValorantApp#101/);
  }
  {
    const w = makeWorld(w => { w.repos.ValorantApp.issues[179].lastEditedAt = T1; }); // editor account deleted
    assert.strictEqual((await runStatus(w)).ok, false);
    w.repos.ValorantApp.issues[179].lastEditedAt = null;
    w.repos.ValorantApp.issues[100].state = 'CLOSED';
    w.repos.ValorantApp.issues[100].closed = { nodes: [{ actor: { login: OWNER } }] };
    const out = await runStatus(w, { comment: true });
    assert.match(out.text, /ValorantApp: no open release/);
    assert.deepStrictEqual(w.createdComments.map(c => c.repo), ['party-games']);
  }

  // 13. Handoffs run oldest first and need a worker label; a bad date and over 100 ready issues refuse.
  {
    const w = makeWorld(w => {
      for (const n of [101, 102]) addIssue(w, 'ValorantApp', makeIssue(n, { labels: ['agent:developing'] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(103, { prs: [{ number: 77 }] }), { listInRelease: 100 });
    });
    const handoff = { 'ValorantApp#101': T4, 'ValorantApp#102': T3, 'ValorantApp#103': T3 };
    const out = await runStatus(w, { state: { handoff } });
    assert.deepStrictEqual(wouldRunOrder(out.text), ['ValorantApp#102', 'ValorantApp#101']);
    assert.match(out.text, /ValorantApp#103\s+has an open PR #77/);
    assert.match((await runStatus(w, { state: { handoff: { 'ValorantApp#101': 'soon' } } })).text, /state.json is damaged/);
  }
  {
    const w = makeWorld(w => { for (let n = 200; n < 301; n++) addIssue(w, 'ValorantApp', makeIssue(n)); });
    const gh = fakeGh(w);
    const run = (...args) => {
      const out = gh(...args);
      const answer = JSON.parse(out);
      const list = answer.data?.repository?.issues;
      if (list) list.nodes = list.nodes.slice(0, 100);
      return JSON.stringify(answer);
    };
    const out = await status({}, { login: () => run, log: () => {}, dir: path.join(os.tmpdir(), 'queue-status-none') });
    assert.match(out.text, /more than 100 issues labelled agent:ready/);
  }
  // Another writer renaming a label the owner added into agent:ready, bug or urgent does not approve anything.
  {
    const event = (name, updatedAt) => ({ __typename: 'LabeledEvent', createdAt: T2, actor: { login: OWNER }, label: { name, updatedAt } });
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:ready'], labelEvents: [event('agent:ready', T3)] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { labels: ['agent:ready', 'bug', 'urgent'],
        labelEvents: [event('agent:ready', T0), event('bug', T0), event('urgent', T3)] }));
      addIssue(w, 'ValorantApp', makeIssue(103, { labels: ['agent:ready'], labelEvents: [event('agent:ready', T2)] }), { listInRelease: 100 });
    });
    const out = await runStatus(w);
    assert.match(out.text, /ValorantApp#101\s+agent:ready was not added by Haiethan1, or the label changed since/);
    assert.match(out.text, /ValorantApp#102\s+not in the active release/);
    assert.doesNotMatch(out.text, /ValorantApp#103\s+agent:ready was not added/);
    assert.ok(w.calls.some(c => String(c[3]).includes('label{name updatedAt}')));
  }
  // A rename after handoff holds. Renames have their own window, so label events cannot push them out.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:developing'], renameEvents: [{ __typename: 'RenamedTitleEvent', createdAt: T3 }] }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { state: { handoff: { 'ValorantApp#101': T2 } } });
    assert.match(out.text, /ValorantApp#101\s+text changed after approval/);
    assert.ok(w.calls.some(c => String(c[3]).includes('renames:timelineItems(last:1,itemTypes:[RENAMED_TITLE_EVENT])')));
  }

  // 14. An issue labelled agent:developing with an open PR and a finished worker shows as waiting for review.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:developing'], prs: [{ number: 77, state: 'OPEN' }] }), { listInRelease: 100 });
      addIssue(w, 'ValorantApp', makeIssue(102, { labels: ['agent:developing'], prs: [{ number: 78, state: 'OPEN' }] }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { comment: true, state: { workers: { 'ValorantApp#101': { name: 'q-valorantapp-101', finished: true } } } });
    assert.strictEqual(out.ok, true, out.text);
    assert.match(out.text, /ValorantApp#101\s+has an open PR #77/);
    assert.match(out.text, /ValorantApp#102\s+already labelled agent:developing/); // its worker is still going
    const body = w.createdComments.find(c => c.repo === 'ValorantApp').body;
    assert.match(body, /\| #101 \| Reviewing \| #77 \|/);
    assert.match(body, /\| #102 \| Developing \|/);
  }

  // 15. "queue start <repo>#<n>" on a finished, blocked issue hands it off: its open PR must not refuse that.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:developing'], prs: [{ number: 77, state: 'OPEN' }] }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { state: { handoff: { 'ValorantApp#101': T2 }, workers: { 'ValorantApp#101': { name: 'q-valorantapp-101', finished: true } } } });
    assert.doesNotMatch(out.text, /has an open PR #77/);
  }

  // 16. A worker that reported blocked is waiting for you, even with an open PR.
  {
    const w = makeWorld(w => {
      addIssue(w, 'ValorantApp', makeIssue(101, { labels: ['agent:developing'], prs: [{ number: 77, state: 'OPEN' }] }), { listInRelease: 100 });
    });
    const out = await runStatus(w, { state: { workers: { 'ValorantApp#101': { name: 'q-valorantapp-101', finished: true, reportedBlocked: true } } } });
    assert.match(out.text, /ValorantApp#101\s+its worker reported blocked/);
    // "blocked" alone is watch()'s flag for a live question, which outlives a later queue-done: ready.
    const later = await runStatus(w, { state: { workers: { 'ValorantApp#101': { name: 'q-valorantapp-101', finished: true, blocked: true } } } });
    assert.match(later.text, /ValorantApp#101\s+has an open PR #77/);
  }

  console.log('ok');
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
