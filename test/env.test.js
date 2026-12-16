import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { createEnvironments, envScripts, expand, parseEnvRecipe } from '../lib/env.js';
import { createApp } from '../server.js';
import { createClaude } from '../lib/claude.js';

describe('the recipe', () => {
  test('is read from the text the page sends', () => {
    const r = parseEnvRecipe({
      notes: '  Use -p:UseAppHost=false  ',
      ports: 'api, web  api',
      vars: '# comment\nDB=Host=localhost;Database=app_{key}\nURL = http://localhost:{port:api}\n',
      setup: 'createdb app_{key}\n[Api] copy key {worktree}\\bin',
      teardown: 'dropdb --if-exists app_{key}',
    }, ['Api', 'Web']);
    assert.equal(r.notes, 'Use -p:UseAppHost=false');
    assert.deepEqual(r.ports, ['api', 'web']);
    assert.deepEqual(r.vars, [{ name: 'DB', value: 'Host=localhost;Database=app_{key}' }, { name: 'URL', value: 'http://localhost:{port:api}' }]);
    assert.deepEqual(r.setup, [{ repo: null, run: 'createdb app_{key}' }, { repo: 'Api', run: 'copy key {worktree}\\bin' }]);
    assert.equal(r.teardown.length, 1);
  });

  test('an empty recipe is no recipe', () => {
    assert.equal(parseEnvRecipe({ notes: ' ', ports: '', vars: '', setup: '\n# nothing\n', teardown: [] }, []), null);
  });

  test('refuses what would fail later: unknown placeholders, undeclared ports, foreign repositories, bad names', () => {
    const bad = [
      [{ vars: 'A={nope}' }, /unknown placeholder \{nope\}/],
      [{ vars: 'A={port:db}' }, /\{port:db\} is not one of the ports/],
      [{ setup: '[Other] x' }, /Other is not a repository/],
      [{ setup: 'x {worktree:Other}' }, /\{worktree:Other\} is not a repository/],
      [{ vars: '1A=x' }, /not a variable name/],
      [{ vars: 'A=x\na=y' }, /given twice/],
      [{ vars: 'novalue' }, /NAME=value/],
      [{ ports: 'Bad_Port' }, /not a port name/],
    ];
    for (const [input, re] of bad) assert.throws(() => parseEnvRecipe(input, ['Api']), re, JSON.stringify(input));
  });

  test('placeholders are filled from the card', () => {
    const ctx = { key: 'ac_c1', card: 'c-1', cardDir: 'D', ports: { api: 21000 }, worktrees: { Api: 'W1', Web: 'W2' }, first: 'W1' };
    assert.equal(expand('db_{key} {card} {cardDir} {port:api} {worktree} {worktree:Web}', ctx), 'db_ac_c1 c-1 D 21000 W1 W2');
    assert.equal(expand('{worktree}', { ...ctx, worktree: 'W2' }), 'W2');
  });

  test('the scripts quote values for their shell', () => {
    const { ps1, sh } = envScripts({ A: "it's $HOME" });
    assert.match(ps1, /\$env:A = 'it''s \$HOME'/);
    assert.match(sh, /export A='it'\\''s \$HOME'/);
  });
});

describe('a card\'s environment', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'ac-env-')); });
  after(() => rm(dir, { recursive: true, force: true }));

  function harness(recipe, { fail = () => false } = {}) {
    const cards = new Map();
    const store = {
      dir: (id) => join(dir, id),
      list: async () => [...cards.values()],
      get: async (id) => cards.get(id),
    };
    const steps = [];
    const runStep = async ({ command, cwd, env, onOutput }) => {
      steps.push({ command, cwd, env });
      onOutput(`ran ${command}\n`);
      return { code: fail(command) ? 7 : 0, timedOut: false };
    };
    const envs = createEnvironments({ store, recipeFor: async () => recipe, isolationKey: (id) => `ac_${id}`, runStep, portFree: async () => true, portRange: [30000, 30010] });
    const add = async (id, status = 'running') => {
      const card = { id, title: id, status, repos: ['Api'] };
      cards.set(id, card);
      await mkdir(join(dir, id), { recursive: true });
      return card;
    };
    return { envs, steps, add, cards };
  }
  const recipe = parseEnvRecipe({
    ports: 'api', vars: 'DB=app_{key}\nURL=http://localhost:{port:api}',
    setup: 'create app_{key}\n[Web] only-for-web', teardown: 'drop app_{key}\n[Api] clean {worktree}',
  }, ['Api', 'Web']);

  test('is set up once before the agent, and its variables and ports are the card\'s own', async () => {
    const { envs, steps, add } = harness(recipe);
    const a = await add('a');
    const b = await add('b');
    const run = (id) => ({ worktrees: [{ repo: 'Api', path: join(dir, id, 'wt') }] });
    const ea = await envs.prepare(a, run('a'), { dir: join(dir, 'a') });
    const eb = await envs.prepare(b, run('b'), { dir: join(dir, 'b') });
    assert.equal(ea.vars.DB, 'app_ac_a');
    assert.notEqual(ea.ports.api, eb.ports.api, 'two cards never share a port');
    assert.equal(ea.vars.URL, `http://localhost:${ea.ports.api}`);
    assert.deepEqual(steps.map((s) => s.command), ['create app_ac_a', 'create app_ac_b'], 'a step for a repository the card does not change is skipped');
    assert.equal(steps[0].env.DB, 'app_ac_a', 'the steps see the card\'s variables');
    assert.match(ea.section, /Ports reserved for this card: api = \d+/);
    assert.match(ea.section, /`DB` = `app_ac_a`/);
    assert.match(ea.section, /Setup steps that already ran[\s\S]*create app_ac_a/);
    assert.match(readFileSync(join(dir, 'a', 'env.ps1'), 'utf8'), /\$env:DB = 'app_ac_a'/);
    assert.match(readFileSync(join(dir, 'a', 'env.log'), 'utf8'), /skipped: the card does not work in Web/);

    const again = await envs.prepare(a, run('a'), { dir: join(dir, 'a') }); // a retry of the same card
    assert.equal(steps.length, 2, 'setup is not repeated once it succeeded');
    assert.equal(again.ports.api, ea.ports.api, 'and the card keeps its ports');
  });

  test('a failed setup fails the start, and the next start runs it again', async () => {
    let failing = true;
    const { envs, steps, add } = harness(recipe, { fail: () => failing });
    const c = await add('c');
    const run = { worktrees: [{ repo: 'Api', path: join(dir, 'c', 'wt') }] };
    await assert.rejects(envs.prepare(c, run, { dir: join(dir, 'c') }), /could not be set up: setup step 1 \(create app_\{key\}\) failed with exit code 7/);
    assert.equal((await envs.get('c')).state, 'failed');
    failing = false;
    await envs.prepare(c, run, { dir: join(dir, 'c') });
    assert.equal(steps.length, 2);
    assert.equal((await envs.get('c')).state, 'ready');
  });

  test('done and archived cards are torn down once, with the steps they were set up with', async () => {
    const { envs, steps, add, cards } = harness(recipe);
    const d = await add('d');
    await envs.prepare(d, { worktrees: [{ repo: 'Api', path: join(dir, 'd', 'gone') }] }, { dir: join(dir, 'd') });
    await envs.reconcile();
    assert.equal(steps.length, 1, 'a running card keeps its environment');
    cards.get('d').status = 'done';
    await envs.reconcile();
    await envs.reconcile();
    assert.deepEqual(steps.slice(1).map((s) => s.command), ['drop app_ac_d', `clean ${join(dir, 'd')}`], 'a checkout already removed is replaced by the card folder');
    const st = await envs.get('d');
    assert.equal(st.state, 'torn-down');
    assert.equal(st.teardownError, null);
  });

  test('a card whose project has no recipe gets nothing', async () => {
    const { envs, add } = harness(null);
    assert.equal(await envs.prepare(await add('e'), { worktrees: [] }, { dir: join(dir, 'e') }), null);
    assert.equal(existsSync(join(dir, 'e', 'env.json')), false);
  });
});

describe('in the app', () => {
  let dir, data, reposRoot, state, server, base;
  const headers = { Cookie: 'ac_token=t', 'Content-Type': 'application/json' };
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ac-env-app-'));
    data = join(dir, 'data');
    reposRoot = join(dir, 'repos');
    state = join(dir, 'fake-state');
    await mkdir(state, { recursive: true });
    await mkdir(reposRoot, { recursive: true });
    Object.assign(process.env, { FAKE_STATE: state, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
    sh(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    sh(reposRoot, 'clone', '-q', join(dir, 'origin.git'), 'shop');
    writeFileSync(join(reposRoot, 'shop', 'a.txt'), 'v1\n');
    sh(join(reposRoot, 'shop'), 'add', '.');
    sh(join(reposRoot, 'shop'), 'commit', '-qm', 'init');
    sh(join(reposRoot, 'shop'), 'push', '-q', 'origin', 'HEAD:main');
    sh(join(reposRoot, 'shop'), 'remote', 'set-head', 'origin', 'main');
    const fake = fileURLToPath(new URL('./fake-agents.js', import.meta.url));
    server = createApp({
      dataDir: data, token: 't', reposRoot,
      claude: createClaude({ command: process.execPath, prefixArgs: [fake] }),
      runner: { tickMs: 3600_000, now: () => new Date(2026, 9, 13, 12, 0) },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  test('a card of a project with a recipe starts with its environment set up and described, and gives it back when done', async () => {
    assert.equal((await call('POST', '/api/projects/existing', { path: join(reposRoot, 'shop') })).status, 201);
    const write = (file) => `node -e "require('fs').writeFileSync('${file}',process.env.APP_DB)"`;
    const saved = await call('POST', '/api/projects/shop/env', {
      notes: 'Always build with -p:UseAppHost=false.', ports: 'api', vars: 'APP_DB=shop_{key}',
      setup: write('setup-ran.txt'), teardown: write('teardown-ran.txt'), // both run in the card's worktree
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.env.setup.length, 1);
    assert.equal((await call('POST', '/api/projects/shop/env', { setup: '[Nope] x' })).status, 400);

    // What the owner accepted from earlier cards goes with the notes; a mere proposal does not (see lessons.js).
    await mkdir(join(data, 'lessons'), { recursive: true });
    writeFileSync(join(data, 'lessons', 'shop.json'), JSON.stringify({ lessons: [{ id: 'l-1', text: 'Aja migraatiot ennen testejä.', state: 'accepted' }, { id: 'l-2', text: 'Vasta ehdotus.', state: 'proposed' }] }));

    const card = (await call('POST', '/api/cards', { title: 'Add cart', repos: ['shop'] })).body;
    await server.store.update(card.id, { status: 'ready' });
    await server.runner.tick();
    const run = JSON.parse(readFileSync(join(data, 'cards', card.id, 'run.json'), 'utf8'));
    assert.equal(run.state, 'running', run.error);
    const wt = run.worktrees[0].path;
    assert.equal(readFileSync(join(wt, 'setup-ran.txt'), 'utf8'), `shop_ac_${card.id.replace(/[^a-zA-Z0-9]/g, '_')}`, 'the setup ran in the worktree with the card\'s variables');
    const prompt = readFileSync(join(data, 'cards', card.id, 'prompt.md'), 'utf8');
    assert.match(prompt, /## Notes for agents from the project's owner[\s\S]*UseAppHost=false[\s\S]*## Lessons learned in this project[\s\S]*- Aja migraatiot ennen testejä\./);
    assert.doesNotMatch(prompt, /Vasta ehdotus/);
    const lessons = (await call('GET', '/api/projects/shop/lessons')).body;
    assert.deepEqual(lessons.lessons.map((l) => l.state), ['accepted', 'proposed']);
    assert.equal((await call('POST', '/api/projects/shop/lessons/decide', { id: 'l-2', decision: 'reject' })).body.lessons[1].state, 'rejected');
    assert.match(prompt, /## Development environment of this card[\s\S]*`APP_DB` = `shop_ac_/);
    assert.ok(prompt.indexOf('## Development environment') < prompt.indexOf('## Rules'));

    const details = (await call('GET', `/api/cards/${card.id}/run`)).body;
    assert.equal(details.env.state, 'ready');
    assert.match(details.env.log, /exit 0/);

    await server.store.update(card.id, { status: 'archive' });
    await server.environments.reconcile();
    assert.ok(existsSync(join(wt, 'teardown-ran.txt')), 'the teardown ran when the card was archived');
    assert.equal((await call('GET', `/api/cards/${card.id}/run`)).body.env.state, 'torn-down');
  });

  test('a research card gets the environment and may run the apps only with runtime testing', async () => {
    // The project and its recipe come from the test above.
    const startedWith = async (card) => {
      assert.equal((await call('POST', `/api/cards/${card.id}/research/start`, {})).status, 202);
      await server.runner.tick();
      const run = JSON.parse(readFileSync(join(data, 'cards', card.id, 'run.json'), 'utf8'));
      assert.equal(run.state, 'running', run.error);
      const prompt = readFileSync(join(data, 'cards', card.id, 'prompt.md'), 'utf8');
      const calls = readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const { args } = calls.findLast((c) => c.args[0] === '--bg');
      return { run, prompt, args };
    };
    const tools = (args, flag) => {
      const at = args.indexOf(flag);
      const end = args.findIndex((a, i) => i > at && a.startsWith('--'));
      return args.slice(at + 1, end < 0 ? undefined : end);
    };

    const plain = (await call('POST', '/api/cards', { title: 'Read only', kind: 'research', repos: ['shop'] })).body;
    const p = await startedWith(plain);
    assert.equal(p.run.runtime, undefined);
    assert.equal(existsSync(join(p.run.worktrees[0].path, 'setup-ran.txt')), false, 'a plain research card builds and runs nothing');
    assert.doesNotMatch(p.prompt, /## Development environment of this card/);
    assert.ok(!tools(p.args, '--allowedTools').includes('Bash(dotnet run:*)'));

    const card = (await call('POST', '/api/cards', { title: 'Security, at runtime', kind: 'research', repos: ['shop'], runtime: true })).body;
    assert.equal(card.runtime, true);
    const r = await startedWith(card);
    assert.equal(r.run.runtime, true, 'kept in the run, so a resumed agent keeps its tools');
    assert.ok(existsSync(join(r.run.worktrees[0].path, 'setup-ran.txt')), 'the recipe\'s setup ran in its checkout');
    assert.match(r.prompt, /runtime testing/);
    assert.match(r.prompt, /## Development environment of this card[\s\S]*`APP_DB` = `shop_ac_/);
    assert.match(r.prompt, /only to localhost/);
    const allowed = tools(r.args, '--allowedTools');
    const refused = tools(r.args, '--disallowedTools');
    for (const t of ['Bash(dotnet run:*)', 'Bash(curl:*)', 'Bash(npm audit:*)', 'mcp__chrome-devtools']) assert.ok(allowed.includes(t), t);
    for (const t of ['Edit', 'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(npm install:*)']) assert.ok(refused.includes(t), t);

    await server.store.update(card.id, { status: 'archive' });
    await server.environments.reconcile();
    assert.equal((await call('GET', `/api/cards/${card.id}/run`)).body.env.state, 'torn-down', 'given back like any card\'s');
  });
});
