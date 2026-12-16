import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createApp } from '../server.js';
import { createClaude } from '../lib/claude.js';
import { emptyUsage } from '../lib/usage.js';

const fake = fileURLToPath(new URL('./fake-agents.js', import.meta.url));
const headers = { Cookie: 'ac_token=t', 'Content-Type': 'application/json' };
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const VERIFIED = '# Valmis\n\n## Verification\n- Tested: ran the unit tests of the changed code, all 3 passed.\n';

let dir, state, data, reposRoot, server, runner, base;
const reviews = []; // what the (fake) reviewer was asked to review
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const getRun = (id) => JSON.parse(readFileSync(join(data, 'cards', id, 'run.json'), 'utf8'));
const jobs = () => JSON.parse(readFileSync(join(state, 'jobs.json'), 'utf8'));
const setJob = (id, patch) => {
  const all = jobs();
  Object.assign(all.find((j) => j.id === id), patch);
  writeFileSync(join(state, 'jobs.json'), JSON.stringify(all));
};
const calls = () => readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map(JSON.parse);

/** The agent of a running card says it is done: its turn is over and report.md is there. */
async function finish(id, report = VERIFIED) {
  writeFileSync(join(data, 'cards', id, 'report.md'), report);
  setJob(getRun(id).agentId, { status: 'idle', state: 'done' });
  await runner.tick();
  await runner.settled();
}

/** A card whose agent changed `file` to `text` and is now in review. */
async function reviewed(title, file, text, extra = {}) {
  const card = (await call('POST', '/api/cards', { title, brief: 'x', repos: ['demo'], ...extra })).body;
  await server.store.update(card.id, { status: 'ready' });
  await runner.tick();
  const wt = getRun(card.id).worktrees[0];
  writeFileSync(join(wt.path, file), text);
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', title);
  await finish(card.id);
  assert.equal((await call('GET', `/api/cards/${card.id}`)).body.status, 'review');
  return card;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentcontrol-integration-'));
  state = join(dir, 'fake-state');
  data = join(dir, 'data');
  reposRoot = join(dir, 'repos');
  await mkdir(state, { recursive: true });
  await mkdir(reposRoot, { recursive: true });
  Object.assign(process.env, { FAKE_STATE: state, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  sh(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  sh(reposRoot, 'clone', '-q', join(dir, 'origin.git'), 'demo');
  writeFileSync(join(reposRoot, 'demo', 'a.txt'), 'one\ntwo\nthree\n');
  sh(join(reposRoot, 'demo'), 'add', '.');
  sh(join(reposRoot, 'demo'), 'commit', '-qm', 'init');
  sh(join(reposRoot, 'demo'), 'push', '-q', 'origin', 'HEAD:main');
  sh(join(reposRoot, 'demo'), 'fetch', '-q', 'origin');
  sh(join(reposRoot, 'demo'), 'remote', 'set-head', 'origin', 'main');
  const reviewer = { review: async (opts) => { reviews.push(opts); return { summary: 'ok', findings: [], cost: 0, usage: emptyUsage() }; } };
  server = createApp({
    dataDir: data, token: 't', reposRoot, reviewer,
    claude: createClaude({ command: process.execPath, prefixArgs: [fake] }),
    runner: { dayLimit: 10, nightLimit: 10, tickMs: 3600_000 },
  });
  runner = server.runner;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const c of (await call('GET', '/api/cards')).body) await server.store.update(c.id, { status: 'archive' });
  reviews.length = 0;
});

describe('integration cards', () => {
  test('foresees the conflicts, merges what it can before the agent starts, and leaves the conflict to it', async () => {
    const c = await reviewed('Lisää tiedosto C', 'c.txt', 'c\n');
    const a = await reviewed('Muuta riviä kaksi (A)', 'a.txt', 'one\nTWO by A\nthree\n');
    const b = await reviewed('Muuta riviä kaksi (B)', 'a.txt', 'one\nTWO by B\nthree\n');
    await server.store.update(a.id, { deps: [{ id: c.id, kind: 'planned' }] }); // A was designed against C
    reviews.length = 0;

    const candidates = (await call('GET', '/api/integrations/candidates')).body;
    assert.deepEqual(candidates.map((x) => x.id).sort(), [a.id, b.id, c.id].sort());
    assert.equal(candidates.find((x) => x.id === a.id).repos[0].commits, 1);

    // A waits for C, so C goes first although the person picked A first; B conflicts with A in a.txt.
    const preview = (await call('POST', '/api/integrations/preview', { cards: [a.id, b.id, c.id] })).body;
    assert.deepEqual(preview.cards.map((x) => x.id), [c.id, a.id, b.id]);
    const steps = preview.forecast.demo.steps;
    assert.deepEqual(steps.map((s) => s.conflicts), [[], [], ['a.txt']]);
    assert.deepEqual(preview.forecast.demo.overlaps, [{ file: 'a.txt', cards: [a.title, b.title] }]);
    assert.equal(preview.repos.demo.base, 'origin/main');

    const tipOf = (id) => sh(join(reposRoot, 'demo'), 'rev-parse', `refs/heads/${getRun(id).worktrees[0].branch}`);
    const tips = [a, b, c].map((x) => [x.id, tipOf(x.id)]);
    const made = await call('POST', '/api/integrations', { cards: [a.id, b.id, c.id], note: 'Testaa kirjautuminen.', start: true });
    assert.equal(made.status, 201);
    const card = made.body.card;
    assert.equal(card.status, 'ready', 'the merge plan is the plan: straight to Ready');
    assert.match(card.title, /^Integraatio: /);
    assert.deepEqual(card.repos, ['demo']);
    assert.deepEqual(card.integration.repos.demo.merges.map((m) => m.card), [c.id, a.id, b.id]);
    assert.equal(card.integration.repos.demo.base, 'main');
    assert.match(card.brief, /menee ristiriitaan tiedostoissa a\.txt/);
    assert.match(card.brief, /Testaa kirjautuminen\./);

    await runner.tick();
    const run = getRun(card.id);
    assert.equal(run.state, 'running');
    const [r] = run.integration.repos;
    assert.deepEqual(r.merged.map((m) => m.card), [c.id, a.id]);
    assert.equal(r.conflict.card, b.id);
    assert.deepEqual(r.conflict.files, ['a.txt']);
    const wt = run.worktrees[0];
    assert.ok(existsSync(join(wt.path, 'c.txt')), 'C is merged in');
    assert.ok(sh(wt.path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), 'the conflicting merge waits for the agent');
    for (const [id, sha] of tips) assert.equal(tipOf(id), sha, 'the cards\' own branches are untouched');

    const prompt = readFileSync(join(data, 'cards', card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /## Integration/);
    assert.match(prompt, /stopped with conflicts in: a\.txt/);
    assert.ok(prompt.includes(join(data, 'cards', a.id).split(/[\\/]/).pop()), 'the merged cards\' reports are named');
    assert.doesNotMatch(prompt, /No plan was written/);
    const started = calls().findLast((x) => x.args[0] === '--bg');
    assert.ok(started.args.includes('Bash(git merge:*)'), 'it may merge the rest itself');

    // The agent resolves the conflict; the review then looks at that resolution only.
    writeFileSync(join(wt.path, 'a.txt'), 'one\nTWO by A and B\nthree\n');
    sh(wt.path, 'add', 'a.txt');
    sh(wt.path, 'commit', '-q', '--no-edit');
    await finish(card.id);
    assert.equal(reviews.length, 1);
    assert.match(reviews[0].focus, /integrates other cards' branches/);
    assert.match(reviews[0].focus, /--remerge-diff/);
    assert.doesNotMatch(reviews[0].focus, /its own commits/, 'the merged cards\' commits are not the integration\'s own');
    assert.equal((await call('GET', `/api/cards/${card.id}`)).body.status, 'review');
  });

  test('a clean integration is not reviewed again: every change in it was reviewed on its own card', async () => {
    const x = await reviewed('Tiedosto X', 'x.txt', 'x\n');
    const y = await reviewed('Tiedosto Y', 'y.txt', 'y\n');
    reviews.length = 0;
    const { card } = (await call('POST', '/api/integrations', { cards: [x.id, y.id], title: 'X ja Y yhdessä' })).body;
    assert.equal(card.status, 'inbox', 'without start it waits to be refined like any card');
    await server.store.update(card.id, { status: 'ready' });
    await runner.tick();
    assert.equal(getRun(card.id).integration.repos[0].conflict, null);
    await finish(card.id);
    assert.equal(reviews.length, 0);
    assert.match(getRun(card.id).review.summary, /nothing to review/);
    assert.equal((await call('GET', `/api/cards/${card.id}`)).body.status, 'review');
  });

  test('refuses what cannot be combined', async () => {
    const x = await reviewed('Tiedosto Z', 'z.txt', 'z\n');
    assert.equal((await call('POST', '/api/integrations/preview', { cards: [x.id] })).status, 400);
    const fresh = (await call('POST', '/api/cards', { title: 'Ei vielä tehty', repos: ['demo'] })).body;
    const res = await call('POST', '/api/integrations/preview', { cards: [x.id, fresh.id] });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Ei vielä tehty/);
    const bad = await call('POST', '/api/cards', { title: 'x', repos: ['demo'], integration: { cards: [{ id: x.id }, { id: fresh.id }], repos: { demo: { base: 'main', merges: [{ card: x.id, branch: '-x' }] } } } });
    assert.equal(bad.status, 400, 'a branch that reads as an option never reaches git');
  });
});
