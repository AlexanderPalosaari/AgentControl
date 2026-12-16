import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../server.js';
import { NotFoundError, ValidationError, comparePlatforms, createCardStore, dependsOn, isCompare, parseCompareWith, parsePlatforms, unmetDependencies, unmetDependency } from '../lib/cards.js';

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'agentcontrol-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

describe('card store', () => {
  test('create, get, list, update', async () => {
    const store = createCardStore(join(dir, 'store'));
    assert.deepEqual(await store.list(), []);
    const a = await store.create({ title: ' First ', brief: 'do it', repos: ['r1', ' '], priority: 'high' });
    assert.equal(a.title, 'First');
    assert.equal(a.status, 'inbox');
    assert.deepEqual(a.repos, ['r1']);
    const b = await store.create({ title: 'Second', after: a.id });
    assert.deepEqual(b.deps, [{ id: a.id, kind: 'done' }], 'the old single after still works');
    assert.equal(b.kind, 'task');
    assert.equal((await store.list()).length, 2);
    const moved = await store.update(a.id, { status: 'ready' });
    assert.equal(moved.status, 'ready');
    assert.equal((await store.get(a.id)).status, 'ready');
  });

  test('a dependency waits for the implementation or only for the plan', async () => {
    const store = createCardStore(join(dir, 'deps'));
    const a = await store.create({ title: 'A' });
    const b = await store.create({ title: 'B', after: a.id });
    assert.equal(b.deps[0].kind, 'done', 'implementation is the default');
    const c = await store.create({ title: 'C', after: a.id, afterKind: 'planned' });
    const no = await store.create({ title: 'D' });
    assert.deepEqual(no.deps, []);
    await assert.rejects(store.create({ title: 'E', after: a.id, afterKind: 'soon' }), ValidationError);

    const at = (status) => [{ ...a, status }, b, c];
    assert.equal(unmetDependency(b, at('refining'))?.id, a.id);
    assert.equal(unmetDependency(c, at('refining'))?.id, a.id);
    assert.equal(unmetDependency(b, at('ready'))?.id, a.id, 'planned is not enough for "done"');
    assert.equal(unmetDependency(c, at('ready')), null, 'an approved plan is enough for "planned"');
    assert.equal(unmetDependency(b, at('done')), null);
    assert.equal(unmetDependency(no, at('inbox')), null);
  });

  test('dependencies can be changed, but not into a cycle', async () => {
    const store = createCardStore(join(dir, 'cycle'));
    const a = await store.create({ title: 'A' });
    const b = await store.create({ title: 'B', after: a.id });
    const c = await store.create({ title: 'C' });
    assert.deepEqual(await store.update(c.id, { after: b.id, afterKind: 'planned' }).then((x) => x.deps), [{ id: b.id, kind: 'planned' }]);
    await assert.rejects(store.update(a.id, { after: c.id }), /cycle/);
    await assert.rejects(store.update(a.id, { after: a.id }), /cycle/);
    assert.deepEqual(await store.update(c.id, { after: null }).then((x) => x.deps), []);
  });

  test('a card can wait for several cards, and waits until all of them are ready', async () => {
    const store = createCardStore(join(dir, 'multi'));
    const a = await store.create({ title: 'A' });
    const b = await store.create({ title: 'B' });
    const c = await store.create({ title: 'C', deps: [{ id: a.id }, { id: b.id, kind: 'planned' }, { id: a.id, kind: 'planned' }] });
    assert.deepEqual(c.deps, [{ id: a.id, kind: 'done' }, { id: b.id, kind: 'planned' }], 'duplicates merge, the first kind stays');
    const at = (sa, sb) => [{ ...a, status: sa }, { ...b, status: sb }, c];
    assert.deepEqual(unmetDependencies(c, at('inbox', 'inbox')).map((u) => u.dep.id), [a.id, b.id]);
    assert.equal(unmetDependency(c, at('done', 'inbox'))?.id, b.id);
    assert.equal(unmetDependency(c, at('done', 'ready')), null);
    assert.ok(dependsOn(c, b.id));
    // A cycle through any of the dependencies is refused; a whole list replaces the old one.
    const d = await store.create({ title: 'D', deps: [c.id] });
    await assert.rejects(store.update(b.id, { deps: [{ id: a.id }, { id: d.id }] }), /cycle/);
    assert.deepEqual((await store.update(d.id, { deps: [a.id, b.id] })).deps.map((x) => x.id), [a.id, b.id]);
    await assert.rejects(store.update(d.id, { deps: [{ id: a.id, kind: 'soon' }] }), ValidationError);
    await assert.rejects(store.update(d.id, { deps: 'nope' }), ValidationError);
  });

  test('cards saved with the old single dependency read as a list of one', async () => {
    const store = createCardStore(join(dir, 'legacy'));
    const a = await store.create({ title: 'A' });
    const b = await store.create({ title: 'B' });
    const file = join(dir, 'legacy', 'cards', b.id, 'card.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.deps; delete raw.kind;
    writeFileSync(file, JSON.stringify({ ...raw, after: a.id, afterKind: 'planned' }));
    const got = await store.get(b.id);
    assert.deepEqual(got.deps, [{ id: a.id, kind: 'planned' }]);
    assert.equal(got.kind, 'task');
    assert.equal('after' in got, false);
  });

  test('a research card', async () => {
    const store = createCardStore(join(dir, 'research'));
    const r = await store.create({ title: 'Selvitä X', kind: 'research' });
    assert.equal(r.kind, 'research');
    await assert.rejects(store.create({ title: 'x', kind: 'essay' }), ValidationError);
    await store.update(r.id, { status: 'running' });
    await assert.rejects(store.update(r.id, { kind: 'task' }), /cannot change/);
  });

  test('runtime testing is for plain research cards, and fixed once the research starts', async () => {
    const store = createCardStore(join(dir, 'runtime'));
    const r = await store.create({ title: 'Tietoturva', kind: 'research', repos: ['api'], runtime: true });
    assert.equal(r.runtime, true);
    assert.equal('runtime' in await store.create({ title: 'Selvitä', kind: 'research' }), false, 'off by default: no field');
    assert.equal('runtime' in await store.create({ title: 'S', kind: 'research', runtime: false }), false);
    await assert.rejects(store.create({ title: 'x', runtime: true }), /research cards only/, 'an implementation agent runs the apps anyway');
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: { web: 'v1' }, runtime: true }), /UI comparison runs the apps already/);
    await assert.rejects(store.create({ title: 'x', kind: 'research', runtime: 'yes' }), /true or false/);

    assert.equal('runtime' in await store.update(r.id, { runtime: false }), false, 'can be switched off before the start');
    assert.equal((await store.update(r.id, { runtime: true })).runtime, true);
    await assert.rejects(store.update(r.id, { compareWith: { api: 'v1' } }), /UI comparison runs the apps already/);
    assert.equal('runtime' in await store.update(r.id, { kind: 'task' }), false, 'it goes with the research kind');
    await store.update(r.id, { kind: 'research', runtime: true });
    await store.update(r.id, { status: 'running' });
    await assert.rejects(store.update(r.id, { runtime: false }), /already started/);
    assert.equal((await store.update(r.id, { runtime: true })).runtime, true, 'the same value is no change');
  });

  test('a UI comparison is a research card with old versions of its repositories', async () => {
    const store = createCardStore(join(dir, 'compare'));
    const c = await store.create({ title: 'Vertaa', kind: 'research', repos: ['web', 'app'], compareWith: 'web=e07537b, app = features/old-ui' });
    assert.deepEqual(c.compareWith, { web: 'e07537b', app: 'features/old-ui' }, 'the text form is read as repo=ref pairs');
    assert.ok(isCompare(c));
    assert.equal(isCompare(await store.create({ title: 'Selvitä', kind: 'research' })), false, 'a plain research card is no comparison');
    assert.equal('compareWith' in await store.create({ title: 'T' }), false, 'other cards carry no empty field');
    assert.deepEqual(parseCompareWith({ web: ' v1.2 ' }), { web: 'v1.2' });
    assert.equal(parseCompareWith(''), null);

    await assert.rejects(store.create({ title: 'x', repos: ['web'], compareWith: { web: 'abc' } }), /UI comparison cards only/, 'a task card cannot have old versions');
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: { app: 'abc' } }), /not one of the card's repositories/);
    for (const bad of ['--upload-pack=x', 'a..b', 'has space', '']) {
      await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: { web: bad } }), ValidationError, bad);
    }
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: 'web' }), /repo=ref/);
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: ['web'] }), ValidationError);

    // Editable until the work starts, then fixed; removing a repository it names is refused.
    assert.deepEqual((await store.update(c.id, { compareWith: { web: 'v2' } })).compareWith, { web: 'v2' });
    await assert.rejects(store.update(c.id, { repos: ['app'] }), /not one of the card's repositories/);
    await store.update(c.id, { status: 'running' });
    await assert.rejects(store.update(c.id, { compareWith: { web: 'v3' } }), /cannot change/);
    assert.deepEqual((await store.update(c.id, { compareWith: { web: 'v2' } })).compareWith, { web: 'v2' }, 'the same value is no change');
  });

  test('a UI comparison covers web, Android or both', async () => {
    const store = createCardStore(join(dir, 'platforms'));
    const both = await store.create({ title: 'Kaikki', kind: 'research', repos: ['web'], compareWith: { web: 'v1' } });
    assert.equal('comparePlatforms' in both, false);
    assert.deepEqual(comparePlatforms(both), ['web', 'android'], 'both by default');
    assert.equal((await store.create({ title: 'Molemmat', kind: 'research', repos: ['web'], compareWith: { web: 'v1' }, comparePlatforms: ['android', 'web'] })).comparePlatforms, undefined, 'both chosen is the default');
    const webOnly = await store.create({ title: 'Web', kind: 'research', repos: ['web'], compareWith: { web: 'v1' }, comparePlatforms: 'Web' });
    assert.deepEqual(webOnly.comparePlatforms, ['web']);
    assert.deepEqual(comparePlatforms(webOnly), ['web']);
    assert.deepEqual(comparePlatforms(await store.create({ title: 'T' })), [], 'not a comparison');
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: { web: 'v1' }, comparePlatforms: ['ios'] }), /not one of web, android/);
    await assert.rejects(store.create({ title: 'x', kind: 'research', repos: ['web'], compareWith: { web: 'v1' }, comparePlatforms: [] }), /at least one/);
    await assert.rejects(store.create({ title: 'x', kind: 'research', comparePlatforms: ['web'] }), /UI comparison cards only/);
    assert.equal(parsePlatforms(null), null);

    // Changes only while the comparison is not running (e.g. stopped: Needs input), so a running agent is not surprised.
    await store.update(webOnly.id, { status: 'running' });
    await assert.rejects(store.update(webOnly.id, { comparePlatforms: ['android'] }), /only while it is stopped/);
    await store.update(both.id, { status: 'needs_input' });
    assert.deepEqual((await store.update(both.id, { comparePlatforms: ['web'] })).comparePlatforms, ['web']);
  });

  test('validation', async () => {
    const store = createCardStore(join(dir, 'store2'));
    await assert.rejects(store.create({ title: '  ' }), ValidationError);
    await assert.rejects(store.create({ title: 'x', priority: 'urgent' }), ValidationError);
    await assert.rejects(store.create({ title: 'x', after: 'c-nope' }), ValidationError);
    const c = await store.create({ title: 'x' });
    await assert.rejects(store.update(c.id, { status: 'bogus' }), ValidationError);
    await assert.rejects(store.get('../etc'), NotFoundError);
    await assert.rejects(store.get('c-missing'), NotFoundError);
  });
});

describe('http api', () => {
  const token = 'test-token';
  let server, base;
  before(async () => {
    server = createApp({ dataDir: join(dir, 'http'), token });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const auth = { Cookie: `ac_token=${token}`, 'Content-Type': 'application/json' };

  test('rejects without token', async () => {
    assert.equal((await fetch(`${base}/api/cards`)).status, 401);
    assert.equal((await fetch(`${base}/?token=wrong`, { redirect: 'manual' })).status, 401);
  });

  test('token in URL sets cookie and redirects', async () => {
    const res = await fetch(`${base}/?token=${token}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('set-cookie'), /ac_token=test-token; HttpOnly; SameSite=Strict/);
  });

  test('rejects foreign Host header', async () => {
    const port = server.address().port;
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/cards', headers: { Cookie: auth.Cookie, Host: 'evil.example' } },
        (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  });

  test('create, patch, list over HTTP', async () => {
    const created = await fetch(`${base}/api/cards`, { method: 'POST', headers: auth, body: JSON.stringify({ title: 'Hello' }) });
    assert.equal(created.status, 201);
    const card = await created.json();
    const patched = await fetch(`${base}/api/cards/${card.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ status: 'archive' }) });
    assert.equal((await patched.json()).status, 'archive');
    const list = await (await fetch(`${base}/api/cards`, { headers: auth })).json();
    assert.equal(list.length, 1);
    const bad = await fetch(`${base}/api/cards`, { method: 'POST', headers: auth, body: '{}' });
    assert.equal(bad.status, 400);
    assert.equal((await fetch(`${base}/api/cards/c-missing`, { headers: auth })).status, 404);
  });

  test('refuses hand-made moves that skip the process, allows the legal ones', async () => {
    const card = await (await fetch(`${base}/api/cards`, { method: 'POST', headers: auth, body: JSON.stringify({ title: 'Moves' }) })).json();
    const move = (status) => fetch(`${base}/api/cards/${card.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ status }) });
    for (const status of ['running', 'review', 'done', 'ready']) assert.equal((await move(status)).status, 400, `inbox -> ${status}`);
    assert.equal((await move('inbox')).status, 200, 'staying put is fine');
    assert.equal((await move('archive')).status, 200);
    assert.equal((await move('inbox')).status, 200, 'restore from archive');
    const meta = await (await fetch(`${base}/api/meta`, { headers: auth })).json();
    assert.deepEqual(meta.moves.running, []);
  });

  test('lists git repositories under the repos root', async () => {
    const names = await (await fetch(`${base}/api/repos`, { headers: auth })).json();
    assert.ok(Array.isArray(names));
  });
});
