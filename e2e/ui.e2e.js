// Real-browser smoke test: boots the server with the fake claude and drives the UI through Chrome.
// Needs a local Chrome/Edge (CHROME_PATH overrides the lookup). Run with `npm run test:e2e`.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { PNG } from 'pngjs';
import puppeteer from 'puppeteer-core';
import { createApp } from '../server.js';
import { createClaude } from '../lib/claude.js';
import { diffImages } from '../lib/compare.js';

const fake = fileURLToPath(new URL('../test/fake-claude.js', import.meta.url));
const fakeSandbox = fileURLToPath(new URL('../test/fake-sandbox-claude.js', import.meta.url));
const token = 't';
const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find((p) => p && existsSync(p));

let dir, server, base, browser, page;
const errors = [];

before(async () => {
  assert.ok(CHROME, 'No Chrome found; set CHROME_PATH');
  dir = await mkdtemp(join(tmpdir(), 'agentcontrol-e2e-'));
  await mkdir(join(dir, 'repos', 'repo-a'), { recursive: true });
  server = createApp({ dataDir: join(dir, 'data'), token, reposRoot: join(dir, 'repos'), claude: createClaude({ command: process.execPath, prefixArgs: [fake] }), sandbox: { claude: createClaude({ command: process.execPath, prefixArgs: [fakeSandbox] }) } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => r.status() >= 400 && !r.url().endsWith('/favicon.ico') && errors.push(`${r.status()} ${r.url()}`));
});
after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('token link logs in and the board loads without console errors', async () => {
  await page.goto(`${base}/?token=${token}`, { waitUntil: 'networkidle0' });
  assert.equal(new URL(page.url()).pathname, '/');
  await page.waitForSelector('#board');
  assert.deepEqual(errors, []);
});

test('creating a card through the dialog shows it on the board', async () => {
  await page.click('#new');
  await page.waitForSelector('#dlg[open]');
  await page.type('#f-title', 'E2E kortti');
  await page.type('#f-brief', 'tee jotain');
  await page.type('#f-repos', 'repo-a');
  await page.click('#form button[type=submit]');
  await page.waitForFunction(() => !document.querySelector('#dlg[open]'));
  await page.waitForFunction(() => [...document.querySelectorAll('.card .title')].some((t) => t.textContent === 'E2E kortti'));
  assert.deepEqual(errors, []);
});

test('clicking the card title opens the detail dialog', async () => {
  await page.evaluate(() => [...document.querySelectorAll('.card .title')].find((t) => t.textContent === 'E2E kortti').click());
  await page.waitForSelector('#detail[open]');
  assert.equal(await page.$eval('#d-title', (e) => e.textContent), 'E2E kortti');
  assert.match(await page.$eval('#d-brief', (e) => e.textContent), /tee jotain/);
});

test('the command field runs commands and follows into the open dialog', async () => {
  const send = async (text) => {
    await page.focus('#cmd-input');
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await send('lisää kortti');
  await page.waitForSelector('#dlg[open] #cmd', { timeout: 5000 });
  await send('sulje');
  await page.waitForFunction(() => !document.querySelector('#dlg[open]') && document.querySelector('#chat-dock > #cmd'));
  await send('/arkistoi e2e kortti');
  await page.waitForFunction(() => [...document.querySelectorAll('#cmd-log .bot')].some((b) => b.textContent.includes('→ Archive')));
  await send('perusta projekti');
  await page.waitForFunction(() => document.querySelector('#cmd-log .bot:last-child')?.textContent.includes('nimeksi'));
  await send('peruuta');
  await page.waitForFunction(() => document.querySelector('#cmd-log .bot:last-child')?.textContent.includes('ohitetaan'));
  assert.equal(await page.$eval('#cmd-ask', (e) => e.textContent), '');
  assert.deepEqual(errors, []);
});

test('"Aloita tarkennus" closes the card dialog and the card moves to Refining on the board', async () => {
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await page.evaluate(() => fetch('/api/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'E2E tarkennus', repos: ['repo-a'] }) }));
  await page.waitForFunction(() => [...document.querySelectorAll('.card .title')].some((t) => t.textContent === 'E2E tarkennus'), { timeout: 8000 });
  await page.evaluate(() => [...document.querySelectorAll('.card .title')].find((t) => t.textContent === 'E2E tarkennus').click());
  await page.waitForSelector('#detail[open]');
  await page.waitForFunction(() => [...document.querySelectorAll('#detail button')].some((b) => b.textContent === 'Aloita tarkennus'));
  await page.evaluate(() => [...document.querySelectorAll('#detail button')].find((b) => b.textContent === 'Aloita tarkennus').click());
  await page.waitForFunction(() => !document.querySelector('#detail[open]'), { timeout: 5000 });
  await page.waitForFunction(() => {
    const col = [...document.querySelectorAll('.col')].find((c) => c.querySelector('h2')?.textContent.includes('Refining'));
    return [...(col?.querySelectorAll('.card .title') ?? [])].some((t) => t.textContent === 'E2E tarkennus');
  }, { timeout: 5000 });
  assert.ok(await page.$$eval('#cmd-log .bot', (els) => els.some((e) => e.textContent.startsWith('Tarkennus aloitettu: E2E tarkennus'))), 'what happened is told in the command log');
  assert.deepEqual(errors, []);
});

test('a project\'s model and effort are chosen in the new-project form and changed in the project dialog', async () => {
  const MODEL = '#pdlg input[list=p-models]';
  const EFFORT = '#pdlg .pair select';
  const project = () => page.evaluate(async () => (await fetch('/api/projects/e2e-proj')).json());
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await page.click('#new-project');
  await page.waitForSelector('#pdlg[open] #p-name');
  await page.type('#p-name', 'e2e-proj');
  await page.type(MODEL, 'opus');
  await page.select(EFFORT, 'high');
  await page.evaluate(() => [...document.querySelectorAll('#pdlg button')].find((b) => b.textContent === 'Luo projekti').click());
  await page.waitForFunction(() => document.getElementById('p-title').textContent === 'e2e-proj');
  assert.deepEqual([(await project()).model, (await project()).effort], ['opus', 'high']);
  assert.equal(await page.$eval(MODEL, (e) => e.value), 'opus', 'the dialog shows what was chosen');
  assert.equal(await page.$eval(EFFORT, (e) => e.value), 'high');

  await page.$eval(MODEL, (e) => { e.value = ''; });
  await page.type(MODEL, 'sonnet');
  await page.select(EFFORT, '');
  await page.evaluate(() => [...document.querySelectorAll('#pdlg button')].find((b) => b.textContent === 'Tallenna').click());
  await page.waitForFunction(async () => (await (await fetch('/api/projects/e2e-proj')).json()).model === 'sonnet');
  assert.deepEqual([(await project()).model, (await project()).effort], ['sonnet', null]);
  await page.waitForFunction(() => [...document.querySelectorAll('#projects .proj')].some((s) => s.title.includes('sonnet') && !s.title.includes('high')));
  assert.deepEqual(errors, []);
});

test('the command centre lists agents with a panel for the chosen one, and the nav switches to the board', async () => {
  await page.goto(`${base}/?view=centre#/keskus`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => [...document.querySelectorAll('#agents .agent .title')].some((t) => t.textContent === 'E2E tarkennus'), { timeout: 8000 });
  await page.evaluate(() => [...document.querySelectorAll('#agents .agent')].find((r) => r.querySelector('.title').textContent === 'E2E tarkennus').click());
  await page.waitForFunction(() => document.querySelector('#agents .panel h2')?.textContent === 'E2E tarkennus');
  assert.equal(await page.$eval('#view-title', (e) => e.textContent), 'Komentokeskus');
  await page.click(".nav a[data-view=taulu]");
  await page.waitForFunction(() => getComputedStyle(document.getElementById('agents')).display === 'none' && getComputedStyle(document.getElementById('board')).display !== 'none');
  assert.equal(await page.$eval('#view-title', (e) => e.textContent), 'Taulu');
  assert.deepEqual(errors, []);
});

test('the changes view shows the diff of a card in review and offers the approval', async () => {
  const p = await browser.newPage();
  const now = new Date().toISOString();
  const card = { id: 'c-fake', title: 'Lisää alennusfunktio', brief: '', repos: ['harjoitus'], priority: 'normal', after: null, model: null, effort: null, status: 'review', createdAt: now, updatedAt: now };
  const patch = ['diff --git a/price.js b/price.js', 'index 1..2 100644', '--- a/price.js', '+++ b/price.js', '@@ -3,3 +3,5 @@',
    ' export function total() {', '-  old', '+  new', ' }', '+export function discounted(a, p) {', '+}', ''].join('\n');
  const run = { state: 'finished', agentId: 'a1', startedAt: now, worktrees: [{ repo: 'harjoitus', path: 'x', branch: 'ac/c-fake', base: 'main' }],
    review: { state: 'done', round: 0, findings: [], summary: 'Kaikki kunnossa', cost: 0.03 } };
  await p.setRequestInterception(true);
  p.on('request', (r) => {
    const u = new URL(r.url());
    const json = (body) => r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (u.pathname === '/api/cards' && r.method() === 'GET') return json([card]);
    if (u.pathname === '/api/cards/c-fake/run') return json({ run, report: null, question: null, commitMessage: 'Lisää alennusfunktio', followups: null, prs: [], localMerge: true });
    if (u.pathname === '/api/cards/c-fake/diff') return json({ repos: [{ repo: 'harjoitus', branch: 'ac/c-fake', base: 'main', stat: '', patch, truncated: false }] });
    return r.continue();
  });
  await p.goto(`${base}/?view=changes#/muutokset`, { waitUntil: 'networkidle0' });
  await p.waitForSelector('#changes .dl.add', { timeout: 8000 });
  assert.equal(await p.$eval('#changes .chead h2', (e) => e.textContent), 'Lisää alennusfunktio');
  assert.equal(await p.$eval('#nav-changes', (e) => e.textContent), '1');
  assert.deepEqual(await p.$$eval('#changes .dl.add, #changes .dl.del', (rows) => rows.map((r) => r.className.split(' ')[1])), ['del', 'add', 'add', 'add']);
  assert.equal(await p.$eval('#changes .dl.add .no:nth-child(2)', (e) => e.textContent), '4', 'new line number comes from the hunk header');
  assert.ok(await p.$$eval('#changes .chead button', (bs) => bs.some((b) => b.textContent === 'Hyväksy työ projektiin')));
  assert.match(await p.$eval('#changes .alert', (e) => e.textContent), /Kaikki kunnossa/);
  await p.close();
});

test('the settings page changes the day limit on the server and holds the voice switches', async () => {
  server.ledger.record('agent', { input: 1200, output: 3400, cacheRead: 50000, cacheWrite: 800 }, { card: 'c-x' });
  await page.goto(`${base}/?view=settings#/asetukset`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#set-runner .stepper button');
  const day = () => page.evaluate(async () => (await (await fetch('/api/settings')).json()).runner.dayLimit);
  const before = await day();
  await page.click('#set-runner button[aria-label="Lisää: Päiväraja"]');
  await page.waitForFunction((n) => document.querySelector('#set-runner .stepper .mono').textContent === String(n), {}, before + 1);
  assert.equal(await day(), before + 1);
  assert.match(await page.$eval('#set-runner .state', (e) => e.textContent), /Tallennettu/);
  await page.waitForFunction(() => document.querySelector('#set-usage')?.textContent.includes('5,4 k'));
  assert.match(await page.$eval('#set-usage', (e) => e.textContent), /Tokenien käyttö[\s\S]*Toteutusagentit/);
  assert.ok(await page.$('#settings #voice-toggle'), 'voice switches live on the settings page');
  assert.equal(await page.$eval('#view-title', (e) => e.textContent), 'Asetukset');
  assert.deepEqual(errors, []);
});

test('the dependency view draws the chains and a finished plan is approved from the "your turn" list', async () => {
  const { writeFile } = await import('node:fs/promises');
  const first = await server.store.create({ title: 'Ketjun alku', repos: ['repo-a'] });
  const second = await server.store.create({ title: 'Ketjun toinen', repos: ['repo-a'], after: first.id });
  await server.store.create({ title: 'Ketjun kolmas', repos: ['repo-a'], after: second.id });
  await server.store.update(first.id, { status: 'refining' });
  await writeFile(join(dir, 'data', 'cards', first.id, 'refine.json'), JSON.stringify({ state: 'idle', turn: 1, summary: 's', questions: [], plan: 'Tee näin ja näin', ready: true, history: [], cost: 0 }));

  await page.goto(`${base}/#/riippuvuudet`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#graph .g-node');
  assert.equal(await page.$$eval('#graph .g-node', (n) => n.length), 3);
  assert.equal(await page.$$eval('#graph .g-edge.blocking', (n) => n.length), 2, 'both links still wait for their predecessor');
  assert.ok(await page.$('#graph .g-edge.crit'), 'the chain is the critical path');

  await page.goto(`${base}/#/keskus`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#next .next-item.plan');
  await page.click('#next .next-item.plan summary');
  await page.waitForFunction(() => document.querySelector('#next .plan-body')?.textContent.includes('Tee näin ja näin'));
  await page.click('#next .next-item.plan button.primary');
  await page.waitForFunction(async () => (await (await fetch('/api/cards')).json()).some((c) => c.title === 'Ketjun alku' && c.status === 'ready'));
  assert.deepEqual(errors, []);
});

test('the sandbox keeps a drawing over a reload and shows it to the AI only from its button', async () => {
  await page.evaluate(() => fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'piirto' }) }));
  await page.goto(`${base}/#/sandbox`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => [...document.querySelectorAll('#sb-project option')].some((o) => o.value === 'piirto'));
  await page.select('#sb-project', 'piirto');
  await page.waitForFunction(() => !document.getElementById('sb-share').disabled);
  assert.equal(await page.$eval('#chat-dock', (e) => getComputedStyle(e).display), 'none', 'the orchestrator steps aside');

  await page.$eval('#sb-canvas', (c) => c.scrollIntoView({ block: 'center' }));
  const box = await (await page.$('#sb-canvas')).boundingBox();
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/sandbox/piirto/canvas') && r.request().method() === 'PUT');
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + box.width * (0.2 + i * 0.06), box.y + box.height * 0.5);
  await page.mouse.up();
  assert.equal((await saved).status(), 200);

  await page.reload({ waitUntil: 'networkidle0' });
  // The line through the middle is drawn again from the saved strokes.
  await page.waitForFunction(() => {
    const c = document.getElementById('sb-canvas');
    if (!c.width) return false;
    const px = c.getContext('2d').getImageData(Math.round(c.width * 0.5) - 3, Math.round(c.height * 0.5) - 3, 7, 7).data; // around the middle
    return px.some((v, i) => i % 4 === 3 && v > 200);
  }, { timeout: 5000 });
  assert.equal(await page.$eval('#sb-log', (e) => e.querySelectorAll('.me').length), 0, 'drawing alone sends nothing');

  await page.click('#sb-share');
  await page.waitForSelector('#sb-log img.sb-thumb', { timeout: 8000 });
  await page.waitForFunction(() => [...document.querySelectorAll('#sb-log .bot')].some((b) => /Näen piirroksen/.test(b.textContent)), { timeout: 8000 });
  assert.ok(await page.$eval('#sb-log img.sb-thumb', (img) => img.complete && img.naturalWidth > 0), 'the thumbnail loads');
  await page.goto(`${base}/#/keskus`, { waitUntil: 'networkidle0' });
  assert.notEqual(await page.$eval('#chat-dock', (e) => getComputedStyle(e).display), 'none');
  assert.deepEqual(errors, []);
});

test('a UI comparison shows old and new under a slider that sweeps, and plays the differences as a presentation', async () => {
  /** A width x height PNG, light grey with a block of another colour. */
  const png = (width, height, block) => {
    const img = new PNG({ width, height });
    for (let i = 0; i < width * height; i++) {
      const x = i % width, y = Math.floor(i / width);
      const inBlock = x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
      img.data.set([...(inBlock ? block.rgb : [235, 235, 235]), 255], i * 4);
    }
    return PNG.sync.write(img);
  };
  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  const card = await page.evaluate(async () => (await fetch('/api/cards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'E2E vertailu', kind: 'research', repos: ['repo-a'], compareWith: { 'repo-a': 'abc1234' } }) })).json());
  const cardDir = join(dir, 'data', 'cards', card.id);
  const put = async (rel, data) => { await mkdir(dirname(join(cardDir, rel)), { recursive: true }); await writeFile(join(cardDir, rel), data); };
  await put('compare/web/tilaus/01-lomake.old.png', png(400, 250, { x: 40, y: 40, w: 200, h: 60, rgb: [30, 90, 200] }));
  await put('compare/web/tilaus/01-lomake.new.png', png(400, 250, { x: 40, y: 40, w: 120, h: 60, rgb: [30, 90, 200] }));
  await put('compare/web/konsoli/01-nakyma.new.png', png(400, 250, { x: 0, y: 0, w: 400, h: 30, rgb: [20, 30, 40] })); // a view only the new one has
  await diffImages(join(cardDir, 'compare'));
  await put('compare/findings.json', JSON.stringify([
    { id: 'F2', platform: 'web', screen: 'Asetukset', pair: null, category: 'intended', severity: 'low', title: 'Uusi asetus', description: 'Uudessa on asetus lisää.', cause: null },
    { id: 'F1', platform: 'web', screen: 'Tilaus', pair: 'web/tilaus/01-lomake', category: 'regression', severity: 'high', title: 'Painike kapeni', description: 'Vanhassa painike on leveä, uudessa kapea.', cause: 'abc1234' },
    { id: 'F3', platform: 'web', screen: 'Konsoli', pair: 'web/konsoli/01-nakyma', category: 'intended', severity: 'low', title: 'Uusi näkymä: Konsoli', description: 'Vain uudessa.', cause: 'abc1234' },
  ]));
  await put('run.json', JSON.stringify({ state: 'finished', kind: 'research', compare: true, platforms: ['web'], worktrees: [], oldWorktrees: [] }));

  // With less motion asked for, a slider does not sweep by itself; the replay button and the presentation still do.
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => [...document.querySelectorAll('.card .title')].some((t) => t.textContent === 'E2E vertailu'), { timeout: 8000 });
  await page.evaluate(() => [...document.querySelectorAll('.card .title')].find((t) => t.textContent === 'E2E vertailu').click());
  await page.waitForFunction(() => [...document.querySelectorAll('#d-compare button')].some((b) => b.textContent === 'Näytä erolista ja kuvat'), { timeout: 5000 });
  await page.evaluate(() => [...document.querySelectorAll('#d-compare button')].find((b) => b.textContent === 'Näytä erolista ja kuvat').click());
  await page.waitForSelector('#d-compare .cmp-slider');
  const slider = '#d-compare .cmp-slider';
  assert.equal(await page.$$eval(slider, (s) => s.length), 1, 'the finding with a pair gets the slider');
  assert.equal(await page.$$eval('#d-compare .cmp-finding .cmp-single', (s) => s.length), 1, 'the view only the new one has shows its one screenshot');
  assert.match(await page.$eval('#d-compare .cmp-finding', (e) => e.textContent), /F1 Painike kapeni/, 'the high one first');

  // Dragging moves the divider to the pointer; the arrow keys move it in steps.
  await page.$eval(slider, (s) => s.scrollIntoView({ block: 'center' }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await page.$eval(slider, (s) => s.classList.contains('sweep')), false, 'no sweep on sight');
  const box = await (await page.$(slider)).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  const pos = () => page.$eval(slider, (s) => Number(s.dataset.pos));
  assert.ok(Math.abs((await pos()) - 25) < 2, `dragged to a quarter, got ${await pos()}`);
  await page.focus(`${slider} .cmp-handle`);
  await page.keyboard.press('ArrowRight');
  assert.ok(Math.abs((await pos()) - 30) < 2, 'one step right');
  assert.equal(await page.$eval(`${slider} .cmp-handle`, (h) => h.getAttribute('aria-valuenow')), String(Math.round(await pos())));

  // The marks are the diff image over both; the side-by-side view still has old, new and diff.
  const button = (text) => page.evaluate((t) => [...document.querySelectorAll('#d-compare .cmp-view button')].find((b) => b.textContent === t).click(), text);
  await button('Korosta erot');
  await page.waitForFunction((sel) => document.querySelector(sel).classList.contains('marks') && document.querySelector(`${sel} .cmp-marks`).width === 400, {}, slider);
  // Only the changed pixels are painted (where the old block was wider), the rest of the layer is transparent.
  const alpha = (x, y) => page.$eval(`${slider} .cmp-marks`, (c, at) => c.getContext('2d').getImageData(at[0], at[1], 1, 1).data[3], [x, y]);
  assert.ok((await alpha(200, 70)) > 0, 'the changed part is marked');
  assert.equal(await alpha(300, 200), 0, 'the unchanged part is not');
  await button('↻ Toista');
  await page.waitForFunction((sel) => document.querySelector(sel).classList.contains('sweep'), {}, slider);
  await button('Rinnakkain');
  assert.equal(await page.$$eval('#d-compare .cmp-view .cmp-pair figure', (f) => f.length), 3);
  await button('Liukusäädin');
  assert.equal(await page.$$eval('#d-compare .cmp-view .cmp-slider', (s) => s.length), 1);

  // The presentation: a summary first, then the differences in the list's order, from the arrow keys.
  await page.evaluate(() => [...document.querySelectorAll('#d-compare button')].find((b) => b.textContent === '▶ Esitys').click());
  await page.waitForSelector('#cmpshow[open].intro');
  assert.deepEqual(await page.$$eval('.cs-count', (c) => c.map((e) => e.textContent)), ['3eroa', '1Rikki', '2Tarkoituksellinen']);
  assert.equal(await page.$$eval('#cs-dots button', (d) => d.length), 4);
  await page.mouse.click(5, 300); // a click on the stage leaves the focus outside the buttons: the keys still work
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.getElementById('cs-title').textContent === 'F1 Painike kapeni');
  await page.waitForFunction(() => document.querySelector('#cs-stage .cmp-slider')?.classList.contains('sweep'), { timeout: 5000 });
  assert.equal(await page.$eval('#cs-count', (e) => e.textContent), '1 / 3');
  await page.keyboard.press('e');
  assert.ok(await page.$eval('#cs-stage .cmp-slider', (s) => s.classList.contains('marks')), 'E shows the marks');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.getElementById('cs-title').textContent === 'F2 Uusi asetus');
  assert.ok(await page.$('#cs-stage .cs-noimage'), 'a difference without a pair says so');
  assert.equal(await page.$eval('#cs-replay', (b) => b.disabled), true, 'nothing to replay');
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.getElementById('cs-title').textContent === 'F3 Uusi näkymä: Konsoli');
  await page.waitForFunction(() => document.querySelector('#cs-stage .cmp-single')?.classList.contains('reveal'), { timeout: 5000 }); // drawn in from the left
  assert.equal(await page.$eval('#cs-stage .cmp-single .cmp-tag', (t) => t.textContent), 'Vain uudessa');
  assert.ok(await page.$eval('#cs-stage .cmp-single img', (i) => i.complete && i.naturalWidth === 400), 'the new one\'s screenshot');
  assert.equal(await page.$eval('#cs-marks', (b) => b.disabled), true, 'no marks without a pair');
  assert.equal(await page.$eval('#cs-next', (b) => b.disabled), true, 'the last one');
  await page.keyboard.press('Home');
  await page.waitForSelector('#cmpshow.intro');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#cmpshow[open]'));
  assert.ok(await page.$('#detail[open]'), 'the card stays open under it');
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: '' }]);
  assert.deepEqual(errors, []);
});
test('two finished cards in Review are combined from the board: the dialog foresees the conflict and makes an integration card', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFile: write } = await import('node:fs/promises');
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  const repo = join(dir, 'repos', 'repo-int');
  await mkdir(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await write(join(repo, 'a.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  for (const [branch, file, text] of [['ac/yksi', 'a.txt', 'yksi\n'], ['ac/kaksi', 'a.txt', 'kaksi\n'], ['ac/kolme', 'c.txt', 'kolme\n']]) {
    git('checkout', '-q', '-b', branch, 'main');
    await write(join(repo, file), text);
    git('add', '.');
    git('commit', '-qm', branch);
  }
  git('checkout', '-q', 'main');
  const ids = {};
  for (const [title, branch] of [['Yksi', 'ac/yksi'], ['Kaksi', 'ac/kaksi'], ['Kolme', 'ac/kolme']]) {
    const c = await server.store.create({ title, repos: ['repo-int'] });
    await server.store.update(c.id, { status: 'review' });
    await write(join(dir, 'data', 'cards', c.id, 'run.json'), JSON.stringify({ state: 'finished', worktrees: [{ repo: 'repo-int', branch, base: 'main', path: repo }] }));
    ids[title] = c.id;
  }

  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => [...document.querySelectorAll('.col .col-act')].some((b) => b.textContent === 'Testaa yhdessä…'));
  await page.evaluate(() => [...document.querySelectorAll('.col .col-act')].find((b) => b.textContent === 'Testaa yhdessä…').click());
  await page.waitForSelector('#intdlg[open]');
  await page.waitForFunction(() => document.querySelectorAll('#int-list input[type=checkbox]').length === 3);
  assert.ok(await page.$eval('#int-start', (b) => b.disabled), 'nothing to make before two are chosen');
  const tick = (title) => page.evaluate((t) => [...document.querySelectorAll('#int-list label')].find((l) => l.textContent.startsWith(t)).querySelector('input').click(), title);
  await tick('Kaksi');
  await tick('Yksi');
  await page.waitForFunction(() => document.querySelector('#int-preview').textContent.includes('ristiriita: a.txt'), { timeout: 8000 });
  const steps = await page.$eval('#int-preview', (e) => e.textContent);
  assert.ok(steps.indexOf('1. Yksi') < steps.indexOf('2. Kaksi'), 'oldest first, whatever the click order');
  assert.match(steps, /1\. Yksi · yhdistyy siististi/);
  assert.match(steps, /2\. Kaksi · ristiriita: a\.txt/);
  assert.equal(await page.$eval('#int-start', (b) => b.disabled), false);

  await page.click('#int-create');
  await page.waitForFunction(() => !document.querySelector('#intdlg[open]') && document.querySelector('#detail[open]'), { timeout: 8000 });
  assert.equal(await page.$eval('#d-title', (e) => e.textContent), 'Integraatio: Yksi + Kaksi');
  assert.match(await page.$eval('#d-meta', (e) => e.textContent), /^Integraatio · Inbox/);
  await page.waitForFunction(() => document.querySelector('#d-integration').textContent.includes('Integraatio yhdistää'));
  assert.deepEqual(await page.$$eval('#d-integration a', (as) => as.map((a) => a.textContent)), ['Yksi', 'Kaksi']);
  assert.match(await page.$eval('#d-brief', (e) => e.textContent), /## Ennuste/);

  // From the merged card's detail: the integration it is in, and starting another one with it chosen.
  await page.evaluate(() => [...document.querySelectorAll('#d-integration a')].find((a) => a.textContent === 'Yksi').click());
  await page.waitForFunction(() => document.querySelector('#d-title').textContent === 'Yksi');
  await page.waitForFunction(() => document.querySelector('#d-integration').textContent.includes('Mukana integraatiossa'));
  assert.ok(await page.$$eval('#d-integration a', (as) => as.some((a) => a.textContent === 'Integraatio: Yksi + Kaksi')));
  await page.evaluate(() => [...document.querySelectorAll('#d-integration button')].find((b) => b.textContent.startsWith('Testaa yhdessä')).click());
  await page.waitForSelector('#intdlg[open]');
  await page.waitForFunction(() => document.querySelectorAll('#int-list input[type=checkbox]').length === 3);
  const checked = await page.$$eval('#int-list label', (ls) => ls.filter((l) => l.querySelector('input').checked).map((l) => l.textContent.split('repo-int')[0]));
  assert.deepEqual(checked, ['Yksi']);
  await page.click('#int-close');
  await page.waitForFunction(() => [...document.querySelectorAll('.card')].some((c) => c.textContent.includes('Integraatio: Yksi + Kaksi') && c.querySelector('.kind-research')?.textContent === 'Integraatio'));
  for (const id of Object.values(ids)) await server.store.update(id, { status: 'archive' });
  assert.deepEqual(errors, []);
});

test('lessons proposed from a project\'s cards are accepted in the project dialog, in the person\'s own words', async () => {
  const { writeFile: write } = await import('node:fs/promises');
  const added = await page.evaluate(async (path) => (await fetch('/api/projects/existing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) })).status, join(dir, 'repos', 'repo-int'));
  assert.equal(added, 201);
  await mkdir(join(dir, 'data', 'lessons'), { recursive: true });
  await write(join(dir, 'data', 'lessons', 'repo-int.json'), JSON.stringify({ since: new Date().toISOString(), lessons: [
    { id: 'l-1', text: 'Tarkista vapaa migraationumero.', why: 'Kaksi korttia otti saman numeron.', cards: ['x', 'y'], state: 'proposed' },
    { id: 'l-2', text: 'Käytä aina tabulaattoreita.', why: 'Yksi kommentti.', cards: [], state: 'proposed' },
  ] }));
  const next = await page.evaluate(async () => (await (await fetch('/api/next')).json()).yourTurn);
  assert.ok(next.some((x) => x.project === 'repo-int' && x.what === 'Opittuja käytäntöjä ehdotettu (2)'), 'your turn tells of the proposals');

  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await page.evaluate(() => openProjectDialog('repo-int'));
  await page.waitForFunction(() => [...document.querySelectorAll('h3')].some((h) => h.textContent === 'Opitut käytännöt'));
  await page.waitForFunction(() => document.querySelectorAll('textarea').length && [...document.querySelectorAll('textarea')].some((t) => t.value === 'Tarkista vapaa migraationumero.'));
  await page.evaluate(() => {
    const t = [...document.querySelectorAll('textarea')].find((x) => x.value === 'Tarkista vapaa migraationumero.');
    t.value = 'Tarkista vapaa migraationumero (ls db/) ennen uutta migraatiota.';
    t.dispatchEvent(new Event('input'));
    t.closest('.task').querySelector('button.primary').click();
  });
  await page.waitForFunction(() => [...document.querySelectorAll('.task')].some((x) => x.textContent.startsWith('Tarkista vapaa migraationumero (ls db/)') && x.textContent.includes('Poista käytöstä')), { timeout: 8000 });
  await page.evaluate(() => [...document.querySelectorAll('textarea')].find((x) => x.value === 'Käytä aina tabulaattoreita.').closest('.task').querySelectorAll('button')[0].click());
  await page.waitForFunction(() => [...document.querySelectorAll('summary')].some((s) => s.textContent.startsWith('Hylätyt (1)')), { timeout: 8000 });
  const state = await page.evaluate(async () => (await (await fetch('/api/projects/repo-int/lessons')).json()).lessons.map((l) => [l.state, l.text]));
  assert.deepEqual(state, [['accepted', 'Tarkista vapaa migraationumero (ls db/) ennen uutta migraatiota.'], ['rejected', 'Käytä aina tabulaattoreita.']]);
  assert.deepEqual(errors, []);
});
