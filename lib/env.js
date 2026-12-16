import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { ValidationError } from './cards.js';
import { readJson, writeJsonAtomic } from './fsutil.js';

/**
 * A project's development environment recipe, and each card's own environment made from it.
 *
 * Agents work side by side on one machine, so whatever their builds, tests and apps share (a database, a port, a key
 * file next to the binaries) must be their own. The recipe says, once per project, how to give a card that:
 *   notes     what every agent of the project should know (exact commands, machine quirks); goes into every prompt
 *   ports     names of ports to reserve; each card gets free ones of its own ({port:api})
 *   vars      environment variables for the card's builds, tests and app runs, e.g. a connection string to the
 *             card's own database (Database=app_{key})
 *   setup     commands run before the agent starts, e.g. create the card's database, copy a key file
 *   teardown  commands run when the card is done or archived, e.g. drop that database
 * AgentControl owns when: the ports, the isolation key, the order and the log. The recipe owns how, so the same
 * mechanism serves any stack: local services, `docker compose -p {key}`, a cloud dev database.
 *
 * Placeholders in vars and commands: {key} the card's isolation key, {card} its id, {cardDir} its folder,
 * {port:<name>}, {worktree} the step's checkout (its [Repo], else the card's first), {worktree:<Repo>}.
 * A step that names a repository ("[Repo] command") runs in that repository's checkout, and only when the card
 * works in it. A card's state is in env.json in its folder, the steps' output in env.log, and env.ps1 / env.sh set
 * its variables for one shell command.
 */

export const ENV_LIMITS = { notes: 8000, ports: 10, vars: 40, steps: 20, line: 2000 };
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const PORT_RE = /^[a-z][a-z0-9-]{0,30}$/;
const PLACEHOLDER_RE = /\{([A-Za-z]+)(?::([^{}]*))?\}/g;
const STEP_RE = /^\[([^\]]+)\]\s+(.+)$/;
const MAX_LOG_BYTES = 2_000_000;
const PORT_RANGE = [20100, 29999];

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const lines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** Checks the placeholders of `text`: known names, declared ports, repositories of the project. */
function checkPlaceholders(text, where, { ports, repos }) {
  for (const [, name, arg] of text.matchAll(PLACEHOLDER_RE)) {
    if (name === 'port') {
      if (!ports.includes(arg ?? '')) throw new ValidationError(`${where}: {port:${arg ?? ''}} is not one of the ports (${ports.join(', ') || 'none declared'})`);
    } else if (name === 'worktree') {
      if (arg !== undefined && !repos.includes(arg)) throw new ValidationError(`${where}: {worktree:${arg}} is not a repository of the project (${repos.join(', ')})`);
    } else if (!['key', 'card', 'cardDir'].includes(name) || arg !== undefined) {
      throw new ValidationError(`${where}: unknown placeholder {${name}${arg !== undefined ? `:${arg}` : ''}} (use {key}, {card}, {cardDir}, {port:<name>}, {worktree} or {worktree:<Repo>})`);
    }
  }
}

function parseSteps(input, what, ctx) {
  let raw;
  if (input == null || input === '') raw = [];
  else if (typeof input === 'string') {
    raw = lines(input).map((l) => {
      const m = l.match(STEP_RE);
      return m ? { repo: m[1].trim(), run: m[2] } : { repo: null, run: l };
    });
  } else if (Array.isArray(input)) raw = input.map((s) => ({ repo: str(s?.repo) || null, run: str(s?.run) }));
  else throw new ValidationError(`${what} must be a list of steps or lines of text`);
  if (raw.length > ENV_LIMITS.steps) throw new ValidationError(`${what}: at most ${ENV_LIMITS.steps} steps`);
  return raw.map((s, i) => {
    const where = `${what} ${i + 1}`;
    if (!s.run) throw new ValidationError(`${where}: the command is empty`);
    if (s.run.length > ENV_LIMITS.line) throw new ValidationError(`${where}: at most ${ENV_LIMITS.line} characters`);
    if (s.repo && !ctx.repos.includes(s.repo)) throw new ValidationError(`${where}: ${s.repo} is not a repository of the project (${ctx.repos.join(', ')})`);
    checkPlaceholders(s.run, where, ctx);
    return { repo: s.repo, run: s.run };
  });
}

/**
 * Validates a recipe from the page or the API, as structured data or as text (ports "api, web"; vars "NAME=value"
 * per line; steps one command per line, optionally "[Repo] command"; # starts a comment line). `repos`: the
 * project's repository names. Returns the normalized recipe, or null when everything is empty (no recipe).
 */
export function parseEnvRecipe(input = {}, repos = []) {
  if (!input || typeof input !== 'object') throw new ValidationError('The environment must be an object');
  const notes = typeof input.notes === 'string' ? input.notes.replace(/\r\n/g, '\n').trim() : '';
  if (notes.length > ENV_LIMITS.notes) throw new ValidationError(`notes: at most ${ENV_LIMITS.notes} characters`);

  const portList = Array.isArray(input.ports) ? input.ports.map(str) : String(input.ports ?? '').split(/[\s,]+/).map(str);
  const ports = [...new Set(portList.filter(Boolean))];
  if (ports.length > ENV_LIMITS.ports) throw new ValidationError(`ports: at most ${ENV_LIMITS.ports}`);
  const badPort = ports.find((p) => !PORT_RE.test(p));
  if (badPort) throw new ValidationError(`ports: "${badPort}" is not a port name (lowercase letters, digits and dashes)`);

  let rawVars;
  if (input.vars == null || input.vars === '') rawVars = [];
  else if (typeof input.vars === 'string') {
    rawVars = lines(input.vars).map((l) => {
      const at = l.indexOf('=');
      if (at < 1) throw new ValidationError(`vars: write each variable as NAME=value (got "${l.slice(0, 60)}")`);
      return { name: l.slice(0, at).trim(), value: l.slice(at + 1).trim() };
    });
  } else if (Array.isArray(input.vars)) rawVars = input.vars.map((v) => ({ name: str(v?.name), value: typeof v?.value === 'string' ? v.value : String(v?.value ?? '') }));
  else if (typeof input.vars === 'object') rawVars = Object.entries(input.vars).map(([name, value]) => ({ name: str(name), value: String(value ?? '') }));
  else throw new ValidationError('vars must be lines of NAME=value, a list or an object');
  if (rawVars.length > ENV_LIMITS.vars) throw new ValidationError(`vars: at most ${ENV_LIMITS.vars}`);
  const ctx = { ports, repos };
  const seen = new Set();
  const vars = rawVars.map((v) => {
    if (!VAR_RE.test(v.name)) throw new ValidationError(`vars: "${v.name}" is not a variable name (letters, digits, _; not starting with a digit)`);
    if (seen.has(v.name.toUpperCase())) throw new ValidationError(`vars: ${v.name} is given twice`);
    seen.add(v.name.toUpperCase());
    if (v.value.length > ENV_LIMITS.line) throw new ValidationError(`vars: ${v.name}: at most ${ENV_LIMITS.line} characters`);
    if (/[\r\n]/.test(v.value)) throw new ValidationError(`vars: ${v.name}: one line only`);
    checkPlaceholders(v.value, `vars: ${v.name}`, ctx);
    return v;
  });

  const setup = parseSteps(input.setup, 'setup', ctx);
  const teardown = parseSteps(input.teardown, 'teardown', ctx);
  if (!notes && !ports.length && !vars.length && !setup.length && !teardown.length) return null;
  return { notes, ports, vars, setup, teardown };
}

/** Fills the placeholders of `text` (see parseEnvRecipe) from a card's context. */
export function expand(text, ctx) {
  return String(text).replace(PLACEHOLDER_RE, (m, name, arg) => {
    if (name === 'key') return ctx.key;
    if (name === 'card') return ctx.card;
    if (name === 'cardDir') return ctx.cardDir;
    if (name === 'port') return String(ctx.ports[arg] ?? m);
    if (name === 'worktree') return arg === undefined ? ctx.worktree ?? ctx.first : ctx.worktrees[arg] ?? m;
    return m;
  });
}

const psQuote = (s) => `'${String(s).replaceAll("'", "''")}'`;
const shQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/** The card's variables as scripts that set them for one command: `. env.ps1; <command>` and `. ./env.sh && <command>`. */
export function envScripts(vars) {
  const entries = Object.entries(vars);
  return {
    ps1: `# AgentControl: this card's environment. Usage: . "<this file>"; <command>\n${entries.map(([k, v]) => `$env:${k} = ${psQuote(v)}`).join('\n')}\n`,
    sh: `# AgentControl: this card's environment. Usage: . "<this file>" && <command>\n${entries.map(([k, v]) => `export ${k}=${shQuote(v)}`).join('\n')}\n`,
  };
}

/** Whether nothing listens on `port` of the loopback address. */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * Runs one recipe command in a shell: PowerShell on Windows, sh elsewhere. Resolves to { code, timedOut }; the
 * output goes to `onOutput` as it comes. A native command's exit code is the step's; in PowerShell a failed cmdlet
 * (e.g. Copy-Item of a missing file) fails the step too.
 */
export function runShellStep({ command, cwd, env, timeoutMs, onOutput = () => {} }) {
  const win = process.platform === 'win32';
  const [file, args] = win
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `$global:LASTEXITCODE = 0\n${command}\n$ok = $?\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nif (-not $ok) { exit 1 }\nexit 0`]]
    : ['/bin/sh', ['-c', command]];
  return new Promise((resolve) => {
    let timedOut = false;
    let child;
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      onOutput(`${e.message}\n`);
      resolve({ code: -1, timedOut: false });
      return;
    }
    child.stdout.on('data', (d) => onOutput(d.toString()));
    child.stderr.on('data', (d) => onOutput(d.toString()));
    const timer = setTimeout(() => {
      timedOut = true;
      if (win) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      else child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => { onOutput(`${e.message}\n`); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, timedOut }); });
  });
}

/**
 * Each card's environment. `recipeFor(card)`: the recipe of the card's project, or null. `isolationKey(id)`: the
 * name part that keeps a card's resources apart (the same one its agent is told about).
 */
export function createEnvironments({
  store, recipeFor, isolationKey, log = () => {},
  runStep = runShellStep, portFree = isPortFree, portRange = PORT_RANGE, stepTimeoutMs = 10 * 60_000,
}) {
  const fileOf = (id) => join(store.dir(id), 'env.json');
  const logOf = (id) => join(store.dir(id), 'env.log');
  const busy = new Set();      // card ids whose setup or teardown runs now
  const reserved = new Set();  // ports handed out by this process, until their card is torn down
  const settledIds = new Set(); // cards known to need no teardown (done/archived, torn down or never set up)

  const load = (id) => readJson(fileOf(id), null);
  const save = (id, st) => writeJsonAtomic(fileOf(id), { ...st, updatedAt: new Date().toISOString() });

  async function writeLog(id, text) {
    const size = await stat(logOf(id)).then((s) => s.size, () => 0);
    if (size > MAX_LOG_BYTES) return;
    await appendFile(logOf(id), size + text.length > MAX_LOG_BYTES ? `${text.slice(0, MAX_LOG_BYTES - size)}\n(env.log is full)\n` : text, 'utf8');
  }

  /** The ports other cards hold: their env.json, unless torn down, plus what this process handed out. */
  async function portsInUse(exceptId) {
    const used = new Set(reserved);
    for (const c of await store.list()) {
      if (c.id === exceptId || !existsSync(fileOf(c.id))) continue;
      const st = await load(c.id).catch(() => null);
      if (st && st.state !== 'torn-down') for (const p of Object.values(st.ports ?? {})) used.add(p);
    }
    return used;
  }

  async function allocate(id, names, have) {
    const ports = {};
    const missing = names.filter((n) => !Number.isInteger(have?.[n]));
    for (const n of names) if (Number.isInteger(have?.[n])) ports[n] = have[n];
    if (!missing.length) return ports;
    const used = await portsInUse(id);
    for (const p of Object.values(ports)) used.add(p);
    const [lo, hi] = portRange;
    const span = hi - lo + 1;
    let at = lo + Math.floor(Math.random() * span);
    for (const name of missing) {
      let found = null;
      for (let i = 0; i < span && found === null; i++, at = lo + ((at - lo + 1) % span)) {
        if (!used.has(at) && await portFree(at)) found = at;
      }
      if (found === null) throw new Error(`No free port in ${lo}-${hi} for "${name}"`);
      ports[name] = found;
      used.add(found);
      reserved.add(found);
    }
    return ports;
  }

  /** Runs `steps` in order; with `stopOnError` the first failure throws. Returns the failures. */
  async function runSteps(id, phase, steps, ctx, vars, { stopOnError }) {
    const failures = [];
    for (const [i, step] of steps.entries()) {
      const label = `${phase} ${i + 1}/${steps.length}`;
      const want = step.repo ? ctx.worktrees[step.repo] : ctx.first;
      if (step.repo && !want) {
        await writeLog(id, `\n=== [${label}] skipped: the card does not work in ${step.repo}\n`);
        continue;
      }
      const cwd = want && existsSync(want) ? want : ctx.cardDir; // at teardown the checkout may be gone already
      const command = expand(step.run, { ...ctx, worktree: cwd });
      const started = Date.now();
      await writeLog(id, `\n=== [${label}] ${cwd}\n$ ${command}\n`);
      let pending = Promise.resolve();
      const { code, timedOut } = await runStep({
        command, cwd, env: { ...process.env, ...vars }, timeoutMs: stepTimeoutMs,
        onOutput: (text) => { pending = pending.then(() => writeLog(id, text)); },
      });
      await pending;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      await writeLog(id, `=== ${timedOut ? `timed out after ${secs} s` : `exit ${code} (${secs} s)`}\n`);
      if (code === 0 && !timedOut) continue;
      const error = `${phase} step ${i + 1} (${step.run.slice(0, 120)}) ${timedOut ? `did not finish in ${Math.round(stepTimeoutMs / 60000)} min` : `failed with exit code ${code}`}; see ${logOf(id)}`;
      failures.push(error);
      if (stopOnError) throw new Error(error);
    }
    return failures;
  }

  /** The prompt section that tells the agent about its environment. */
  function section(st, dir) {
    const ports = Object.entries(st.ports ?? {});
    const vars = Object.entries(st.vars ?? {});
    if (!ports.length && !vars.length && !st.ran?.length) return '';
    return [
      '\n## Development environment of this card',
      `AgentControl prepared an environment of this card's own before you started (setup output: ${join(dir, 'env.log')}).`,
      ...(st.ran?.length ? ['Setup steps that already ran (do not repeat them):', ...st.ran.map((s) => `- ${s}`)] : []),
      ...(ports.length ? [`Ports reserved for this card: ${ports.map(([k, v]) => `${k} = ${v}`).join(', ')}. Run the apps on these instead of their default ports.`] : []),
      ...(vars.length ? [
        'Environment variables for every build, test and app run of this card (they point at its own databases, ports and folders):',
        ...vars.map(([k, v]) => `- \`${k}\` = \`${v}\``),
        `A shell keeps no variables between commands, so load them in the same command: PowerShell \`. "${join(dir, 'env.ps1')}"; <command>\`, bash \`. "${join(dir, 'env.sh').replaceAll('\\', '/')}" && <command>\`. They override what user secrets or config files say.`,
      ] : []),
      'These are what the isolation rule below asks for: use them rather than names or ports of your own. Never drop, reset or reseed a database other than this card\'s own.',
    ].join('\n');
  }

  /**
   * Makes the card's environment before its agent starts: ports, variables, the setup steps (once; again only after
   * they failed). `run`: the run with its worktrees (or `cwd`). Returns { section, vars, ports } for the prompt, or
   * null when the card's project has no recipe. Throws when a setup step fails; the card's run then fails with that.
   */
  async function prepare(card, run, { dir }) {
    const recipe = await recipeFor(card);
    if (!recipe) return null;
    if (busy.has(card.id)) throw new Error('The environment of this card is being set up or torn down');
    busy.add(card.id);
    try {
      let st = (await load(card.id)) ?? {};
      if (st.state === 'torn-down') st = {}; // started again after it was torn down: a fresh one
      settledIds.delete(card.id);
      const worktrees = Object.fromEntries((run.worktrees ?? []).map((w) => [w.repo, w.path]));
      const first = run.worktrees?.[0]?.path ?? run.cwd ?? dir;
      const ports = await allocate(card.id, recipe.ports, st.ports);
      const ctx = { key: isolationKey(card.id), card: card.id, cardDir: dir, ports, worktrees, first };
      const vars = Object.fromEntries(recipe.vars.map((v) => [v.name, expand(v.value, ctx)]));
      st = { ...st, ports, vars, worktrees, first, cardDir: dir };
      if (st.state !== 'ready') {
        st = { ...st, state: 'setting-up', startedAt: new Date().toISOString(), error: null };
        await save(card.id, st);
        try {
          await runSteps(card.id, 'setup', recipe.setup, ctx, vars, { stopOnError: true });
        } catch (e) {
          st = { ...st, state: 'failed', error: e.message, teardown: recipe.teardown };
          await save(card.id, st);
          log('env', `Ympäristön alustus epäonnistui: ${card.title}: ${e.message}`, { card: card.id, level: 'error' });
          throw new Error(`The card's environment could not be set up: ${e.message}`);
        }
        st = { ...st, state: 'ready', readyAt: new Date().toISOString(), ran: recipe.setup.map((s) => expand(s.run, { ...ctx, worktree: s.repo ? worktrees[s.repo] : first })), teardown: recipe.teardown };
        if (recipe.setup.length) log('env', `Ympäristö valmis: ${card.title}${Object.keys(ports).length ? ` (portit ${Object.entries(ports).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`, { card: card.id });
      }
      await save(card.id, st);
      const scripts = envScripts(vars);
      await writeFile(join(dir, 'env.ps1'), scripts.ps1, 'utf8');
      await writeFile(join(dir, 'env.sh'), scripts.sh, 'utf8');
      return { section: section(st, dir), vars, ports };
    } finally {
      busy.delete(card.id);
    }
  }

  /** Runs the teardown steps the card was set up with (every step, even after one fails) and frees its ports. */
  async function teardown(id) {
    if (busy.has(id)) return { skipped: true };
    const st = await load(id);
    if (!st || !['ready', 'failed', 'setting-up', 'tearing-down'].includes(st.state)) return { skipped: true };
    busy.add(id);
    try {
      await save(id, { ...st, state: 'tearing-down' });
      const ctx = { key: isolationKey(id), card: id, cardDir: st.cardDir ?? store.dir(id), ports: st.ports ?? {}, worktrees: st.worktrees ?? {}, first: st.first ?? store.dir(id) };
      const failures = await runSteps(id, 'teardown', st.teardown ?? [], ctx, st.vars ?? {}, { stopOnError: false });
      for (const p of Object.values(st.ports ?? {})) reserved.delete(p);
      await save(id, { ...st, state: 'torn-down', tornDownAt: new Date().toISOString(), teardownError: failures.join('\n') || null });
      const title = (await store.get(id).catch(() => null))?.title ?? id;
      if (st.teardown?.length) {
        log('env', failures.length ? `Ympäristön purku epäonnistui osittain: ${title}: ${failures.join('; ')}` : `Ympäristö purettu: ${title}`, { card: id, ...(failures.length ? { level: 'warn' } : {}) });
      }
      return { failures };
    } finally {
      busy.delete(id);
    }
  }

  /** Tears down the environments of cards that are done or archived. Cheap to call often. */
  async function reconcile() {
    for (const c of await store.list()) {
      if (!['done', 'archive'].includes(c.status) || settledIds.has(c.id)) continue;
      const st = existsSync(fileOf(c.id)) ? await load(c.id).catch(() => null) : null;
      if (st && st.state !== 'torn-down') await teardown(c.id).catch((e) => log('env', `Ympäristön purku epäonnistui: ${c.title}: ${e.message}`, { card: c.id, level: 'warn' }));
      settledIds.add(c.id);
    }
  }

  /** The card's environment for the card view: state, ports, variables and the end of the log. */
  async function get(id) {
    const st = await load(id);
    if (!st) return null;
    const text = await readFile(logOf(id), 'utf8').catch(() => '');
    return { state: st.state, ports: st.ports ?? {}, vars: st.vars ?? {}, error: st.error ?? null, teardownError: st.teardownError ?? null, readyAt: st.readyAt ?? null, tornDownAt: st.tornDownAt ?? null, log: text.slice(-6000) };
  }

  return { prepare, teardown, reconcile, get };
}
