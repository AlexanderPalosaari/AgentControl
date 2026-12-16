import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../server.js';
import { createClaude, createCliHealth, isStartFailure } from '../lib/claude.js';

const fake = fileURLToPath(new URL('./fake-agents.js', import.meta.url));
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const missing = join(tmpdir(), 'agentcontrol-no-such-claude.exe'); // a claude that cannot be started, as during an update

describe('Claude CLI health', () => {
  test('goes down once, counts further failures, and comes back once', () => {
    const health = createCliHealth();
    const seen = [];
    health.subscribe((h) => seen.push(h));
    health.started(); // already up: nothing to say
    health.failed(new Error('spawn UNKNOWN'));
    health.failed(new Error('spawn EBUSY'));
    health.failed(new Error('spawn ENOENT'));
    assert.equal(seen.length, 1, 'one notice for the whole outage');
    assert.equal(seen[0].ok, false);
    assert.equal(seen[0].error, 'spawn UNKNOWN');
    assert.deepEqual({ ok: health.get().ok, failures: health.get().failures, error: health.get().error }, { ok: false, failures: 3, error: 'spawn ENOENT' });
    health.started();
    health.started();
    assert.equal(seen.length, 2);
    assert.equal(seen[1].ok, true);
    assert.equal(seen[1].failures, 3);
    assert.ok(seen[1].downMs >= 0);
    assert.equal(health.get().ok, true);
  });

  test('a claude that does not start marks its failure as a start failure, and the shared health hears it after the retries', async () => {
    const health = createCliHealth();
    const claude = createClaude({ command: missing, retries: 2, retryDelayMs: 1, health });
    await assert.rejects(claude.exec(['--version']), (e) => isStartFailure(e));
    assert.equal(health.get().ok, false);
    assert.equal(health.get().failures, 1, 'one failure per call that gave up, not one per attempt');
    const good = createClaude({ command: process.execPath, prefixArgs: ['-e', 'console.log("ok")'], health });
    const r = await good.exec([]);
    assert.equal(r.code, 0);
    assert.equal(health.get().ok, true, 'any process that starts brings it back');
  });
});

describe('the runner while the Claude CLI does not start', () => {
  let dir, data, server, base, current;
  const token = 'test-token';
  const health = createCliHealth();
  const logs = [];
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { Cookie: `ac_token=${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentcontrol-cli-'));
    data = join(dir, 'data');
    const reposRoot = join(dir, 'repos');
    const state = join(dir, 'fake-state');
    await mkdir(state, { recursive: true });
    await mkdir(reposRoot, { recursive: true });
    Object.assign(process.env, { FAKE_STATE: state, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
    sh(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    sh(reposRoot, 'clone', '-q', join(dir, 'origin.git'), 'demo');
    writeFileSync(join(reposRoot, 'demo', 'a.txt'), 'v1\n');
    sh(join(reposRoot, 'demo'), 'add', '.');
    sh(join(reposRoot, 'demo'), 'commit', '-qm', 'init');
    sh(join(reposRoot, 'demo'), 'push', '-q', 'origin', 'HEAD:main');
    sh(join(reposRoot, 'demo'), 'fetch', '-q', 'origin');
    // One health, two executables: the test switches from the broken one to the working one, as an update finishing would.
    const bad = createClaude({ command: missing, retries: 1, retryDelayMs: 1, health });
    const good = createClaude({ command: process.execPath, prefixArgs: [fake], retries: 1, health });
    current = bad;
    const claude = {
      health,
      get command() { return current.command; },
      get prefixArgs() { return current.prefixArgs; },
      run: (opts) => current.run(opts),
      exec: (args, opts) => current.exec(args, opts),
    };
    claude.useGood = () => { current = good; };
    server = createApp({
      dataDir: data, token, reposRoot, claude,
      runner: { tickMs: 3600_000, trust: async () => {}, openWindow: async () => {} },
    });
    server.journal.subscribe((e) => logs.push(e));
    server.useGood = claude.useGood;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  test('a card whose agent cannot start goes back to Ready, nothing is started while it is down, and it starts once the CLI works', async () => {
    const card = (await call('POST', '/api/cards', { title: 'Add login', brief: 'b', repos: ['demo'] })).body;
    await server.store.update(card.id, { status: 'ready' });
    await server.runner.tick();
    assert.equal((await server.store.get(card.id)).status, 'ready', 'back to Ready, not Needs input');
    const run = JSON.parse(readFileSync(join(data, 'cards', card.id, 'run.json'), 'utf8'));
    assert.match(run.error, /Claude CLI ei käynnistynyt/);
    assert.equal(health.get().ok, false);

    const next = await call('GET', '/api/next');
    assert.equal(next.status, 200);
    const item = next.body.yourTurn.find((x) => x.title === 'Claude CLI');
    assert.ok(item, 'your turn says the CLI does not start');

    await server.runner.tick(); // still down: the probe fails and nothing is tried
    assert.equal((await server.store.get(card.id)).status, 'ready');

    server.useGood();
    await server.runner.tick(); // the probe works: the card starts on the worktree the failed attempt made
    assert.equal(health.get().ok, true);
    assert.equal((await server.store.get(card.id)).status, 'running');
    const started = JSON.parse(readFileSync(join(data, 'cards', card.id, 'run.json'), 'utf8'));
    assert.equal(started.state, 'running');
    assert.equal(started.error, null);

    const lines = logs.map((e) => e.text);
    assert.equal(lines.filter((t) => /Claude CLI ei käynnisty/.test(t)).length, 1, 'the outage is logged once');
    assert.equal(lines.filter((t) => /Claude CLI toimii taas/.test(t)).length, 1, 'and the recovery once');
    assert.equal(lines.filter((t) => /Agentin käynnistys epäonnistui/.test(t)).length, 0, 'no per-card error');
  });
});
