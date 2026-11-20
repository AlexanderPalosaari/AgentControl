import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { PNG } from 'pngjs';
import { createApp } from '../server.js';
import { createClaude } from '../lib/claude.js';
import { compareImage, compareResults, diffImages } from '../lib/compare.js';

const fake = fileURLToPath(new URL('./fake-claude.js', import.meta.url));

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'agentcontrol-compare-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

/** A width x height PNG in one colour, with an optional block of another colour at (x, y). */
function png(width, height, rgb = [240, 240, 240], block = null) {
  const img = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBlock = block && x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
      const [r, g, b] = inBlock ? block.rgb : rgb;
      img.data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(img);
}
const put = async (root, rel, data) => { await mkdir(dirname(join(root, rel)), { recursive: true }); await writeFile(join(root, rel), data); };

describe('pixel diff', () => {
  test('pairs old and new screenshots, marks what changed and lists checkpoints only one side has', async () => {
    const cmp = join(dir, 'card1', 'compare');
    await put(cmp, 'web/login/01-form.old.png', png(40, 30));
    await put(cmp, 'web/login/01-form.new.png', png(40, 30));
    await put(cmp, 'web/login/02-error.old.png', png(40, 30));
    await put(cmp, 'web/login/02-error.new.png', png(40, 30, undefined, { x: 5, y: 5, w: 10, h: 4, rgb: [200, 0, 0] }));
    await put(cmp, 'android/menu/01-main.old.png', png(20, 40));
    await put(cmp, 'android/menu/01-main.new.png', png(20, 50)); // taller: the extra rows count as changed
    await put(cmp, 'android/menu/02-gone.old.png', png(20, 40));
    await put(cmp, 'notes.txt', 'not an image');

    const s = await diffImages(cmp);
    const byId = Object.fromEntries(s.pairs.map((p) => [p.id, p]));
    assert.deepEqual(Object.keys(byId).sort(), ['android/menu/01-main', 'web/login/01-form', 'web/login/02-error']);
    assert.equal(byId['web/login/01-form'].diffPixels, 0, 'identical screenshots do not differ');
    assert.equal(byId['web/login/02-error'].diffPixels, 40, 'the changed block, pixel for pixel');
    assert.equal(byId['web/login/02-error'].diffRatio, Math.round((40 / 1200) * 1e5) / 1e5);
    const tall = byId['android/menu/01-main'];
    assert.deepEqual([tall.sizeOld, tall.sizeNew, tall.width, tall.height], [[20, 40], [20, 50], 20, 50]);
    assert.equal(tall.diffPixels, 20 * 10);
    assert.deepEqual(s.missing, [{ id: 'android/menu/02-gone', has: 'old' }]);

    const diff = PNG.sync.read(readFileSync(join(cmp, 'web/login/02-error.diff.png')));
    assert.deepEqual([diff.width, diff.height], [40, 30]);
    assert.deepEqual([...diff.data.subarray((6 * 40 + 6) * 4, (6 * 40 + 6) * 4 + 3)], [255, 0, 0], 'changed pixels are red in the diff image');
    assert.deepEqual(JSON.parse(readFileSync(join(cmp, 'diff.json'), 'utf8')).pairs.length, 3);

    // A second run reads only .old/.new pairs, so its own diff images are not compared again.
    assert.equal((await diffImages(cmp)).pairs.length, 3);
  });

  test('an empty or missing folder gives an empty summary', async () => {
    assert.deepEqual((await diffImages(join(dir, 'nothing-here'))).pairs, []);
  });
});

describe('results for the page', () => {
  test('known fields only, unknown categories softened, unsafe image paths dropped', async () => {
    const card = join(dir, 'card2');
    await put(join(card, 'compare'), 'diff.json', JSON.stringify({
      generatedAt: '2026-11-20T10:00:00Z',
      pairs: [
        { id: 'web/a/01', old: 'web/a/01.old.png', new: 'web/a/01.new.png', diff: 'web/a/01.diff.png', diffPixels: 5, diffRatio: 0.01, sizeOld: [1, 1], sizeNew: [1, 1] },
        { id: 'web/b/01', old: '../../secret.png', new: 'C:/x.png', diff: 'web/b/01.diff.png', diffPixels: 'x' },
      ],
      missing: [{ id: 'web/c/01', has: 'new' }],
    }));
    await put(join(card, 'compare'), 'findings.json', JSON.stringify([
      { id: 'F1', platform: 'web', screen: 'Kirjautuminen', pair: 'web/a/01', category: 'regression', severity: 'high', title: 'Painike puuttuu', description: 'Uudessa ei ole Kirjaudu-painiketta', cause: 'abc123', extra: '<script>' },
      { title: 'Outo', category: 'weird', severity: 'urgent' },
    ]));
    const r = await compareResults(card);
    assert.equal(r.generatedAt, '2026-11-20T10:00:00Z');
    assert.equal(r.pairs[0].old, 'web/a/01.old.png');
    assert.deepEqual([r.pairs[1].old, r.pairs[1].new, r.pairs[1].diffPixels], [null, null, 0]);
    assert.deepEqual(r.missing, [{ id: 'web/c/01', has: 'new' }]);
    assert.equal(r.findings[0].title, 'Painike puuttuu');
    assert.equal('extra' in r.findings[0], false);
    assert.deepEqual([r.findings[1].id, r.findings[1].category, r.findings[1].severity], ['F2', 'unintended', 'medium']);
    assert.deepEqual(await compareResults(join(dir, 'no-card')), { generatedAt: null, pairs: [], missing: [], findings: [] }, 'a run with no files yet');
  });

  test('images are served only from inside the comparison folder, and only real images', async () => {
    const card = join(dir, 'card3');
    await put(join(card, 'compare'), 'web/a/01.old.png', png(4, 4));
    await put(join(card, 'compare'), 'web/a/fake.png', 'not a png');
    await put(card, 'report.png', png(4, 4)); // in the card folder, outside compare/
    const ok = await compareImage(card, 'web/a/01.old.png');
    assert.equal(ok.contentType, 'image/png');
    for (const bad of ['../report.png', 'web/../../report.png', '/etc/passwd.png', 'web/a/01.old.txt', 'web/a/fake.png', 'web/a/none.png', null, '']) {
      await assert.rejects(compareImage(card, bad), /not found/i, String(bad));
    }
  });
});

describe('over HTTP', () => {
  let server, base;
  before(async () => {
    await mkdir(join(dir, 'http', 'repos', 'demo'), { recursive: true });
    server = createApp({ dataDir: join(dir, 'http', 'data'), token: 't', reposRoot: join(dir, 'http', 'repos'), claude: createClaude({ command: process.execPath, prefixArgs: [fake] }) });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((r) => server.close(r)); });

  test('a comparison card is created from the form\'s text, and its results and images are served', async () => {
    const headers = { Cookie: 'ac_token=t', 'Content-Type': 'application/json' };
    const res = await fetch(`${base}/api/cards`, { method: 'POST', headers, body: JSON.stringify({ title: 'Vertaa', kind: 'research', repos: ['demo'], compareWith: 'demo=67814f6' }) });
    assert.equal(res.status, 201);
    const card = await res.json();
    assert.deepEqual(card.compareWith, { demo: '67814f6' });
    const bad = await fetch(`${base}/api/cards`, { method: 'POST', headers, body: JSON.stringify({ title: 'X', repos: ['demo'], compareWith: { demo: 'abc' } }) });
    assert.equal(bad.status, 400, 'a task card cannot have old versions');

    const cardDir = join(dir, 'http', 'data', 'cards', card.id);
    assert.deepEqual((await (await fetch(`${base}/api/cards/${card.id}/compare`, { headers })).json()).pairs, [], 'nothing yet');
    await put(join(cardDir, 'compare'), 'web/a/01.old.png', png(6, 6));
    await put(join(cardDir, 'compare'), 'web/a/01.new.png', png(6, 6, [0, 0, 0]));
    await diffImages(join(cardDir, 'compare'));
    const results = await (await fetch(`${base}/api/cards/${card.id}/compare`, { headers })).json();
    assert.equal(results.pairs[0].diffRatio, 1);

    const img = await fetch(`${base}/api/cards/${card.id}/compare/image?path=${encodeURIComponent('web/a/01.diff.png')}`, { headers });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${base}/api/cards/${card.id}/compare/image?path=${encodeURIComponent('../card.json')}`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/api/cards/${card.id}/compare`)).status, 401, 'signed in only');
    assert.ok(existsSync(join(cardDir, 'compare', 'diff.json')));
  });
});
