import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createAzdo, htmlToText, isMe } from '../lib/azdo.js';
import { ValidationError, createCardStore } from '../lib/cards.js';
import { briefOf, createWorkItems } from '../lib/workitems.js';

const ORG = 'https://dev.azure.com/acme';
const ME = { id: 'me-id', displayName: 'Minä Itse', uniqueName: 'me@acme.fi' };
const OTHER = { id: 'other-id', displayName: 'Toinen Tekijä', uniqueName: 'other@acme.fi' };
const BASIC = [{ name: 'To Do', category: 'Proposed' }, { name: 'Doing', category: 'InProgress' }, { name: 'Done', category: 'Completed' }];
const AGILE = [{ name: 'New', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }, { name: 'Resolved', category: 'Resolved' }, { name: 'Closed', category: 'Completed' }];
const GROUPS = new Set(['Epic', 'Feature']);

/**
 * A fake Azure DevOps organization `acme`: work items in memory, every request recorded. The work item query returns
 * every item not marked `unqueried` (an epic, which the real query leaves out), so filtering after it shows too.
 * `racedRev`: the revision someone else saved after the item was read, so a change tested against the read one fails.
 */
function fakeOrg(items) {
  const requests = [];
  const byId = new Map(items.map((w) => [w.id, w]));
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fields = (w) => ({
    'System.Id': w.id, 'System.Title': w.title, 'System.WorkItemType': w.type ?? 'Task', 'System.State': w.state ?? 'To Do', 'System.TeamProject': w.project ?? 'Cloud',
    ...(w.assignedTo ? { 'System.AssignedTo': w.assignedTo } : {}), ...(w.tags ? { 'System.Tags': w.tags } : {}), ...(w.parent ? { 'System.Parent': w.parent } : {}),
    ...(w.priority ? { 'Microsoft.VSTS.Common.Priority': w.priority } : {}), ...(w.description ? { 'System.Description': w.description } : {}),
  });
  // Links to children, as $expand=relations gives them.
  const relations = (w) => (w.children ?? []).map((id) => ({ rel: 'System.LinkTypes.Hierarchy-Forward', url: `${ORG}/_apis/wit/workItems/${id}` }));
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const path = decodeURIComponent(u.pathname).replace(/^\/acme\//, '');
    requests.push({ method: opts.method, path, search: u.searchParams, contentType: opts.headers['Content-Type'], body });
    if (path === '_apis/connectionData') {
      return json(200, { authenticatedUser: { id: ME.id, providerDisplayName: ME.displayName, properties: { Account: { $type: 'System.String', $value: ME.uniqueName } } } });
    }
    if (/^[^/]+\/_apis\/wit\/workitemtypes$/.test(path)) {
      return json(200, { value: [...['Task', 'Issue', 'Epic', 'Feature'].map((name) => ({ name, states: BASIC })), { name: 'User Story', states: AGILE }] });
    }
    if (path === '_apis/wit/wiql') { // epics and features when asked for them, else the rest that is not marked unqueried
      const groups = /EpicCategory/.test(body.query);
      return json(200, { workItems: items.filter((w) => (groups ? GROUPS.has(w.type) : !w.unqueried)).map((w) => ({ id: w.id })) });
    }
    if (path === '_apis/wit/workitemsbatch') { // answered in another order than asked
      if (body.$expand && body.fields) return json(400, { message: 'The expand parameter can not be used with the fields parameter.' });
      return json(200, { value: body.ids.map((id) => byId.get(id)).filter(Boolean).reverse().map((w) => ({ id: w.id, rev: w.rev ?? 1, fields: fields(w), ...(body.$expand ? { relations: relations(w) } : {}) })) });
    }
    const m = path.match(/^_apis\/wit\/workitems\/(\d+)$/);
    const w = m && byId.get(Number(m[1]));
    if (m && !w) return json(404, { message: 'TF401232: Work item does not exist' });
    if (m && opts.method === 'GET') return json(200, { id: w.id, rev: w.rev ?? 1, fields: fields(w), ...(u.searchParams.get('$expand') ? { relations: relations(w) } : {}) });
    if (m && opts.method === 'PATCH') {
      const test = body.find((op) => op.op === 'test' && op.path === '/rev');
      if (test && test.value !== (w.racedRev ?? w.rev ?? 1)) return json(412, { message: 'VS403351: Test Operation for path /rev failed' });
      if (u.searchParams.get('validateOnly') !== 'true') {
        for (const op of body.filter((o) => o.op === 'remove')) if (op.path === '/fields/System.AssignedTo') delete w.assignedTo;
        for (const op of body.filter((o) => o.op === 'add')) {
          if (op.path === '/fields/System.AssignedTo') w.assignedTo = op.value === ME.uniqueName ? { ...ME } : { displayName: op.value, uniqueName: op.value };
          if (op.path === '/fields/System.State') w.state = op.value;
        }
        w.rev = (w.rev ?? 1) + 1;
      }
      return json(200, { id: w.id, rev: w.rev, fields: fields(w) });
    }
    return json(404, { message: `no route ${path}` });
  };
  return { fetchImpl, requests, byId };
}

const items = () => [
  { id: 1, title: 'Command channel', type: 'Issue', priority: 1, tags: 'architecture; CabinetApi', parent: 100, description: '<div>Replaces <b>SSH</b> calls.</div><ul><li>one</li><li>two &amp; three</li></ul>' },
  { id: 2, title: 'Taken by a colleague', priority: 2, assignedTo: { ...OTHER } },
  { id: 3, title: 'Already mine', priority: 3, state: 'Doing', assignedTo: { ...ME } },
  { id: 4, title: 'Somebody edited it', priority: 2, racedRev: 2 },
  { id: 5, title: 'In a project without our repository', project: 'Other' },
  { id: 6, title: 'Finished, though the query let it through', state: 'Done' },
  { id: 100, title: 'Cabinet communication', type: 'Epic', unqueried: true, description: '<p>Move the cabinets off SSH.</p>', children: [7, 101] },
  { id: 101, title: 'Cabinet API', type: 'Feature', parent: 100, unqueried: true, children: [8, 9, 10] },
  { id: 7, title: 'Story under the epic', type: 'User Story', state: 'New', parent: 100, unqueried: true, description: 'Open a channel' },
  { id: 8, title: 'Story a colleague has', type: 'User Story', state: 'Active', parent: 101, assignedTo: { ...OTHER }, unqueried: true },
  { id: 9, title: 'Closed story', type: 'User Story', state: 'Closed', parent: 101, unqueried: true },
  { id: 10, title: 'Free story under the feature', type: 'User Story', state: 'New', parent: 101, unqueried: true },
];

describe('Azure Boards calls', () => {
  test('open work items: the query asks for work types that are not closed and are free or mine, and the answer keeps its order', async () => {
    const org = fakeOrg(items());
    const azdo = createAzdo({ getToken: async () => 'tok', fetchImpl: org.fetchImpl });
    const { items: found, more } = await azdo.openWorkItems({ baseUrl: ORG }, ['Cloud', "O'Brien"]);
    assert.equal(more, false);
    const wiql = org.requests.find((r) => r.path === '_apis/wit/wiql');
    assert.equal(wiql.search.get('$top'), '501');
    const q = wiql.body.query;
    assert.match(q, /\[System\.TeamProject\] IN \('Cloud', 'O''Brien'\)/);
    for (const c of ['Microsoft.RequirementCategory', 'Microsoft.BugCategory', 'Microsoft.TaskCategory']) assert.match(q, new RegExp(`IN GROUP '${c.replace(/\./g, '\\.')}'`));
    assert.match(q, /\[System\.State\] NOT IN \('Done', 'Resolved', 'Closed'\)/, 'closed states by category of every type, not by a fixed list');
    assert.match(q, /\[System\.AssignedTo\] = '' OR \[System\.AssignedTo\] = @Me/);

    assert.deepEqual(found.map((w) => w.id), [1, 2, 3, 4, 5], 'in the order of the query, without the one that is done');
    const first = found[0];
    assert.deepEqual({ ...first, url: undefined }, {
      id: 1, rev: 1, title: 'Command channel', type: 'Issue', state: 'To Do', stateCategory: 'Proposed', project: 'Cloud', assignedTo: null,
      tags: ['architecture', 'CabinetApi'], priority: 1, parent: { id: 100, title: 'Cabinet communication', type: 'Epic' }, url: undefined,
    });
    assert.equal(first.url, `${ORG}/Cloud/_workitems/edit/1`);
    assert.deepEqual(found[1].assignedTo, { id: 'other-id', name: 'Toinen Tekijä', uniqueName: 'other@acme.fi' });
  });

  test('one work item with its text as plain text and the states of its type', async () => {
    const azdo = createAzdo({ getToken: async () => 'tok', fetchImpl: fakeOrg(items()).fetchImpl });
    const w = await azdo.getWorkItem({ baseUrl: ORG }, 1);
    assert.equal(w.description, 'Replaces SSH calls.\n\n- one\n- two & three');
    assert.equal(w.acceptanceCriteria, '');
    assert.deepEqual(w.states, BASIC);
    assert.equal(w.parent.title, 'Cabinet communication');
  });

  test('a work item update is a JSON Patch, and validateOnly saves nothing', async () => {
    const org = fakeOrg(items());
    const azdo = createAzdo({ getToken: async () => 'tok', fetchImpl: org.fetchImpl });
    await azdo.updateWorkItem({ baseUrl: ORG }, 1, [{ op: 'add', path: '/fields/System.State', value: 'Doing' }], { validateOnly: true });
    const patch = org.requests.at(-1);
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.contentType, 'application/json-patch+json');
    assert.equal(patch.search.get('validateOnly'), 'true');
    assert.equal(org.byId.get(1).state ?? 'To Do', 'To Do');
  });

  test('who is signed in comes from connectionData, which takes no api-version', async () => {
    const org = fakeOrg([]);
    const azdo = createAzdo({ getToken: async () => 'tok', fetchImpl: org.fetchImpl });
    assert.deepEqual(await azdo.me({ baseUrl: ORG }), { id: 'me-id', name: 'Minä Itse', email: 'me@acme.fi' });
    assert.equal(org.requests[0].search.get('api-version'), null);
  });

  test('isMe matches by identity id or by the e-mail, ignoring case', () => {
    const me = { id: 'me-id', email: 'Me@Acme.fi' };
    assert.equal(isMe({ id: 'me-id' }, me), true);
    assert.equal(isMe({ id: 'x', uniqueName: 'me@acme.FI' }, me), true);
    assert.equal(isMe({ id: 'x', uniqueName: 'other@acme.fi' }, me), false);
    assert.equal(isMe(null, me), false);
  });

  test('HTML becomes readable text', () => {
    assert.equal(htmlToText('<p>A&nbsp;b</p><p>c<br/>d &#228; &#x2713; &unknown;</p><script>x()</script>'), 'A b\nc\nd ä ✓ &unknown;');
    assert.equal(htmlToText(null), '');
  });
});

describe('taking work items from Azure Boards', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'agentcontrol-boards-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  const ORIGINS = {
    '/c': 'https://acme@dev.azure.com/acme/Cloud/_git/cloud',
    '/a': 'https://dev.azure.com/acme/Api/_git/api',
  };
  function setup(name) {
    const org = fakeOrg(items());
    const store = createCardStore(join(dir, name));
    const logged = [];
    const projects = {
      get: async (n) => (n === 'local'
        ? { name: 'local', path: '/l' }
        : { name: n, workspace: true, workspaceRepos: [{ name: 'Cloud-repo', path: '/c' }, { name: 'Api-repo', path: '/a' }, { name: 'Local', path: '/l' }] }),
    };
    const workItems = createWorkItems({
      store, projects, azdo: createAzdo({ getToken: async () => 'tok', fetchImpl: org.fetchImpl }),
      readOrigin: async (path) => { if (!ORIGINS[path]) throw new Error('no origin'); return ORIGINS[path]; },
      log: (kind, text, extra) => logged.push({ kind, text, ...extra }),
    });
    return { org, store, workItems, logged };
  }

  test('the list shows free and own work items with the repository of their Azure DevOps project', async () => {
    const { org, workItems } = setup('list');
    const list = await workItems.list('aika');
    assert.deepEqual(list.repos, ['Cloud-repo', 'Api-repo', 'Local']);
    const wiql = org.requests.find((r) => r.path === '_apis/wit/wiql');
    assert.match(wiql.body.query, /IN \('Cloud', 'Api'\)/, 'only the Azure DevOps projects of the repositories');
    const byId = new Map(list.items.map((w) => [w.id, w]));
    assert.deepEqual(byId.get(1).repos, ['Cloud-repo']);
    assert.deepEqual(byId.get(5).repos, [], 'nothing of ours in that project');
    assert.equal(byId.get(3).mine, true);
    assert.equal(byId.get(1).mine, false);
    assert.equal(byId.get(1).card, null);
    assert.equal(byId.get(1).org, ORG);
  });

  test('taking a free work item assigns it, starts it and makes an Inbox card of it', async () => {
    const { org, store, workItems, logged } = setup('take');
    const out = await workItems.take('aika', { ids: [1] });
    assert.deepEqual(out.failed, []);
    assert.equal(out.taken[0].state, 'Doing');
    const patch = org.requests.find((r) => r.method === 'PATCH');
    assert.equal(patch.search.get('validateOnly'), null);
    assert.deepEqual(patch.body, [
      { op: 'test', path: '/rev', value: 1 },
      { op: 'add', path: '/fields/System.AssignedTo', value: 'me@acme.fi' },
      { op: 'add', path: '/fields/System.State', value: 'Doing' },
    ]);
    assert.equal(org.byId.get(1).state, 'Doing');

    const card = await store.get(out.taken[0].card.id);
    assert.equal(card.title, '#1 Command channel');
    assert.equal(card.status, 'inbox');
    assert.equal(card.priority, 'high');
    assert.deepEqual(card.repos, ['Cloud-repo']);
    assert.deepEqual(card.workItem, { org: ORG, project: 'Cloud', id: 1, type: 'Issue', url: `${ORG}/Cloud/_workitems/edit/1` });
    assert.match(card.brief, /^Azure Boards Issue #1: https:\/\/dev\.azure\.com\/acme\/Cloud\/_workitems\/edit\/1/);
    assert.match(card.brief, /Kuuluu kokonaisuuteen: Epic #100 Cabinet communication/);
    assert.match(card.brief, /Tagit: architecture, CabinetApi/);
    assert.match(card.brief, /Kuvaus:\nReplaces SSH calls\.\n\n- one\n- two & three/);
    assert.ok(logged.some((l) => l.kind === 'boards' && l.card === card.id));

    const list = await workItems.list('aika');
    const again = list.items.find((w) => w.id === 1);
    assert.equal(again.mine, true);
    assert.deepEqual(again.card, { id: card.id, title: card.title, status: 'inbox' });
    const twice = await workItems.take('aika', { ids: [1] });
    assert.equal(twice.taken.length, 0);
    assert.match(twice.failed[0].error, /already has a card/);
  });

  test("a colleague's work item is refused untouched; one already mine and started only gets its card", async () => {
    const { org, workItems } = setup('mixed');
    const out = await workItems.take('aika', { ids: [2, 3] });
    assert.deepEqual(out.failed, [{ id: 2, error: 'Toinen Tekijä has it' }]);
    assert.deepEqual(out.taken.map((t) => [t.id, t.state]), [[3, 'Doing']]);
    assert.equal(org.requests.filter((r) => r.method === 'PATCH').length, 0, 'nothing to change in Boards');
    assert.equal(org.byId.get(2).assignedTo.uniqueName, 'other@acme.fi');
  });

  test('a work item someone changed after it was read is not taken over', async () => {
    const { store, workItems } = setup('race');
    const out = await workItems.take('aika', { ids: [4] });
    assert.equal(out.taken.length, 0);
    assert.match(out.failed[0].error, /changed in Boards after it was read/);
    assert.equal((await store.list()).length, 0, 'no card either');
  });

  test('chosen repositories replace the default, and must be the project’s', async () => {
    const { store, workItems } = setup('repos');
    const out = await workItems.take('aika', { ids: [1, 5], repos: ['Api-repo', 'Cloud-repo'] });
    assert.deepEqual(out.failed, []);
    for (const t of out.taken) assert.deepEqual((await store.get(t.card.id)).repos, ['Api-repo', 'Cloud-repo']);
    await assert.rejects(workItems.take('aika', { ids: [3], repos: ['Nope'] }), (e) => e instanceof ValidationError && /Nope is not a repository/.test(e.message));
  });

  test('without a repository of ours in its project, a work item is refused', async () => {
    const { workItems } = setup('noproject');
    const out = await workItems.take('aika', { ids: [5] });
    assert.match(out.failed[0].error, /Azure DevOps project Other, which has no repository/);
  });

  test('input and projects that cannot work are refused', async () => {
    const { workItems } = setup('refuse');
    await assert.rejects(workItems.take('aika', { ids: [] }), ValidationError);
    await assert.rejects(workItems.take('aika', { ids: Array.from({ length: 51 }, (_, i) => i + 1) }), /at most 50/);
    await assert.rejects(workItems.list('local'), (e) => e instanceof ValidationError && /no Azure Boards/.test(e.message));
    await assert.rejects(workItems.take('aika', { ids: [1], org: 'https://dev.azure.com/else' }), /not an organization of aika/);
  });

  test('a card archived undone gives its work item back: unassigned and not started again', async () => {
    const { org, store, workItems } = setup('release');
    const { taken: [t] } = await workItems.take('aika', { ids: [1] });
    assert.deepEqual(await workItems.status(t.card.id), {
      id: 1, type: 'Issue', title: 'Command channel', url: `${ORG}/Cloud/_workitems/edit/1`, state: 'Doing', stateCategory: 'InProgress',
      assignedTo: 'Minä Itse', mine: true, release: { unassign: true, state: 'To Do' }, complete: null,
    });
    await store.update(t.card.id, { status: 'archive' });
    org.requests.length = 0;
    const after = await workItems.release(t.card.id);
    assert.deepEqual(org.requests.find((r) => r.method === 'PATCH').body, [
      { op: 'test', path: '/rev', value: 2 },
      { op: 'remove', path: '/fields/System.AssignedTo' },
      { op: 'add', path: '/fields/System.State', value: 'To Do' },
    ]);
    assert.equal(org.byId.get(1).assignedTo, undefined);
    assert.equal(after.state, 'To Do');
    assert.equal(after.release, null, 'nothing left to give back');
    await assert.rejects(workItems.release(t.card.id), /nothing to give back/);
    await assert.rejects(workItems.status((await store.create({ title: 'plain' })).id), /not taken from Azure Boards/);
  });

  test("a colleague's work item is never released; a done card marks its work item resolved", async () => {
    const { org, store, workItems } = setup('complete');
    const other = await store.create({ title: 'x', workItem: { org: ORG, project: 'Cloud', id: 2, type: 'Task' } });
    assert.equal((await workItems.status(other.id)).release, null, 'not mine and not started: nothing of ours to undo');
    const { taken: [t] } = await workItems.take('aika', { ids: [10] });
    assert.equal(org.byId.get(10).state, 'Active');
    await assert.rejects(workItems.complete(t.card.id), /Only a done card/);
    await store.update(t.card.id, { status: 'done' });
    const before = await workItems.status(t.card.id);
    assert.equal(before.complete, 'Resolved', 'the first Resolved state, before Closed');
    assert.equal(before.release, null);
    await assert.rejects(workItems.release(t.card.id), /mark the work item done instead/);
    const done = await workItems.complete(t.card.id);
    assert.equal(org.byId.get(10).state, 'Resolved');
    assert.equal(done.complete, null);
    await assert.rejects(workItems.complete(t.card.id), /already Resolved/);

    const basic = (await workItems.take('aika', { ids: [1] })).taken[0];
    await store.update(basic.card.id, { status: 'done' });
    assert.equal((await workItems.status(basic.card.id)).complete, 'Done', 'a type without a Resolved state goes to its Completed one');
  });

  test('epics and features are listed whoever has them, and one is read with its open work items for the planner', async () => {
    const { org, store, workItems } = setup('epics');
    const list = await workItems.epics('aika');
    assert.deepEqual(list.items.map((w) => [w.id, w.type, w.repos]), [[100, 'Epic', ['Cloud-repo']], [101, 'Feature', ['Cloud-repo']]]);
    const wiql = org.requests.find((r) => r.path === '_apis/wit/wiql').body.query;
    assert.match(wiql, /IN GROUP 'Microsoft\.EpicCategory' OR \[System\.WorkItemType\] IN GROUP 'Microsoft\.FeatureCategory'/);
    assert.doesNotMatch(wiql, /AssignedTo/);

    await store.create({ title: '#10 x', workItem: { org: ORG, project: 'Cloud', id: 10, type: 'User Story' } }); // already on the board
    const plan = await workItems.epicPlan('aika', { id: 100 });
    assert.deepEqual(plan.epic, { org: ORG, project: 'Cloud', id: 100, type: 'Epic', title: 'Cabinet communication', url: `${ORG}/Cloud/_workitems/edit/100` });
    assert.match(plan.text, /^## Azure Boards Epic #100: Cabinet communication\n.*\nMove the cabinets off SSH\./);
    assert.match(plan.text, /### #7 User Story: Story under the epic \[New; free to plan\]\nOpen a channel/);
    assert.match(plan.text, /### #101 Feature: Cabinet API \[To Do; it groups the work items under it/);
    assert.match(plan.text, /### #8 User Story: Story a colleague has \[Active; Toinen Tekijä has it; do not plan it\] \(under #101 Cabinet API\)/);
    assert.match(plan.text, /### #10 [^\n]*already has a card: "#10 x" \(inbox\)/);
    assert.doesNotMatch(plan.text, /Closed story/, 'closed ones are left out');
    assert.deepEqual(plan.workItems.map((w) => w.id), [7], 'only free work items, never the feature that groups them');
    const batches = org.requests.filter((r) => r.path === '_apis/wit/workitemsbatch' && r.body.$expand);
    assert.deepEqual(batches.map((r) => r.body.ids), [[7, 101], [8, 9, 10]], 'children, then theirs');

    await assert.rejects(workItems.epicPlan('aika', {}), /Choose an epic/);
  });

  test('a planned task claims its work item like taking it, and a second claim is refused', async () => {
    const { org, store, workItems } = setup('claim');
    const ref = await workItems.claim({ org: ORG, id: 7 });
    assert.deepEqual(ref, { org: ORG, project: 'Cloud', id: 7, type: 'User Story', url: `${ORG}/Cloud/_workitems/edit/7` });
    assert.equal(org.byId.get(7).state, 'Active');
    assert.equal(org.byId.get(7).assignedTo.uniqueName, ME.uniqueName);
    await store.create({ title: 'planned', workItem: ref });
    await assert.rejects(workItems.claim({ org: ORG, id: 7 }), /already has a card/);
    await assert.rejects(workItems.claim({ org: ORG, id: 8 }), /Toinen Tekijä has it/);
  });

  test('a brief without text still says where the work item is', () => {
    assert.equal(briefOf({ id: 9, type: 'Task', url: `${ORG}/Cloud/_workitems/edit/9`, tags: [], parent: null, description: '', acceptanceCriteria: '', reproSteps: '' }),
      `Azure Boards Task #9: ${ORG}/Cloud/_workitems/edit/9`);
  });
});

describe('a card made from a work item', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'agentcontrol-wi-card-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('keeps the work item, and refuses one that is not a work item of an organization', async () => {
    const store = createCardStore(dir);
    const card = await store.create({ title: 'x', workItem: { org: `${ORG}/`, project: 'Cloud', id: '12', type: 'Task', url: `${ORG}/Cloud/_workitems/edit/12` } });
    assert.deepEqual(card.workItem, { org: ORG, project: 'Cloud', id: 12, type: 'Task', url: `${ORG}/Cloud/_workitems/edit/12` });
    assert.equal((await store.create({ title: 'plain' })).workItem, undefined);
    await assert.rejects(store.create({ title: 'x', workItem: { org: ORG, id: 0 } }), /work item number/);
    await assert.rejects(store.create({ title: 'x', workItem: { org: 'javascript:alert(1)', id: 1 } }), /organization/);
    await assert.rejects(store.create({ title: 'x', workItem: { org: ORG, id: 1, url: 'https://evil.example/x' } }), /address in its organization/);
  });
});
