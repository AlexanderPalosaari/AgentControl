import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Finds the real claude executable. Spawning without a shell cannot run the npm
 * `claude.cmd` shim, so look for claude.exe on PATH, or read it out of the shim.
 * AGENTCONTROL_CLAUDE overrides everything.
 */
export function resolveClaudeExecutable(env = process.env) {
  if (env.AGENTCONTROL_CLAUDE) return env.AGENTCONTROL_CLAUDE;
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const exe = join(dir, 'claude.exe');
    if (existsSync(exe)) return exe;
  }
  for (const dir of dirs) {
    const shim = join(dir, 'claude.cmd');
    if (!existsSync(shim)) continue;
    const m = readFileSync(shim, 'utf8').match(/"%dp0%\\([^"]+claude\.exe)"/i);
    if (m) {
      const exe = resolve(dirname(shim), m[1]);
      if (existsSync(exe)) return exe;
    }
  }
  return 'claude';
}

/** Longest system prompt passed on the command line; a longer one goes through a file. */
export const INLINE_PROMPT_MAX = 8000;
const PROMPT_FILE_FLAGS = { '--append-system-prompt': '--append-system-prompt-file', '--system-prompt': '--system-prompt-file' };

/**
 * Windows caps a whole command line at 32 767 characters (spawn fails with ENAMETOOLONG), and a project's code map
 * alone can be longer. So a system prompt over `maxInline` characters is written to a temp file and passed with the
 * CLI's `-file` variant of its flag. Call `cleanup` once the process has ended.
 */
export function promptFileArgs(args, maxInline = INLINE_PROMPT_MAX) {
  let dir = null;
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const fileFlag = PROMPT_FILE_FLAGS[args[i]];
    const value = args[i + 1];
    if (fileFlag && typeof value === 'string' && value.length > maxInline) {
      dir ??= mkdtempSync(join(tmpdir(), 'agentcontrol-prompt-'));
      const file = join(dir, `prompt-${i}.md`);
      writeFileSync(file, value, 'utf8');
      out.push(fileFlag, file);
      i++;
    } else {
      out.push(args[i]);
    }
  }
  return { args: out, cleanup: () => { if (dir) rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * Whether the claude executable can be started, one state for the whole app. Claude Code updates itself, and while
 * it does, starting it fails for seconds to minutes (Windows: `spawn UNKNOWN` or EBUSY while the file is replaced,
 * ENOENT once the new version lives elsewhere). Without this every caller that hits it logs its own error, every
 * few seconds. `failed(e)`: a start failed after every retry; `started()`: a process started. Subscribers get
 * `{ ok: false, since, error }` when it goes down and `{ ok: true, downMs, failures }` when it comes back, once each.
 */
export function createCliHealth() {
  let state = { ok: true, since: null, error: null, failures: 0 };
  const listeners = new Set();
  const notify = (change) => { for (const fn of listeners) { try { fn(change); } catch { /* one bad listener must not stop the rest */ } } };
  return {
    get: () => ({ ...state }),
    failed(e) {
      const error = String(e?.message ?? e);
      if (!state.ok) { state.failures++; state.error = error; return; }
      state = { ok: false, since: new Date().toISOString(), error, failures: 1 };
      notify({ ok: false, since: state.since, error });
    },
    started() {
      if (state.ok) return;
      const was = state;
      state = { ok: true, since: null, error: null, failures: 0 };
      notify({ ok: true, downMs: Date.now() - Date.parse(was.since), failures: was.failures });
    },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

/** The process could not be started at all (as opposed to starting and then failing). */
export const isStartFailure = (e) => e?.startFailure === true;

/**
 * Runs the claude CLI headless (`-p`), feeding the prompt on stdin and streaming
 * stream-json events to onEvent. Resolves with the final `result` event.
 * Retries only when the process fails to start (Claude Code's auto-update briefly
 * locks or removes the executable). Without a `command` of its own it looks for the
 * executable again before each retry, since an update can move it. `health` (see
 * createCliHealth) hears of every start and of every start that failed for good.
 */
export function createClaude({ command: given = null, prefixArgs = [], retries = 4, retryDelayMs = 1500, health = createCliHealth() } = {}) {
  let command = given ?? resolveClaudeExecutable();
  function runOnce({ args, cwd, prompt, onEvent, signal }) {
    return new Promise((resolvePromise, reject) => {
      const { args: spawnArgs, cleanup } = promptFileArgs(args);
      const child = spawn(command, [...prefixArgs, ...spawnArgs], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.on('spawn', () => health.started());
      let result = null;
      let buf = '';
      let stderr = '';
      let settled = false;

      const fail = (e) => { if (!settled) { settled = true; reject(e); } };
      const onAbort = () => child.kill();
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (e) => { cleanup(); fail(Object.assign(e, { startFailure: true })); });
      child.stdin.on('error', () => {}); // EPIPE if the process dies early; close handler reports it
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
      child.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) handleLine(line);
        }
      });
      child.on('close', (code) => {
        cleanup();
        signal?.removeEventListener('abort', onAbort);
        if (buf.trim()) handleLine(buf.trim());
        if (settled) return;
        settled = true;
        if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { aborted: true }));
        if (result) return resolvePromise(result);
        reject(new Error(`claude exited with code ${code} without a result. ${stderr.trim()}`));
      });

      function handleLine(line) {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === 'result') result = event;
        try { onEvent?.(event); } catch (e) { console.error('onEvent failed:', e.message); }
      }

      child.stdin.end(prompt);
    });
  }

  /**
   * Runs a plain subcommand (`agents`, `stop`, `--bg ...`) and collects its output.
   * `claude --bg` can leave a background service holding the pipes open, so we stop
   * waiting shortly after the process exits instead of waiting for the pipes to close.
   */
  function execOnce({ args, cwd, timeoutMs = 60_000 }) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(command, [...prefixArgs, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      child.on('spawn', () => health.started());
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
      const timer = setTimeout(() => { child.kill(); finish(reject, new Error(`claude ${args[0]} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      child.on('error', (e) => finish(reject, Object.assign(e, { startFailure: true })));
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (code) => setTimeout(() => finish(resolvePromise, { code, stdout, stderr }), 300));
    });
  }

  const withRetry = async (fn, opts) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn(opts);
      } catch (e) {
        if (!e.startFailure) throw e;
        if (attempt >= retries) { health.failed(e); throw e; }
        await sleep(retryDelayMs * attempt);
        if (!given) command = resolveClaudeExecutable(); // the update may have put the new version somewhere else
      }
    }
  };

  return {
    get command() { return command; },
    prefixArgs, health,
    run: (opts) => withRetry(runOnce, opts),
    exec: (args, opts = {}) => withRetry(execOnce, { ...opts, args }),
  };
}
