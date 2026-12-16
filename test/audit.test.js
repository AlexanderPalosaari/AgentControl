import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUDIT_TOOLS, DEPENDENCY_CHECKERS, createAuditor } from '../lib/audit.js';

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'ac-audit-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(dir, 'README.md'), 'x\n');
  git('add', '.');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  return dir;
}

function setup(output) {
  return (async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ac-audit-data-'));
    const path = await repo();
    const project = { name: 'p', path, audit: { enabled: false, everyMin: 1440 } };
    const calls = [];
    const claude = { run: async (opts) => { calls.push(opts); return { structured_output: output, total_cost_usd: 0.01 }; } };
    const projects = { get: async () => project, list: async () => [project] };
    const auditor = createAuditor({ dataDir, claude, projects });
    return { auditor, calls, cleanup: () => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(path, { recursive: true, force: true })]) };
  })();
}

test('the auditor may run the dependency checker of every ecosystem, and nothing that builds or installs', () => {
  for (const c of ['npm audit', 'dotnet list', 'composer audit', 'cargo audit', 'osv-scanner', 'pnpm audit']) {
    assert.ok(AUDIT_TOOLS.includes(`Bash(${c}:*)`), c);
    assert.ok(AUDIT_TOOLS.includes(`PowerShell(${c}:*)`), c);
  }
  for (const t of AUDIT_TOOLS) assert.doesNotMatch(t, /install|restore|build|dotnet run|npm run|Edit|Write/, t);
  assert.ok(DEPENDENCY_CHECKERS.some((c) => c.ecosystem === 'nuget' && /--vulnerable/.test(c.command)));
});

test('an audit tells the agent the checkers and keeps which dependency checks ran', async () => {
  const { auditor, calls, cleanup } = await setup({
    summary: 'Checked.',
    findings: [],
    checks: [
      { ecosystem: 'npm', where: 'p: Frontend', tool: 'npm audit', result: 'ran', note: '0 vulnerabilities' },
      { ecosystem: 'nuget', where: 'p', tool: 'dotnet list package --vulnerable', result: 'failed', note: 'not restored' },
      { ecosystem: 'composer', tool: 'composer audit', result: 'bogus' },
      { tool: '' }, // dropped: no tool
    ],
  });
  try {
    await auditor.start('p');
    await auditor.settled();
    const args = calls[0].args;
    const prompt = args[args.indexOf('--append-system-prompt') + 1];
    assert.match(prompt, /dotnet list <solution or project> package --vulnerable/);
    assert.match(prompt, /composer audit --locked --no-plugins/);
    assert.match(prompt, /Never install, restore, build/);
    const got = await auditor.get('p');
    assert.equal(got.state, 'ready');
    assert.deepEqual(got.checks.map((c) => [c.ecosystem, c.result]), [['npm', 'ran'], ['nuget', 'failed'], ['composer', 'failed']]);
    assert.equal(got.checks[1].note, 'not restored');
  } finally {
    await cleanup();
  }
});
