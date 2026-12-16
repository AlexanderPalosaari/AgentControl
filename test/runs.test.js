import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createApp } from '../server.js';
import { createClaude } from '../lib/claude.js';

const fake = fileURLToPath(new URL('./fake-agents.js', import.meta.url));
const token = 't';
const headers = { Cookie: `ac_token=${token}`, 'Content-Type': 'application/json' };
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

let dir, state, data, reposRoot, server, runner, base, clock;
const windows = []; // console windows the runner asked to open (a fake: no real window)
const trusted = []; // folders the runner asked to mark trusted (a fake: never the real Claude config)
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const newCard = async (extra = {}) => {
  const card = (await call('POST', '/api/cards', { title: 'Add login', brief: 'make it so', repos: ['demo'], ...extra })).body;
  return card;
};
const ready = async (extra) => {
  const card = await newCard(extra);
  await server.store.update(card.id, { status: 'ready' });
  return card;
};
const getCard = async (id) => (await call('GET', `/api/cards/${id}`)).body;
const getRun = (id) => JSON.parse(readFileSync(join(data, 'cards', id, 'run.json'), 'utf8'));
const ageRun = (id) => {
  const run = getRun(id);
  run.updatedAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(join(data, 'cards', id, 'run.json'), JSON.stringify(run));
};
const jobs = () => JSON.parse(readFileSync(join(state, 'jobs.json'), 'utf8'));
const setJob = (id, patch) => {
  const all = jobs();
  const job = all.find((j) => j.id === id);
  for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete job[k]; else job[k] = v; }
  writeFileSync(join(state, 'jobs.json'), JSON.stringify(all));
};
const calls = () => (existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map(JSON.parse) : []);
const cardFile = (id, name) => join(data, 'cards', id, name);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentcontrol-runs-'));
  state = join(dir, 'fake-state');
  data = join(dir, 'data');
  reposRoot = join(dir, 'repos');
  await mkdir(state, { recursive: true });
  await mkdir(reposRoot, { recursive: true });
  Object.assign(process.env, {
    FAKE_STATE: state, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  });
  // A repo with an origin whose main is ahead of nothing local, so worktrees fork from origin/main.
  sh(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  sh(reposRoot, 'clone', '-q', join(dir, 'origin.git'), 'demo');
  writeFileSync(join(reposRoot, 'demo', 'a.txt'), 'v1\n');
  sh(join(reposRoot, 'demo'), 'add', '.');
  sh(join(reposRoot, 'demo'), 'commit', '-qm', 'init');
  sh(join(reposRoot, 'demo'), 'push', '-q', 'origin', 'HEAD:main');
  sh(join(reposRoot, 'demo'), 'fetch', '-q', 'origin');
  sh(join(reposRoot, 'demo'), 'remote', 'set-head', 'origin', 'main');

  clock = new Date(2026, 9, 13, 12, 0); // noon: day limit applies
  server = createApp({
    dataDir: data, token, reposRoot,
    claude: createClaude({ command: process.execPath, prefixArgs: [fake] }),
    runner: { dayLimit: 2, nightLimit: 3, now: () => clock, tickMs: 3600_000, trust: async (folders) => { trusted.push(...folders); }, openWindow: async (argv, title) => { windows.push({ argv, title }); } },
  });
  runner = server.runner;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});
// Cards from earlier tests must not occupy WIP slots.
beforeEach(async () => {
  runner.setEnabled(true);
  for (const c of (await call('GET', '/api/cards')).body) await server.store.update(c.id, { status: 'archive' });
});

describe('dispatching', () => {
  test('starts a ready card in its own worktree forked from origin/main', async () => {
    const card = await ready();
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    const run = getRun(card.id);
    assert.equal(run.state, 'running');
    assert.match(run.agentId, /^[0-9a-f]{8}$/);
    const wt = run.worktrees[0];
    assert.equal(wt.base, 'origin/main');
    assert.match(wt.branch, /^ac\/c-[a-z0-9]+-add-login$/);
    assert.equal(sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), wt.branch);
    assert.equal(sh(wt.path, 'rev-parse', 'HEAD'), sh(join(reposRoot, 'demo'), 'rev-parse', 'origin/main'));

    assert.ok(trusted.includes(wt.path), 'the worktree is trusted before the agent starts in it');
    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /# Task: Add login/);
    assert.match(prompt, /Never push/);
    assert.ok(prompt.includes(wt.path));

    const started = calls().findLast((c) => c.args[0] === '--bg');
    assert.match(started.args[1], /^Read .*prompt\.md and carry out/);
    assert.equal(started.args[started.args.indexOf('--permission-mode') + 1], 'auto', 'unattended agents should rarely stall on prompts');
    assert.ok(started.args.includes('Bash(git push:*)'), 'push is disallowed');
    assert.equal(realpathSync.native(started.cwd), realpathSync.native(wt.path));
    assert.equal(started.args[started.args.indexOf('--add-dir') + 1], realpathSync.native(join(data, 'cards', card.id)));
  });

  test('the agent can be opened in a console window to answer its permission prompt', async () => {
    const card = await ready();
    await runner.tick();
    const { agentId } = getRun(card.id);
    const res = await call('POST', `/api/cards/${card.id}/run/attach`);
    assert.equal(res.status, 200);
    assert.deepEqual(windows.at(-1).argv.slice(-2), ['attach', agentId]);
    const idle = await newCard();
    assert.equal((await call('POST', `/api/cards/${idle.id}/run/attach`)).status, 400, 'no agent yet');
  });

  test('images pasted into the card are listed in the agent\'s task, inside the card folder it may read', async () => {
    const card = await newCard({ title: 'Match the mock-up' });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082', 'hex');
    const res = await fetch(`${base}/api/cards/${card.id}/attachments`, { method: 'POST', headers: { Cookie: 'ac_token=t', 'Content-Type': 'image/png' }, body: png });
    const { name } = await res.json();
    await server.store.update(card.id, { status: 'ready' });
    await runner.tick();
    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /## Attached images/);
    assert.ok(prompt.includes(join(realpathSync.native(join(data, 'cards', card.id)), 'attachments', name)));
  });

  test('shows what the agent changed against the base, and survives a cleaned-up worktree', async () => {
    const card = await ready();
    await runner.tick();
    const wt = getRun(card.id).worktrees[0];
    assert.deepEqual((await call('GET', `/api/cards/${card.id}/diff`)).body.repos[0].patch, '', 'nothing committed yet');
    writeFileSync(join(wt.path, 'a.txt'), 'v1\nv2\n');
    sh(wt.path, 'commit', '-qam', 'change a');
    const [r] = (await call('GET', `/api/cards/${card.id}/diff`)).body.repos;
    assert.equal(r.repo, 'demo');
    assert.equal(r.base, 'origin/main');
    assert.match(r.patch, /^\+v2$/m);
    assert.match(r.stat, /a\.txt/);
    await rm(wt.path, { recursive: true, force: true });
    assert.equal((await call('GET', `/api/cards/${card.id}/diff`)).body.repos[0].gone, true);
    assert.equal((await call('GET', '/api/cards/c-missing/diff')).status, 404);
  });

  test('respects the WIP limit, priority and "start after"', async () => {
    const dep = await newCard({ title: 'dep' });
    const waiting = await ready({ title: 'waits', after: dep.id });
    const low = await ready({ title: 'low', priority: 'low' });
    const high = await ready({ title: 'high', priority: 'high' });
    const normal = await ready({ title: 'normal' });
    await runner.tick();
    const status = async (c) => (await getCard(c.id)).status;
    assert.equal(await status(high), 'running');
    assert.equal(await status(normal), 'running');
    assert.equal(await status(low), 'ready', 'limit is 2');
    assert.equal(await status(waiting), 'ready');
    assert.deepEqual(await runner.status(), { night: false, limit: 2, running: 2, enabled: true });
  });

  test('uses the night limit at night and can be paused', async () => {
    clock = new Date(2026, 9, 13, 23, 30);
    assert.equal((await runner.status()).limit, 3);
    clock = new Date(2026, 9, 13, 3, 0);
    assert.equal((await runner.status()).limit, 3);
    clock = new Date(2026, 9, 13, 12, 0);
    runner.setEnabled(false);
    const card = await ready();
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'ready');
  });

  test('a failure while starting leaves the card in needs_input with the reason', async () => {
    const card = await ready({ repos: ['missing-repo'] });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'needs_input');
    const run = getRun(card.id);
    assert.equal(run.state, 'failed');
    assert.match(run.error, /Repository not found/);
    assert.equal((await call('POST', `/api/cards/${card.id}/run/retry`)).status, 202);
    assert.equal((await getCard(card.id)).status, 'ready', 'no agent yet, so retry re-queues');
  });

  test('a start interrupted by a restart is re-queued and started again', async () => {
    const card = await newCard();
    await server.store.update(card.id, { status: 'running' });
    writeFileSync(cardFile(card.id, 'run.json'), JSON.stringify({ state: 'starting', agentId: null, worktrees: [], replies: 0 }));
    await runner.tick();
    assert.equal(getRun(card.id).state, 'running');
    assert.equal((await getCard(card.id)).status, 'running');
  });
});

describe('watching', () => {
  const startOne = async (extra) => {
    const card = await ready(extra);
    await runner.tick();
    return { card, run: getRun(card.id) };
  };

  test('report.md finishes the card, moves it to review and stops the idle job', async () => {
    const { card, run } = await startOne();
    writeFileSync(cardFile(card.id, 'report.md'), 'did it');
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    assert.equal(getRun(card.id).state, 'finished');
    assert.ok(calls().some((c) => c.args[0] === 'stop' && c.args[1] === run.agentId));
    assert.equal((await call('GET', `/api/cards/${card.id}/run`)).body.report, 'did it');
  });

  test('a running agent is listed as work that goes on when AgentControl stops', async () => {
    const { card } = await startOne({ title: 'Still working' });
    const res = await call('GET', '/api/activity');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.items, [{ what: 'Toteutus', title: 'Still working', onStop: 'continues' }]);
    assert.equal(res.body.queued, 0);
    await server.store.update(card.id, { status: 'archive' });
  });

  test('a fresh report while the agent is still busy waits out a grace period', async () => {
    const { card } = await startOne();
    writeFileSync(cardFile(card.id, 'report.md'), 'early');
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    const old = new Date(Date.now() - 120_000);
    utimesSync(cardFile(card.id, 'report.md'), old, old);
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
  });

  test('a permission prompt moves the card to needs_input and back when it clears', async () => {
    const { card, run } = await startOne();
    setJob(run.agentId, { status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'needs_input');
    assert.equal(getRun(card.id).waitingFor, 'permission prompt');
    setJob(run.agentId, { status: 'busy', state: 'working', waitingFor: undefined });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    assert.equal(getRun(card.id).waitingFor, null);
  });

  test('an agent from the stricter mode that stalls on a prompt continues by itself in auto mode, once', async () => {
    const { card, run } = await startOne();
    const r = getRun(card.id);
    delete r.permissionMode; // as runs started before agents ran in auto mode
    writeFileSync(join(data, 'cards', card.id, 'run.json'), JSON.stringify(r));
    const { sessionId } = jobs().find((j) => j.id === run.agentId);
    setJob(run.agentId, { status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' });
    await runner.tick();

    const resumed = calls().findLast((c) => c.args[0] === '--bg');
    assert.equal(resumed.args[resumed.args.indexOf('--resume') + 1], sessionId, 'the same conversation continues');
    assert.equal(resumed.args[resumed.args.indexOf('--permission-mode') + 1], 'auto');
    assert.ok(resumed.args.includes('Bash(git push:*)'), 'push stays disallowed');
    const after = getRun(card.id);
    assert.notEqual(after.agentId, run.agentId);
    assert.deepEqual([after.state, after.permissionMode, after.modeSwitched, after.waitingFor], ['running', 'auto', true, null]);
    assert.equal((await getCard(card.id)).status, 'running');
    assert.equal(jobs().find((j) => j.id === run.agentId).state, 'done', 'the stalled job was stopped');

    // Stalling again after the switch is the person's to answer: no endless restarts.
    setJob(after.agentId, { status: 'waiting', state: 'blocked', waitingFor: 'permission prompt' });
    await runner.tick();
    assert.equal(getRun(card.id).agentId, after.agentId);
    assert.equal((await getCard(card.id)).status, 'needs_input');
  });

  test('question.md asks the person; the answer wakes the same session without flags', async () => {
    const { card, run } = await startOne();
    writeFileSync(cardFile(card.id, 'question.md'), 'A or B?');
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'needs_input');
    assert.equal((await call('GET', `/api/cards/${card.id}/run`)).body.question, 'A or B?');

    assert.equal((await call('POST', `/api/cards/${card.id}/run/answer`, { message: '' })).status, 400, 'an answer is required');
    assert.equal((await call('POST', `/api/cards/${card.id}/run/answer`, { message: 'use B' })).status, 202);

    const wake = calls().findLast((c) => c.args.includes('--resume'));
    assert.deepEqual(wake.args.slice(0, 2), ['--bg', '--resume']);
    assert.equal(wake.args.length, 4, 'no flags, so the saved options and id are kept');
    assert.match(wake.args[3], /A person replied\. Read .*1\.md/);
    assert.equal(readFileSync(join(data, 'cards', card.id, 'replies', '1.md'), 'utf8'), 'use B');
    assert.ok(!existsSync(cardFile(card.id, 'question.md')) && existsSync(cardFile(card.id, 'question.1.md')));
    assert.equal(getRun(card.id).agentId, run.agentId);
    assert.equal(jobs().find((j) => j.id === run.agentId).wakes, 1);
    assert.equal((await getCard(card.id)).status, 'running');
    assert.equal((await call('POST', `/api/cards/${card.id}/run/answer`, { message: 'again' })).status, 400, 'still working');
  });

  test('right after starting, status undefined + state working still counts as working', async () => {
    const { card, run } = await startOne();
    setJob(run.agentId, { status: undefined, state: 'working' });
    ageRun(card.id);
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
  });

  test('"not working" is ignored for a few seconds after a (re)start', async () => {
    const { card, run } = await startOne();
    setJob(run.agentId, { status: 'idle', state: 'done' });
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
  });

  test('an agent that ends without a report fails after two observations, not one', async () => {
    const { card, run } = await startOne();
    ageRun(card.id);
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    setJob(run.agentId, { status: 'busy', state: 'working' });
    await runner.tick(); // recovered: the miss counter resets
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'needs_input');
    assert.match(getRun(card.id).error, /without writing report\.md/);
  });

  test('stop, then retry continues the session', async () => {
    const { card, run } = await startOne();
    assert.equal((await call('POST', `/api/cards/${card.id}/run/stop`)).status, 202);
    assert.equal(getRun(card.id).state, 'stopped');
    assert.equal((await getCard(card.id)).status, 'needs_input');
    assert.equal((await call('POST', `/api/cards/${card.id}/run/retry`)).status, 202);
    assert.equal(getRun(card.id).state, 'running');
    assert.equal(getRun(card.id).agentId, run.agentId);
    assert.equal((await call('POST', `/api/cards/${card.id}/run/stop`)).status, 202);
    assert.equal((await call('POST', `/api/cards/${card.id}/run/stop`)).status, 400, 'nothing left to stop');
  });

  test('other (interactive) sessions in `claude agents` are ignored', async () => {
    const { card, run } = await startOne();
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    assert.equal(getRun(card.id).agentId, run.agentId);
  });
});

describe('prompt', () => {
  test('carries the approved plan and the decisions made while refining', async () => {
    const card = await newCard();
    const refineFile = join(data, 'cards', card.id, 'refine.json');
    writeFileSync(refineFile, JSON.stringify({
      state: 'idle', turn: 2, plan: 'Step 1: do the thing', questions: [], ready: true, cost: 0,
      history: [{ turn: 1, answers: { q1: 'B' }, questions: [{ id: 'q1', text: 'Which provider?' }], message: 'keep it small' }],
    }));
    await server.store.update(card.id, { status: 'ready', model: 'sonnet' });
    await runner.tick();
    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /## Approved plan\n\nStep 1: do the thing/);
    assert.match(prompt, /- Which provider\? → B/);
    assert.match(prompt, /Message from the person: keep it small/);
    const started = calls().findLast((c) => c.args[0] === '--bg');
    assert.equal(started.args[started.args.indexOf('--model') + 1], 'sonnet');
    assert.equal(getRun(card.id).model, 'sonnet');
  });

  test('the agent runs on the project\'s model and effort unless the card chose its own', async () => {
    const flag = (c, name) => (c.args.includes(name) ? c.args[c.args.indexOf(name) + 1] : undefined);
    await call('POST', '/api/projects', { name: 'tuned', model: 'opus', effort: 'high' });

    const inherits = await ready({ repos: ['tuned'] });
    await runner.tick();
    let started = calls().findLast((c) => c.args[0] === '--bg');
    assert.deepEqual([flag(started, '--model'), flag(started, '--effort')], ['opus', 'high']);
    assert.deepEqual([getRun(inherits.id).model, getRun(inherits.id).effort], ['opus', 'high'], 'kept in the run, so a resumed agent keeps it');

    const own = await ready({ repos: ['tuned'], model: 'haiku' });
    await runner.tick();
    started = calls().findLast((c) => c.args[0] === '--bg');
    assert.deepEqual([flag(started, '--model'), flag(started, '--effort')], ['haiku', 'high']);
    assert.equal(getRun(own.id).model, 'haiku');

    for (const c of [inherits, own]) await server.store.update(c.id, { status: 'archive' }); // free the two WIP slots
    const plain = await ready(); // repo "demo" is no project
    await runner.tick();
    started = calls().findLast((c) => c.args[0] === '--bg');
    assert.deepEqual([flag(started, '--model'), flag(started, '--effort')], [undefined, undefined]);
    assert.equal(getRun(plain.id).model, null);
  });
});

describe('base branch', () => {
  const demo = () => join(reposRoot, 'demo');
  before(() => {
    // A long-lived branch on origin that main does not have, like features/maui-dev.
    sh(demo(), 'checkout', '-q', '-b', 'tmp-dev', 'origin/main');
    writeFileSync(join(demo(), 'dev.txt'), 'dev only\n');
    sh(demo(), 'add', 'dev.txt');
    sh(demo(), 'commit', '-qm', 'dev work');
    sh(demo(), 'push', '-q', 'origin', 'HEAD:features/dev');
    sh(demo(), 'checkout', '-q', 'main');
    sh(demo(), 'branch', '-q', '-D', 'tmp-dev');
  });

  test('a card with a base branch forks from it, and the agent is told where the work goes', async () => {
    const card = await ready({ title: 'Dev feature', baseBranch: 'origin/features/dev' });
    assert.equal(card.baseBranch, 'features/dev', 'kept the way git names the branch');
    await runner.tick();
    const wt = getRun(card.id).worktrees[0];
    assert.equal(wt.base, 'origin/features/dev');
    assert.equal(wt.forkSha, sh(demo(), 'rev-parse', 'origin/features/dev'));
    assert.equal(sh(wt.path, 'rev-parse', 'HEAD'), wt.forkSha);
    assert.ok(existsSync(join(wt.path, 'dev.txt')), 'the code of the base branch, not main');
    assert.throws(() => sh(wt.path, 'rev-parse', '--abbrev-ref', '@{u}'), 'no upstream until it is pushed');
    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /forked from origin\/features\/dev; the work goes into features\/dev/);
    assert.match(prompt, /Never rebase, reset or recreate it onto another branch/);

    writeFileSync(join(wt.path, 'feature.txt'), 'x\n');
    sh(wt.path, 'add', '.');
    sh(wt.path, 'commit', '-qm', 'feature');
    const [r] = (await call('GET', `/api/cards/${card.id}/diff`)).body.repos;
    assert.equal(r.base, 'origin/features/dev');
    assert.match(r.stat, /feature\.txt/);
    assert.doesNotMatch(r.stat, /dev\.txt/, 'the diff is against the base branch only');
  });

  test('a base branch must exist and be a branch name, and it is fixed once the work has started', async () => {
    const missing = await call('POST', '/api/cards', { title: 'x', repos: ['demo'], baseBranch: 'features/nope' });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /features\/nope was not found in demo/);
    assert.equal((await call('POST', '/api/cards', { title: 'x', repos: ['demo'], baseBranch: 'a..b' })).status, 400);

    const inbox = await newCard();
    const set = await call('PATCH', `/api/cards/${inbox.id}`, { baseBranch: 'features/dev' });
    assert.equal(set.body.baseBranch, 'features/dev');
    assert.equal((await call('PATCH', `/api/cards/${inbox.id}`, { baseBranch: '' })).body.baseBranch, null, 'empty goes back to the default');

    const card = await ready();
    await runner.tick();
    const locked = await call('PATCH', `/api/cards/${card.id}`, { baseBranch: 'features/dev' });
    assert.equal(locked.status, 400);
    assert.match(locked.body.error, /already started from the default branch/);
  });

  test('a project chooses the target branch of its repository; a card can still choose its own', async () => {
    assert.equal((await call('POST', '/api/projects', { name: 'proj' })).status, 201);
    const repo = join(reposRoot, 'proj');
    sh(repo, 'checkout', '-q', '-b', 'dev');
    writeFileSync(join(repo, 'd.txt'), 'd\n');
    sh(repo, 'add', '.');
    sh(repo, 'commit', '-qm', 'dev');
    sh(repo, 'checkout', '-q', 'main');

    assert.equal((await call('POST', '/api/projects/proj/base', { repo: 'proj', branch: 'nope' })).status, 400);
    const set = await call('POST', '/api/projects/proj/base', { repo: 'proj', branch: 'dev' });
    assert.equal(set.status, 200);
    assert.deepEqual([set.body[0].target, set.body[0].base, set.body[0].behind], ['dev', 'dev', 1], 'main is measured against the target branch');

    const inherits = await ready({ title: 'In proj', repos: ['proj'] });
    const own = await ready({ title: 'Own base', repos: ['proj'], baseBranch: 'main' });
    await runner.tick();
    assert.equal(getRun(inherits.id).worktrees[0].base, 'dev');
    assert.ok(existsSync(join(getRun(inherits.id).worktrees[0].path, 'd.txt')));
    assert.equal(getRun(own.id).worktrees[0].base, 'main');

    const cleared = await call('POST', '/api/projects/proj/base', { repo: 'proj', branch: '' });
    assert.equal(cleared.body[0].target, null);
  });

  test('the branch is named with the project\'s prefix, and a retry keeps the branch it had', async () => {
    assert.equal((await call('POST', '/api/projects', { name: 'pref' })).status, 201);
    assert.equal((await call('POST', '/api/projects/pref/settings', { branchPrefix: 'feature/' })).status, 200);
    const card = await ready({ title: 'Add login', repos: ['pref'] });
    await runner.tick();
    const wt = getRun(card.id).worktrees[0];
    assert.match(wt.branch, /^feature\/c-[a-z0-9]+-add-login$/);
    assert.equal(sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), wt.branch);

    await call('POST', `/api/cards/${card.id}/run/stop`);
    writeFileSync(cardFile(card.id, 'run.json'), JSON.stringify({ ...getRun(card.id), state: 'failed', agentId: null })); // as after a failed start
    await call('POST', '/api/projects/pref/settings', { branchPrefix: 'other/' });
    await server.store.update(card.id, { title: 'Add login page' });
    assert.equal((await call('POST', `/api/cards/${card.id}/run/retry`)).status, 202);
    await runner.tick();
    const again = getRun(card.id);
    assert.equal(again.state, 'running', again.error ?? '');
    assert.equal(again.worktrees[0].branch, wt.branch, 'the worktree is reused on its own branch');
  });

  test('a retry refuses a worktree that was started from another base', async () => {
    const card = await ready({ title: 'Moves base' });
    await runner.tick();
    await call('POST', `/api/cards/${card.id}/run/stop`);
    writeFileSync(cardFile(card.id, 'run.json'), JSON.stringify({ ...getRun(card.id), state: 'failed', agentId: null })); // as after a failed start
    await server.store.update(card.id, { baseBranch: 'features/dev' });
    assert.equal((await call('POST', `/api/cards/${card.id}/run/retry`)).status, 202);
    await runner.tick();
    const after = getRun(card.id);
    assert.equal(after.state, 'failed');
    assert.match(after.error, /started from origin\/main, but the card now targets origin\/features\/dev/);
  });

  test('conflicts with a pull request\'s target are merged from origin, freshly fetched', async () => {
    const card = await ready({ title: 'Clashes', baseBranch: 'features/dev' });
    await runner.tick();
    const { worktrees: [wt], agentId } = getRun(card.id);
    writeFileSync(join(wt.path, 'dev.txt'), 'mine\n');
    sh(wt.path, 'commit', '-qam', 'mine');
    writeFileSync(cardFile(card.id, 'report.md'), 'done');
    setJob(agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    writeFileSync(cardFile(card.id, 'prs.json'), JSON.stringify([{ repo: 'demo', branch: wt.branch, target: 'features/dev', id: 1, state: 'active', mergeStatus: 'conflicts' }]));

    // Someone else changes the same line on origin; this clone has not fetched it, and its own features/dev is stale.
    const other = join(dir, 'other');
    sh(dir, 'clone', '-q', '-b', 'features/dev', join(dir, 'origin.git'), 'other');
    writeFileSync(join(other, 'dev.txt'), 'theirs\n');
    sh(other, 'commit', '-qam', 'theirs');
    sh(other, 'push', '-q', 'origin', 'features/dev');
    sh(demo(), 'branch', '-q', 'features/dev', wt.forkSha);

    const res = await call('POST', `/api/cards/${card.id}/resolve-conflicts`);
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual(res.body.resolving, ['dev.txt']);
    assert.equal(sh(wt.path, 'rev-parse', 'MERGE_HEAD'), sh(other, 'rev-parse', 'HEAD'), 'origin\'s branch, not the stale local one');
    assert.match(readFileSync(join(data, 'cards', card.id, 'replies', '1.md'), 'utf8'), /merging origin\/features\/dev: dev\.txt/);
    sh(wt.path, 'merge', '--abort');
    sh(demo(), 'branch', '-q', '-D', 'features/dev');
    await call('GET', '/api/events'); // reading waits for the journal's queued writes, which would outlive the test
  });

  test("reviewers' open comment threads go to the card's agent once each, and its answers wait for the person", async () => {
    const card = await ready({ title: 'Commented' });
    await runner.tick();
    const { worktrees: [wt], agentId } = getRun(card.id);
    writeFileSync(cardFile(card.id, 'report.md'), 'done');
    setJob(agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    assert.equal((await call('POST', `/api/cards/${card.id}/pr/comments`, {})).status, 400, 'no pull request, no threads');

    // As the publisher's poll leaves it: one open thread on the pull request.
    const thread = { id: 5, status: 'active', file: '/login.js', line: 3, comments: [{ id: 1, author: 'Reviewer', content: 'Rename login to signIn', at: '2026-12-01T10:00:00Z' }] };
    writeFileSync(cardFile(card.id, 'prs.json'), JSON.stringify([{ repo: 'demo', branch: wt.branch, target: 'main', id: 9, url: 'https://x/pr/9', state: 'active', mergeStatus: 'succeeded', threads: [thread], resolvedThreads: 0 }]));
    const item = (await call('GET', '/api/next')).body.yourTurn.find((x) => x.card === card.id);
    assert.equal(item.what, 'PR:ssä uusia kommentteja (1)');
    assert.match(item.detail, /Reviewer: Rename login to signIn/);

    const res = await call('POST', `/api/cards/${card.id}/pr/comments`, {});
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(res.body.threads, 1);
    assert.equal((await getCard(card.id)).status, 'running');
    const sent = readFileSync(cardFile(card.id, 'replies/1.md'), 'utf8');
    assert.match(sent, /### demo pull request #9, thread 5 — \/login\.js:3/);
    assert.match(sent, /\*\*Reviewer\*\* \(2026-12-01 10:00\):\nRename login to signIn/);
    assert.match(sent, /pr-replies\.json/);
    assert.match(sent, /Never push/);
    const woke = calls().findLast((c) => c.args.includes('--resume'));
    assert.match(woke.args[3], /Reviewers commented on your pull request\. Read .*1\.md/);
    const prs = JSON.parse(readFileSync(cardFile(card.id, 'prs.json'), 'utf8'));
    assert.deepEqual(prs[0].sentThreads, { 5: 1 }, 'the agent got the thread up to its comment 1');

    // The agent answers and finishes: the answers wait for the person, and the same thread is not news any more.
    const run = getRun(card.id);
    writeFileSync(cardFile(card.id, 'pr-replies.json'), JSON.stringify([{ repo: 'demo', pr: 9, thread: 5, reply: 'Renamed to signIn.', fixed: true }]));
    writeFileSync(cardFile(card.id, 'report.md'), 'renamed');
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    const details = (await call('GET', `/api/cards/${card.id}/run`)).body;
    assert.deepEqual(details.prReplies, [{ repo: 'demo', pr: 9, thread: 5, reply: 'Renamed to signIn.', fixed: true, open: true }]);
    const after = (await call('GET', '/api/next')).body.yourTurn.find((x) => x.card === card.id);
    assert.equal(after.what, 'Agentin vastaukset PR-kommentteihin (1)');
    await call('GET', '/api/events');
  });
});

describe('research cards', () => {
  test('start without refinement, may only read, finish into review without a code review, and clean up when done', async () => {
    const card = await newCard({ title: 'Selvitä kirjautuminen', kind: 'research' });
    assert.equal(card.kind, 'research');
    const res = await call('POST', `/api/cards/${card.id}/research/start`, {});
    assert.equal(res.status, 202);
    assert.equal((await getCard(card.id)).status, 'ready', 'no plan needed: straight to the queue');
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    const run = getRun(card.id);
    assert.equal(run.kind, 'research');
    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /# Research: Selvitä kirjautuminen/);
    assert.match(prompt, /NOT to change code/);
    const started = calls().findLast((c) => c.args[0] === '--bg');
    const allowed = started.args.slice(started.args.indexOf('--allowedTools') + 1, started.args.indexOf('--disallowedTools'));
    assert.ok(allowed.includes('WebSearch') && !allowed.some((t) => /git (add|commit)/.test(t)), 'reads and searches, never commits');
    assert.ok(started.args.includes('Edit') && started.args.includes('Bash(git commit:*)'), 'editing and committing are refused');

    writeFileSync(cardFile(card.id, 'report.md'), '## Vastaus\nnäin se toimii');
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    assert.equal(getRun(card.id).state, 'finished');
    assert.equal(getRun(card.id).review, undefined, 'research changed no code: no code review');

    const wt = run.worktrees[0].path;
    assert.ok(existsSync(wt));
    assert.equal((await call('PATCH', `/api/cards/${card.id}`, { status: 'done' })).status, 200);
    assert.equal(existsSync(wt), false, 'the checkout is removed once the research is done');
    assert.match(readFileSync(cardFile(card.id, 'report.md'), 'utf8'), /näin se toimii/, 'the report stays');
  });

  test('without a repository the agent works in an empty folder of its own', async () => {
    const card = await newCard({ title: 'Vertaile kirjastoja', kind: 'research', repos: [] });
    await call('POST', `/api/cards/${card.id}/research/start`, {});
    await runner.tick();
    const run = getRun(card.id);
    assert.equal(run.state, 'running');
    assert.deepEqual(run.worktrees, []);
    assert.equal(run.cwd, join(data, 'worktrees', card.id, '_research'));
    assert.ok(trusted.includes(run.cwd));
    assert.match(readFileSync(cardFile(card.id, 'prompt.md'), 'utf8'), /No repository/);
  });

  test('only a research card starts this way, and an unmet dependency asks first', async () => {
    const task = await newCard();
    assert.equal((await call('POST', `/api/cards/${task.id}/research/start`, {})).status, 400);
    const a = await newCard({ title: 'A' });
    const b = await newCard({ title: 'B' });
    const r = await newCard({ title: 'R', kind: 'research', deps: [{ id: a.id }, { id: b.id, kind: 'planned' }] });
    const res = await call('POST', `/api/cards/${r.id}/research/start`, {});
    assert.equal(res.status, 409);
    assert.deepEqual(res.body.blockers.map((x) => x.title), ['A', 'B']);
    assert.equal((await getCard(r.id)).status, 'inbox');
    assert.equal((await call('POST', `/api/cards/${r.id}/research/start`, { confirmed: true })).status, 202);
    assert.equal((await getCard(r.id)).status, 'running', 'a confirmed start does not wait in the queue for its dependencies');
  });
});

describe('UI comparison cards', () => {
  let oldSha;
  before(() => {
    // The old version is a tag on today's main; then main moves on, in a clone of its own so the repo's folder stays as it is.
    const repo = join(reposRoot, 'demo');
    sh(repo, 'fetch', '-q', 'origin');
    oldSha = sh(repo, 'rev-parse', 'origin/main');
    sh(repo, 'tag', 'ui-old', oldSha);
    sh(dir, 'clone', '-q', join(dir, 'origin.git'), 'ui-clone');
    writeFileSync(join(dir, 'ui-clone', 'ui.txt'), 'new\n');
    sh(join(dir, 'ui-clone'), 'add', '.');
    sh(join(dir, 'ui-clone'), 'commit', '-qm', 'new ui');
    sh(join(dir, 'ui-clone'), 'push', '-q', 'origin', 'HEAD:main');
  });

  test('run the old version beside the new one, may run apps but never commit, and remove both checkouts when done', async () => {
    const card = await newCard({ title: 'Vertaa UI', kind: 'research', compareWith: { demo: 'ui-old' } });
    assert.equal((await call('POST', `/api/cards/${card.id}/research/start`, {})).status, 202);
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'running');
    const run = getRun(card.id);
    assert.equal(run.compare, true);
    const [old] = run.oldWorktrees;
    assert.deepEqual([old.repo, old.ref, old.sha], ['demo', 'ui-old', oldSha]);
    assert.equal(old.path, join(data, 'worktrees', card.id, '_old', 'demo'));
    assert.equal(sh(old.path, 'rev-parse', 'HEAD'), oldSha);
    assert.equal(sh(old.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'detached: no branch is made for the old side');
    assert.equal(existsSync(join(old.path, 'ui.txt')), false, 'the old side has not got the new commit');
    const wt = run.worktrees[0];
    assert.equal(readFileSync(join(wt.path, 'ui.txt'), 'utf8').trim(), 'new', 'the new side is the base branch as on origin');
    assert.ok(trusted.includes(old.path), 'the old checkout is trusted too');

    const prompt = readFileSync(cardFile(card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /# UI comparison: Vertaa UI/);
    assert.ok(prompt.includes(old.path) && prompt.includes(wt.path), 'both versions are named');
    assert.match(prompt, /AC_vertailu_vanha/);
    assert.match(prompt, /ui-diff\.js/);
    assert.match(prompt, new RegExp(`isolation key \`ac_${card.id.replace(/-/g, '_')}\``));

    const started = calls().findLast((c) => c.args[0] === '--bg');
    const allowed = started.args.slice(started.args.indexOf('--allowedTools') + 1, started.args.indexOf('--disallowedTools'));
    assert.ok(['mcp__chrome-devtools', 'mcp__mobile', 'Bash(adb:*)', 'Bash(dotnet build:*)'].every((t) => allowed.includes(t)), 'drives the browser and the emulators and builds');
    assert.ok(!allowed.some((t) => /git (add|commit|push)/.test(t)), 'never commits');
    assert.ok(started.args.includes('Bash(git commit:*)') && started.args.includes('mcp__mobile__mobile_allocate_remote_device'), 'committing and cloud devices are refused');
    const addDirs = started.args.flatMap((a, i) => (a === '--add-dir' ? [started.args[i + 1]] : []));
    assert.ok(addDirs.includes(realpathSync.native(old.path)), 'the agent may work in the old checkout');

    writeFileSync(cardFile(card.id, 'report.md'), '## Erot\n1 regressio');
    setJob(run.agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'review');
    assert.equal(getRun(card.id).review, undefined, 'a comparison changed no code: no code review');

    assert.equal((await call('PATCH', `/api/cards/${card.id}`, { status: 'done' })).status, 200);
    assert.equal(existsSync(old.path), false, 'the old checkout is removed once the comparison is done');
    assert.equal(existsSync(wt.path), false);
    assert.ok(!sh(join(reposRoot, 'demo'), 'worktree', 'list').includes('_old'), 'and git forgets it');
  });

  test('comparisons run one at a time, since they share the emulators; other cards are not held up', async () => {
    const a = await newCard({ title: 'V1', kind: 'research', compareWith: { demo: 'ui-old' } });
    const b = await newCard({ title: 'V2', kind: 'research', compareWith: { demo: oldSha } });
    const r = await newCard({ title: 'Tavallinen selvitys', kind: 'research' });
    for (const c of [a, b, r]) await call('POST', `/api/cards/${c.id}/research/start`, {});
    await runner.tick();
    assert.equal((await getCard(a.id)).status, 'running');
    assert.equal((await getCard(b.id)).status, 'ready', 'waits for the emulators');
    assert.equal((await getCard(r.id)).status, 'running');

    writeFileSync(cardFile(a.id, 'report.md'), 'valmis');
    setJob(getRun(a.id).agentId, { status: 'idle', state: 'done' });
    await runner.tick();
    assert.equal((await getCard(a.id)).status, 'review');
    assert.equal((await getCard(b.id)).status, 'running', 'the next comparison starts once the emulators are free');
    assert.equal(getRun(b.id).oldWorktrees[0].sha, oldSha, 'a commit works as the old version too');
  });

  test('a web-only comparison runs beside an Android one and keeps away from the emulators', async () => {
    const android = await newCard({ title: 'Mobiili', kind: 'research', compareWith: { demo: 'ui-old' }, comparePlatforms: ['android'] });
    const android2 = await newCard({ title: 'Mobiili 2', kind: 'research', compareWith: { demo: 'ui-old' } }); // both platforms: needs the emulators too
    const web = await newCard({ title: 'Web', kind: 'research', compareWith: { demo: 'ui-old' }, comparePlatforms: ['web'] });
    for (const c of [android, android2, web]) await call('POST', `/api/cards/${c.id}/research/start`, {});
    await runner.tick();
    assert.equal((await getCard(android.id)).status, 'running');
    assert.equal((await getCard(android2.id)).status, 'ready', 'a second Android comparison waits for the emulators');
    assert.equal((await getCard(web.id)).status, 'running', 'the web comparison does not wait');

    const webPrompt = readFileSync(cardFile(web.id, 'prompt.md'), 'utf8');
    assert.match(webPrompt, /compares the WEB app only/);
    assert.doesNotMatch(webPrompt, /AC_vertailu_vanha/, 'no emulator instructions');
    const real = (p) => { try { return realpathSync.native(p); } catch { return null; } }; // earlier tests' worktrees are gone
    const webCwd = real(getRun(web.id).worktrees[0].path);
    const webStart = calls().find((c) => c.args[0] === '--bg' && c.args[1] !== '--resume' && real(c.cwd) === webCwd);
    const allowed = webStart.args.slice(webStart.args.indexOf('--allowedTools') + 1, webStart.args.indexOf('--disallowedTools'));
    assert.ok(allowed.includes('mcp__chrome-devtools') && !allowed.includes('mcp__mobile') && !allowed.includes('Bash(adb:*)'));
    assert.ok(webStart.args.includes('mcp__mobile') && webStart.args.includes('Bash(emulator:*)'), 'the emulator tools are refused');
    assert.match(readFileSync(cardFile(android.id, 'prompt.md'), 'utf8'), /compares the ANDROID app only[\s\S]*AC_vertailu_vanha/);

    // A running comparison can be narrowed to web only: stop it, change what it covers, and wake it with a message.
    // It keeps its session, and the emulators are free for the next Android comparison.
    runner.setLimits({ dayLimit: 3 });
    try {
      assert.equal((await call('POST', `/api/cards/${android.id}/run/stop`, {})).status, 202);
      assert.equal((await call('PATCH', `/api/cards/${android.id}`, { comparePlatforms: ['web'] })).status, 200);
      assert.equal((await call('POST', `/api/cards/${android.id}/run/answer`, { message: 'Vertaa nyt vain web.' })).status, 202);
      assert.equal((await getCard(android.id)).status, 'running');
      await runner.tick();
      assert.equal((await getCard(android2.id)).status, 'running', 'the next Android comparison gets the emulators');
    } finally {
      runner.setLimits({ dayLimit: 2 });
    }
  });

  test('an old version that does not exist stops the start with a clear error', async () => {
    const card = await newCard({ title: 'V?', kind: 'research', compareWith: { demo: 'no-such-tag' } });
    await call('POST', `/api/cards/${card.id}/research/start`, {});
    await runner.tick();
    assert.equal((await getCard(card.id)).status, 'needs_input');
    assert.match(getRun(card.id).error, /no-such-tag was not found/);
  });
});
