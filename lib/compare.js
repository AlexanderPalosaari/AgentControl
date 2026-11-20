import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { NotFoundError } from './cards.js';

/**
 * UI comparison cards: a research card with old versions (`compareWith`). Its agent runs the OLD and the NEW
 * version side by side (web in a headless browser, Android on two emulators), captures the same checkpoints in
 * both, diffs the screenshots and reports every difference. This file holds what is particular to it: the prompt,
 * the pixel diff, and reading the results for the page.
 *
 * The comparison folder (`compare/` in the card folder) is the contract:
 *   <platform>/<scenario>/<NN-checkpoint>.old.png and .new.png   (the agent's screenshots)
 *   <...>.diff.png and diff.json                                    (written by scripts/ui-diff.js)
 *   findings.json                                                   (the agent's list of differences)
 *   scenarios.md                                                    (what is compared; kept for a re-run)
 */

export const COMPARE_DIR = 'compare';
/** The two identical emulators reserved for comparisons; only one comparison runs at a time (see runs.js). */
export const DEFAULT_EMULATORS = { old: 'AC_vertailu_vanha', new: 'AC_vertailu_uusi' };
export const DIFF_SCRIPT = fileURLToPath(new URL('../scripts/ui-diff.js', import.meta.url));

export const FINDING_CATEGORIES = ['regression', 'unintended', 'intended', 'data'];
export const FINDING_SEVERITIES = ['high', 'medium', 'low'];

const PAIR_RE = /^(.+)\.(old|new)\.png$/;
const MAX_PAIRS = 2000;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const PAD = [255, 0, 255, 255]; // where one image is larger, the other is padded with a colour nothing matches

/** The prompt of a UI comparison card's agent. `key` is the run's isolation key (ports, databases, folders). */
export function buildComparePrompt({ card, run, dir, key, emulators = DEFAULT_EMULATORS, images = '', map = '', platforms = ['web', 'android'] }) {
  const compareDir = join(dir, COMPARE_DIR);
  const short = (sha) => (sha ? sha.slice(0, 7) : '?');
  const oldRepos = new Set(run.oldWorktrees.map((w) => w.repo));
  const web = platforms.includes('web');
  const android = platforms.includes('android');
  const only = web && android ? null : web ? 'web' : 'android';
  return [
    `# UI comparison: ${card.title}`,
    card.brief ? `\n${card.brief}` : '',
    images,
    map ? `\n${map}\n` : '',
    '\nThis is a UI comparison card: run the OLD and the NEW version of the application side by side, drive the same screens and flows in both, capture what each one shows and does, and report every difference, both in how it looks and in how it behaves. You are not here to fix anything.',
    only === 'web' ? '\nThis card compares the WEB app only (in the browser). The Android app is compared by another card, which may be running at the same time and uses the emulators: do not build, start or touch the Android app or any emulator, even where the task above mentions mobile.' : '',
    only === 'android' ? '\nThis card compares the ANDROID app only (on the emulators). The web app is compared by another card, which may be running at the same time: do not compare the web app, even where the task above mentions it. Run the backend the app needs on ports, databases and folders of your own.' : '',
    '\n## Versions',
    ...run.worktrees.map((w, i) => `- NEW${i === 0 ? ' (your cwd)' : ''}: ${w.path} (repo ${w.repo}, ${w.base.replace(/^origin\//, '')} at ${short(w.forkSha)})`),
    ...run.oldWorktrees.map((w) => `- OLD: ${w.path} (repo ${w.repo}, ${w.ref} = ${short(w.sha)})`),
    ...run.worktrees.filter((w) => !oldRepos.has(w.repo)).map((w) => `- ${w.repo} has no old version: it is the same in both, so use its NEW checkout for both.`),
    `- Card folder for your output files: ${dir}`,
    `- Comparison folder: ${compareDir}`,
    '- Commands that must run in another checkout than your cwd: use absolute paths (e.g. `dotnet build <path to project>`, `npm --prefix <folder> run build`) or put `cd "<folder>" && ` in front. Never `git -C`.',
    '\n## Tools',
    web ? '- Web: the chrome-devtools tools drive a headless browser (viewport 1440x900). Open each version in its own page with the same viewport, wait until the page has settled (no spinners, no pending requests) before a screenshot, and save screenshots with the tool\'s file path straight into the comparison folder. Read the console messages and failed network requests in both.' : '',
    android ? `- Android: the mobile tools drive an emulator (screenshots, the elements on screen, taps, swipes, typing, logs). Two identical emulators are reserved for comparisons: \`${emulators.old}\` for OLD on port 5560 (device emulator-5560) and \`${emulators.new}\` for NEW on port 5562 (device emulator-5562). Start each in the background with \`emulator -avd ${emulators.old} -port 5560 -no-window -no-boot-anim -no-snapshot-save -no-audio\` (the other likewise), wait until \`adb -s emulator-5560 shell getprop sys.boot_completed\` prints 1, then on both turn animations off: \`adb -s <device> shell settings put global window_animation_scale 0\`, and the same for transition_animation_scale and animator_duration_scale. Install each version's APK on its own emulator with \`adb -s <device> install -r <apk>\`. From an emulator, this machine's localhost is 10.0.2.2.` : '',
    android ? '- The mobile tools save files only under the temp folder: save Android screenshots with `adb -s <device> exec-out screencap -p > <file>` instead. Never use the mobile tools\' cloud-device features.' : '',
    android ? '- Only one Android comparison runs at a time, so these two emulators are yours for this run. Use no other emulator and stop both at the end (`adb -s <device> emu kill`).' : '',
    '\n## Steps',
    '1. Find out what to compare: per repository, what changed between OLD and NEW (`git log --oneline <old commit>..HEAD`, `git diff --stat <old commit> HEAD`), how each version is built and started (README, solution and project files, package.json, launch settings) and what it needs (backend, database, test data, test accounts).',
    `2. Environment: build and run both versions side by side, each with its own ports, database and app data, named with your isolation key \`${key}\` and the side (e.g. database \`<Name>_${key}_old\` and \`<Name>_${key}_new\`). Load the same test data into both (the same seed). Use only localhost, test data and test accounts from the repositories: never production addresses, real customer data or real credentials. If an app is wired to a production or shared address, point it at your local backend with a small local edit, made the same way in both versions; never commit it, and list it in the report. If the old version needs an older toolchain (e.g. an older Node.js for an old Angular), get it for that command only (e.g. \`npx -p node@18 <command>\`), never by changing what is installed on the machine. If a version or a platform cannot be made to run at all, write the question (with options) to question.md and stop.`,
    `3. Scenarios: write \`${join(compareDir, 'scenarios.md')}\`: per platform (${platforms.join(' and ')}), the screens and flows to cover, each with numbered checkpoints. Cover every role or user type whose UI differs, and the areas the changes touch. Use the scenarios the task lists, if it does. If the file already exists (a re-run), follow it as it is.`,
    `4. Capture: run every scenario in both versions with the same inputs, in the same order. At each checkpoint save \`${join(compareDir, '<platform>', '<scenario>', '<NN-checkpoint>.old.png')}\` and the same name with \`.new.png\` (platform \`web\` or \`android\`; names in lowercase with dashes, NN two digits). Same viewport or device, same data, same moment in the flow, animations finished. For each checkpoint note the behaviour in both: where it went, messages and dialogs, validation, console errors and failed requests (web), crashes and errors in logcat (Android), steps that are clearly slower.`,
    `5. Pixel diff: run \`node "${DIFF_SCRIPT}" "${compareDir}"\`. It writes a \`.diff.png\` (changed pixels in red) next to each pair and \`diff.json\` with each pair's changed share (\`diffRatio\`) and the checkpoints only one version has.`,
    `6. Review: for every pair with a diffRatio above 0, look at the old, the new and the diff image (Read tool) and name what changed; go through the behaviour notes too. Classify each difference as \`regression\` (broken or worse in NEW: missing, cut-off or overlapping content, unreadable, wrong data, an error, a crash, a dead end, clearly slower), \`unintended\` (different, and no change between the versions explains it), \`intended\` (a change between the versions explains it: name the commit) or \`data\` (only the test data differs). Write \`${join(compareDir, 'findings.json')}\`: an array of {"id": "F1", "platform": "web" or "android", "screen": "...", "pair": "<the pair id in diff.json, or null>", "category": "...", "severity": "high", "medium" or "low", "title": "...", "description": "what OLD and NEW do, and how to see it", "cause": "commit or file, or null"}. Write titles, descriptions and the report in the language of the task above.`,
    '7. Write `followups.json` in the card folder: one ticket ({"title","brief"}) per regression and per unintended difference worth fixing, with the screen, the steps, what OLD does (expected), what NEW does (actual) and the image paths.',
    '8. Clean up: stop every server, app and emulator you started and drop the databases you created.',
    '9. LAST, `report.md` in the card folder (the list of differences): first a summary (counts per category and severity), then a table of every difference (id, severity, platform, screen, difference, category, cause), then the coverage: what was compared, what was not and why, and the environment (versions, ports, test data, local edits). Writing report.md signals that you are done, so do it last.',
    '\n## Rules',
    '- Never commit, push, change remotes or git config, or switch or delete branches. Local edits only as in step 2.',
    '- Never touch production systems, real customer data or real credentials.',
    '- Other agents work on this machine at the same time: name ports, databases and folders with your isolation key, and never stop or reuse another run\'s processes.',
    '- If you need a human decision, or a command was denied: write the question (with options) to `question.md` in the card folder and stop. Do not work around a denied permission.',
  ].filter((l) => l !== '').join('\n');
}

/** The image files under `dir`, as paths relative to it with forward slashes. */
async function imageFiles(dir) {
  const names = await readdir(dir, { recursive: true }).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  return names.map((n) => n.split(sep).join('/')).filter((n) => PAIR_RE.test(n)).sort();
}

/** `img` drawn on a `width` x `height` canvas: what lies outside it is PAD. */
function padded(img, width, height) {
  if (img.width === width && img.height === height) return img.data;
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) out.set(PAD, i);
  for (let y = 0; y < img.height; y++) out.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), y * width * 4);
  return out;
}

/**
 * Compares every <name>.old.png with its <name>.new.png under `dir`: writes <name>.diff.png (changed pixels in red
 * over a faded copy of the old one) and `diff.json`, and returns the same summary: { generatedAt, pairs, missing }.
 * Images of different sizes are compared on the larger canvas, so the extra area counts as changed.
 */
export async function diffImages(dir, { threshold = 0.1 } = {}) {
  const groups = new Map();
  for (const file of await imageFiles(dir)) {
    const [, id, side] = file.match(PAIR_RE);
    groups.set(id, { ...groups.get(id), [side]: file });
  }
  const pairs = [];
  const missing = [];
  for (const [id, g] of groups) {
    if (!g.old || !g.new) { missing.push({ id, has: g.old ? 'old' : 'new' }); continue; }
    if (pairs.length >= MAX_PAIRS) break;
    const a = PNG.sync.read(await readFile(join(dir, g.old)));
    const b = PNG.sync.read(await readFile(join(dir, g.new)));
    const width = Math.max(a.width, b.width);
    const height = Math.max(a.height, b.height);
    const out = new PNG({ width, height });
    const diffPixels = pixelmatch(padded(a, width, height), padded(b, width, height), out.data, width, height, { threshold });
    const diff = `${id}.diff.png`;
    await writeFile(join(dir, diff), PNG.sync.write(out));
    pairs.push({
      id, old: g.old, new: g.new, diff, width, height,
      sizeOld: [a.width, a.height], sizeNew: [b.width, b.height],
      diffPixels, diffRatio: Math.round((diffPixels / (width * height)) * 1e5) / 1e5,
    });
  }
  const summary = { generatedAt: new Date().toISOString(), pairs, missing };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'diff.json'), JSON.stringify(summary, null, 2), 'utf8');
  return summary;
}

// What the page gets from the agent's files: known fields only, image paths only when they are safe to serve.
const text = (v, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : null);
const IMAGE_PATH_RE = /^[A-Za-z0-9._\-/]{1,300}\.(png|jpe?g)$/i;
const safeImage = (p) => (typeof p === 'string' && IMAGE_PATH_RE.test(p) && !p.split('/').some((s) => s === '' || s === '.' || s === '..') ? p : null);

function cleanPair(p) {
  const nums = (v) => (Array.isArray(v) ? v.slice(0, 2).map(Number) : null);
  return {
    id: text(p?.id, 300), old: safeImage(p?.old), new: safeImage(p?.new), diff: safeImage(p?.diff),
    sizeOld: nums(p?.sizeOld), sizeNew: nums(p?.sizeNew),
    diffPixels: Number(p?.diffPixels) || 0, diffRatio: Number(p?.diffRatio) || 0,
  };
}

function cleanFinding(f, i) {
  return {
    id: text(f?.id, 40) ?? `F${i + 1}`,
    platform: text(f?.platform, 40), screen: text(f?.screen, 300), pair: text(f?.pair, 300),
    category: FINDING_CATEGORIES.includes(f?.category) ? f.category : 'unintended',
    severity: FINDING_SEVERITIES.includes(f?.severity) ? f.severity : 'medium',
    title: text(f?.title, 300) ?? '', description: text(f?.description, 4000) ?? '', cause: text(f?.cause, 500),
  };
}

/**
 * A comparison's results for the page: the pairs from diff.json and the agent's findings, read from the card
 * folder `cardDir`. Missing or broken files read as empty lists, since the run may still be going.
 */
export async function compareResults(cardDir) {
  const dir = join(cardDir, COMPARE_DIR);
  const read = async (name) => { try { return JSON.parse(await readFile(join(dir, name), 'utf8')); } catch { return null; } };
  const [diff, findings] = await Promise.all([read('diff.json'), read('findings.json')]);
  return {
    generatedAt: text(diff?.generatedAt, 40),
    pairs: Array.isArray(diff?.pairs) ? diff.pairs.slice(0, MAX_PAIRS).map(cleanPair).filter((p) => p.id) : [],
    missing: Array.isArray(diff?.missing) ? diff.missing.slice(0, MAX_PAIRS).map((m) => ({ id: text(m?.id, 300), has: m?.has === 'old' ? 'old' : 'new' })).filter((m) => m.id) : [],
    findings: Array.isArray(findings) ? findings.slice(0, 500).map(cleanFinding) : [],
  };
}

const MAGIC = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
};

/**
 * One image of a comparison (`rel`: a path inside the comparison folder, as diff.json names it), for the page.
 * Only PNG and JPEG files inside that folder are served; anything else reads as not found.
 */
export async function compareImage(cardDir, rel) {
  const notFound = () => new NotFoundError('Image not found');
  const path = safeImage(rel);
  if (!path) throw notFound();
  let root, file;
  try {
    root = realpathSync.native(resolve(cardDir, COMPARE_DIR));
    file = realpathSync.native(resolve(root, path)); // a link pointing out of the folder resolves outside it
  } catch { throw notFound(); }
  if (!file.startsWith(root + sep)) throw notFound();
  const data = await readFile(file).catch(() => { throw notFound(); });
  const ext = /\.png$/i.test(path) ? 'png' : 'jpg';
  if (data.length > MAX_IMAGE_BYTES || !MAGIC[ext](data)) throw notFound();
  return { data, contentType: ext === 'png' ? 'image/png' : 'image/jpeg' };
}
