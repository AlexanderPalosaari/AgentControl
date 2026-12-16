import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createLessons, fixRequestFindings, replySource } from '../lib/lessons.js';

describe('reading the evidence', () => {
  test('a reply is told apart by who wrote it', () => {
    assert.equal(replySource('An automatic code review of your branch found these possible problems.\n1. ...'), 'review');
    assert.equal(replySource('Other work was merged into the base branch while you worked'), 'conflict');
    assert.equal(replySource('People reviewed your pull request on GitHub.\n...'), 'pr');
    assert.equal(replySource('Continue where you left off.'), 'empty');
    assert.equal(replySource('Käytä pnpm:ää, ei npm:ää'), 'person');
  });
  test('a fix request gives its findings, low ones left out', () => {
    const text = 'An automatic code review of your branch found these possible problems.\nCheck each one.\n\n'
      + '1. [medium] demo: src/a.js:4: Missing null check.\n   What goes wrong: it throws.\n2. [low] demo: src/b.js: Naming.\n3. [high] demo: db/1.sql: Migration number taken.';
    assert.deepEqual(fixRequestFindings(text), ['[medium] demo: src/a.js:4: Missing null check.', '[high] demo: db/1.sql: Migration number taken.']);
  });
});

describe('the learning loop', () => {
  let dataDir;
  const cards = [];
  const runs = new Map();
  const refines = new Map();
  const prompts = [];
  const spends = [];
  const logs = [];
  let reply = null; // what the fake claude answers next
  const store = { list: async () => cards, dir: (id) => join(dataDir, 'cards', id) };
  const projects = {
    list: async () => [
      { name: 'demo', path: '/x/demo' },
      { name: 'ws', path: '/x/svc-a', workspace: true, workspaceRepos: [{ name: 'svc-a', path: '/x/svc-a' }, { name: 'svc-b', path: '/x/svc-b' }] },
    ],
    envFor: async (repo) => (repo === 'demo' ? { notes: 'Aja testit komennolla npm test.' } : null),
  };
  const runner = { run: async (id) => runs.get(id) ?? null };
  const refiner = { get: async (id) => refines.get(id) ?? null };
  const claude = {
    run: async ({ args, prompt }) => {
      prompts.push({ args, prompt });
      return reply ?? { structured_output: { lessons: [] }, usage: { input_tokens: 10, output_tokens: 5 } };
    },
  };
  let lessons;
  const later = (s) => new Date(Date.now() + s * 1000).toISOString();

  async function card(id, repo, { replies = [], findings = [], round = 0, finishedAt = later(1) } = {}) {
    cards.push({ id, title: `Kortti ${id}`, repos: [repo], status: 'review' });
    await mkdir(join(dataDir, 'cards', id, 'replies'), { recursive: true });
    for (const [i, text] of replies.entries()) await writeFile(join(dataDir, 'cards', id, 'replies', `${i + 1}.md`), text);
    if (round) await writeFile(join(dataDir, 'cards', id, 'report.md'), '# Report\n\n## Review findings\n\nFixed 1, rejected 2 as a false positive.\n\n## Verification\n\nran npm test');
    runs.set(id, { state: 'finished', finishedAt, replies: replies.length, review: { state: 'done', round, findings } });
  }

  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'agentcontrol-lessons-'));
    lessons = createLessons({
      dataDir, store, projects, runner, refiner, claude, threshold: 2,
      ledger: { record: (kind, usage, extra) => spends.push({ kind, usage, ...extra }) },
      log: (kind, text, extra) => logs.push({ kind, text, ...extra }),
    });
  });
  after(() => rm(dataDir, { recursive: true, force: true }));

  test('learns on its own only after enough new cards, from the review findings, the person\'s corrections and PR comments', async () => {
    // History from before the project was first seen is not learned from by itself.
    await card('old', 'demo', { replies: ['Käytä pnpm:ää'], finishedAt: new Date(Date.now() - 86_400_000).toISOString() });
    await lessons.tick();
    assert.equal(prompts.length, 0);
    assert.equal((await lessons.get('demo')).pending, 0);

    await card('c1', 'demo', {
      round: 1,
      replies: [
        'An automatic code review of your branch found these possible problems.\n\n1. [high] demo: db/7.sql: Migration number 7 is taken.\n2. [low] demo: x.js: Style.',
        'Continue where you left off.',
        'Älä koske tiedostoon legacy/billing.js, se on toisen tiimin.',
      ],
      findings: [{ severity: 'medium', repo: 'demo', file: 'db/8.sql', line: 1, summary: 'Down migration missing.' }],
    });
    assert.equal((await lessons.get('demo')).pending, 1);
    await lessons.tick();
    assert.equal(prompts.length, 0, 'one new card is not enough');

    await card('c2', 'demo', { replies: ['People reviewed your pull request on GitHub.\n\n### db/9.sql:3\n- **Tiina**: Migraation numero on jo käytössä.\n\nAddress every thread.'] });
    refines.set('c2', { history: [{ message: 'Käytä olemassa olevaa Mailer-luokkaa.', answers: { q1: 'Ei' }, questions: [{ id: 'q1', text: 'Lisätäänkö uusi riippuvuus?', recommended: 'Kyllä' }] }] });
    await card('w1', 'svc-b', { replies: ['Toisen projektin korjaus'] }); // the workspace's card: its own count
    reply = { structured_output: { lessons: [
      { text: 'Tarkista vapaa migraationumero ennen uuden migraation lisäämistä.', why: 'Kaksi korttia otti varatun numeron.', cards: ['c1', 'c2', 'nope'] },
      { text: 'Aja testit komennolla npm test.', why: 'jo muistiinpanoissa', cards: [] },
    ] }, usage: { input_tokens: 100, output_tokens: 20 } };
    await lessons.tick();
    await lessons.settled();

    const demo = prompts.find((p) => p.prompt.includes('# Projekti demo'));
    assert.ok(demo, 'the demo project was learned from');
    assert.ok(demo.args.includes('--json-schema'));
    assert.equal(demo.args[demo.args.indexOf('--tools') + 1], '', 'no tools: it only reads what it is given');
    const p = demo.prompt;
    assert.match(p, /Aja testit komennolla npm test\./, 'the owner\'s notes, so they are not proposed again');
    assert.match(p, /\[high\] demo: db\/7\.sql: Migration number 7 is taken\./, 'the first review\'s findings, from the fix request');
    assert.doesNotMatch(p, /Style\./, 'low findings are left out');
    assert.match(p, /Korjauskierroksen jälkeen[^\n]*\n- \[medium\] demo: db\/8\.sql:1: Down migration missing\./, 'what remained after the fix round');
    assert.match(p, /rejected 2 as a false positive/, 'how the agent handled the findings');
    assert.match(p, /Älä koske tiedostoon legacy\/billing\.js/, 'the person\'s reply');
    assert.match(p, /Tiina\*\*: Migraation numero on jo käytössä/, 'the PR comment');
    assert.doesNotMatch(p, /Address every thread/);
    assert.match(p, /Viesti tarkentajalle: Käytä olemassa olevaa Mailer-luokkaa\./);
    assert.match(p, /suositteli "Kyllä", ihminen valitsi "Ei"/, 'an answer against the recommendation is a correction');
    assert.doesNotMatch(p, /Continue where you left off/);
    assert.doesNotMatch(p, /Toisen projektin korjaus/, 'another project\'s cards stay out');
    assert.ok(p.indexOf('(c2)') < p.indexOf('(c1)'), 'newest first');

    const s = await lessons.get('demo');
    assert.equal(s.pending, 0, 'what was learned from does not count again');
    assert.equal(s.lessons.length, 2, 'both proposals are new to the loop (the notes are the model\'s to respect)');
    const [mig] = s.lessons;
    assert.equal(mig.state, 'proposed');
    assert.deepEqual(mig.cards, ['c1', 'c2'], 'only cards that were in the evidence');
    assert.deepEqual(await lessons.proposals(), [{ project: 'demo', count: 2, first: mig.text }]);
    assert.ok(spends.some((x) => x.kind === 'lessons' && x.project === 'demo' && x.usage.input === 100));
    assert.equal(await lessons.contextFor('demo'), null, 'nothing reaches the agents before the person accepts it');

    const before = prompts.length;
    await lessons.tick();
    await lessons.settled();
    assert.equal(prompts.length, before, 'no new cards: no new pass');
  });

  test('the person accepts (in their own words), rejects and retires; only accepted lessons reach the agents', async () => {
    const [mig, notes] = (await lessons.get('demo')).lessons;
    await lessons.decide('demo', { id: mig.id, decision: 'accept', text: 'Tarkista vapaa migraationumero (ls db/) ennen uutta migraatiota.' });
    await lessons.decide('demo', { id: notes.id, decision: 'reject' });
    const ctx = await lessons.contextFor('demo');
    assert.match(ctx, /^## Lessons learned in this project/);
    assert.match(ctx, /- Tarkista vapaa migraationumero \(ls db\/\) ennen uutta migraatiota\./);
    assert.doesNotMatch(ctx, /npm test/);
    assert.equal(await lessons.contextFor('svc-a'), null, 'another project has its own lessons');
    assert.deepEqual(await lessons.proposals(), []);

    // A new pass hears what was accepted and rejected, and the same proposal is never added twice.
    reply = { structured_output: { lessons: [{ text: 'Aja testit komennolla npm test.', why: 'x', cards: [] }, { text: 'Uusi oppi.', why: 'y', cards: ['c1'] }] }, usage: {} };
    await lessons.start('demo');
    await lessons.settled();
    const p = prompts.at(-1).prompt;
    assert.match(p, /## Hyväksytyt opit[^\n]*\n- Tarkista vapaa migraationumero \(ls db\/\)/);
    assert.match(p, /## Hylätyt ehdotukset[^\n]*\n- Aja testit komennolla npm test\./);
    const after = (await lessons.get('demo')).lessons;
    assert.equal(after.length, 3, 'the rejected one came back and was dropped; the new one was added');
    assert.equal(after.at(-1).text, 'Uusi oppi.');

    await lessons.decide('demo', { id: mig.id, decision: 'retire' });
    assert.equal(await lessons.contextFor('demo'), null);
    await assert.rejects(lessons.decide('demo', { id: mig.id, decision: 'retire' }), /Only an accepted lesson/);
    await assert.rejects(lessons.decide('demo', { id: mig.id, decision: 'maybe' }), /decision must be/);
    await assert.rejects(lessons.decide('demo', { id: 'l-nope', decision: 'accept' }), /not found/);
    await assert.rejects(lessons.decide('nope', { id: mig.id, decision: 'accept' }), /not found/);
    await assert.rejects(lessons.decide('demo', { id: after.at(-1).id, decision: 'accept', text: '   ' }), /cannot be empty/);
  });

  test('a workspace\'s lessons go to the agents of every repository in it', async () => {
    reply = { structured_output: { lessons: [{ text: 'Palvelut jakavat tietokannan: muuta skeemaa vain svc-a:ssa.', why: 'z', cards: ['w1'] }] }, usage: {} };
    await lessons.start('ws');
    await lessons.settled();
    assert.match(prompts.at(-1).prompt, /Toisen projektin korjaus/);
    const [l] = (await lessons.get('ws')).lessons;
    await lessons.decide('ws', { id: l.id, decision: 'accept' });
    assert.match(await lessons.contextFor('svc-a'), /muuta skeemaa vain svc-a:ssa/);
    assert.match(await lessons.contextFor('svc-b'), /muuta skeemaa vain svc-a:ssa/);
  });

  test('a failed pass is shown, not retried in a loop, and a project with nothing to learn says so', async () => {
    reply = { is_error: true, result: 'model overloaded', usage: {} };
    await lessons.start('demo');
    await lessons.settled();
    const s = await lessons.get('demo');
    assert.equal(s.error, 'model overloaded');
    assert.equal(s.state, 'idle');
    assert.ok(logs.some((l) => /oppiminen epäonnistui: model overloaded/.test(l.text)));
    assert.equal(s.lessons.length, 3, 'nothing was lost');

    const lonely = createLessons({ dataDir: join(dataDir, 'other'), store: { list: async () => [], dir: () => '' }, projects, runner, claude });
    await lonely.start('demo');
    await lonely.settled();
    assert.match((await lonely.get('demo')).error, /ei ole vielä mitään opittavaa/);

    reply = null;
    await lessons.start('demo');
    await lessons.settled();
    assert.equal((await lessons.get('demo')).error, null, 'the next pass clears it');
    const saved = JSON.parse(await readFile(join(dataDir, 'lessons', 'demo.json'), 'utf8'));
    assert.equal(saved.lessons.length, 3);
  });
});
