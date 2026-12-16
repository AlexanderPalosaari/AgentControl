import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../server.js';
import { createAzdo } from '../lib/azdo.js';

// Adding a project from an Azure DevOps organization. The REST API is a stand-in, and git reaches the repositories at
// their real Azure DevOps addresses through `url.<local folder>.insteadOf`, so each clone's origin is the Azure address.
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const token = 't';
const headers = { Cookie: `ac_token=${token}`, 'Content-Type': 'application/json' };
const enc = encodeURIComponent;

let dir, reposRoot, azRoot, server, base;
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const repo = (org, id, project, name, extra = {}) => ({
  id, name, project: { name: project }, defaultBranch: 'refs/heads/main', size: 1024,
  remoteUrl: `https://${org}@dev.azure.com/${org}/${enc(project)}/_git/${enc(name)}`, ...extra,
});
const ORGS = {
  acme: [
    repo('acme', '1', 'Aikalocker Cloud', 'Aikalocker Cloud'),
    repo('acme', '2', 'Cloud (Legacy)', 'Cloud (Legacy)'),
    repo('acme', '3', 'Empty', 'Empty', { defaultBranch: undefined }),
    repo('acme', '4', 'Old', 'Old', { isDisabled: true }),
    repo('acme', '5', 'Scripts', 'Scripts'),
    repo('acme', '6', 'Broken', 'Broken'), // listed, but its clone fails
    repo('acme', '8', 'Cloud (Legacy)', 'Cloud (Legacy).lake', { defaultBranch: undefined }),
  ],
  beta: [repo('beta', '7', 'Aikalocker Cloud', 'Aikalocker Cloud')],
};
/** A bare repository with one commit where git finds `https://dev.azure.com/<org>/<project>/_git/<name>`. */
const serve = (org, project, name) => {
  const where = join(azRoot, org, enc(project), '_git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(where, enc(name))]);
  const work = join(dir, 'seed', org, enc(name));
  execFileSync('git', ['clone', '-q', join(where, enc(name)), work], { stdio: 'pipe' });
  writeFileSync(join(work, 'README.md'), `# ${name}\n`);
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'first');
  sh(work, 'push', '-q', 'origin', 'main');
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentcontrol-azdo-'));
  reposRoot = join(dir, 'repos');
  azRoot = join(dir, 'azure');
  await mkdir(reposRoot, { recursive: true });
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  for (const [org, list] of Object.entries(ORGS)) {
    for (const r of list) if (r.defaultBranch && r.name !== 'Broken') serve(org, r.project.name, r.name);
  }
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${azRoot.replaceAll('\\', '/')}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://dev.azure.com/',
  });
  const fetchImpl = async (url) => {
    const m = String(url).match(/^https:\/\/dev\.azure\.com\/([^/]+)\/_apis\/git\/repositories\?/);
    if (!m || !ORGS[m[1]]) return new Response(JSON.stringify({ message: 'no such organization' }), { status: 404 });
    return new Response(JSON.stringify({ value: ORGS[m[1]] }), { status: 200 });
  };
  server = createApp({ dataDir: join(dir, 'data'), token, reposRoot, azdo: createAzdo({ getToken: async () => 'tok', fetchImpl }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k];
  await rm(dir, { recursive: true, force: true });
});

describe('adding a project from Azure DevOps', () => {
  test('lists the repositories with the folder each would be cloned into', async () => {
    const res = await call('GET', `/api/azdo/repos?org=${enc('https://acme@dev.azure.com/acme/Whatever/_git/x')}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.org, { name: 'acme', baseUrl: 'https://dev.azure.com/acme' });
    assert.equal(res.body.folder, join(reposRoot, 'acme'));
    const byId = Object.fromEntries(res.body.repos.map((r) => [r.id, r]));
    assert.deepEqual(res.body.repos.map((r) => r.project), ['Aikalocker Cloud', 'Broken', 'Cloud (Legacy)', 'Cloud (Legacy)', 'Empty', 'Old', 'Scripts']);
    assert.equal(byId[1].local, 'Aikalocker-Cloud');
    assert.equal(byId[2].local, 'Cloud-Legacy');
    assert.equal(byId[8].local, 'Cloud-Legacy.lake', 'no dash left next to the dot');
    assert.equal(byId[2].path, join(reposRoot, 'acme', 'Cloud-Legacy'));
    assert.equal(byId[2].cloneUrl, 'https://dev.azure.com/acme/Cloud%20(Legacy)/_git/Cloud%20(Legacy)', 'no user name in the clone address');
    assert.equal(byId[3].empty, true);
    assert.equal(byId[4].disabled, true);
    assert.ok(res.body.repos.every((r) => r.cloned === false && r.inProject === null));
  });

  test('refuses what is not an organization, and repositories that cannot be cloned', async () => {
    assert.equal((await call('GET', `/api/azdo/repos?org=${enc('https://github.com/acme/x')}`)).status, 400);
    for (const [ids, says] of [[[], /at least one/], [['3'], /no commits/], [['4'], /disabled/], [['nope'], /not in https:\/\/dev\.azure\.com\/acme/]]) {
      const res = await call('POST', '/api/projects/azdo', { org: 'acme', repos: ids });
      assert.equal(res.status, 400, JSON.stringify(ids));
      assert.match(res.body.error, says);
    }
    assert.ok(!existsSync(join(reposRoot, 'acme')), 'nothing was cloned');
  });

  test('a failed clone leaves no folder behind', async () => {
    const res = await call('POST', '/api/projects/azdo', { org: 'acme', repos: ['6'] });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Cloning Broken\/Broken failed/);
    assert.ok(!existsSync(join(reposRoot, 'acme', 'Broken')));
  });

  test('several repositories are cloned and become one project named after the organization', async () => {
    const res = await call('POST', '/api/projects/azdo', { org: 'https://dev.azure.com/acme/', repos: ['1', '2'], effort: 'high' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const p = res.body;
    assert.equal(p.name, 'acme');
    assert.equal(p.workspace, true);
    assert.equal(p.effort, 'high');
    assert.deepEqual(p.sourceControl, { kind: 'remote', url: 'https://dev.azure.com/acme' });
    assert.deepEqual(p.workspaceRepos, [
      { name: 'Aikalocker-Cloud', path: join(reposRoot, 'acme', 'Aikalocker-Cloud') },
      { name: 'Cloud-Legacy', path: join(reposRoot, 'acme', 'Cloud-Legacy') },
    ]);
    for (const r of p.workspaceRepos) {
      assert.equal(sh(r.path, 'log', '--format=%s'), 'first');
      assert.match(sh(r.path, 'config', '--get', 'remote.origin.url'), /^https:\/\/dev\.azure\.com\/acme\//, 'origin is the Azure DevOps address');
    }

    const again = await call('GET', '/api/azdo/repos?org=acme');
    const byId = Object.fromEntries(again.body.repos.map((r) => [r.id, r]));
    for (const id of ['1', '2']) assert.equal(byId[id].inProject, 'acme');
    assert.equal(byId[2].local, 'Cloud-Legacy');

    const other = await call('GET', '/api/azdo/repos?org=beta');
    assert.equal(other.body.repos[0].local, 'beta-Aikalocker-Cloud', "another organization's repository of the same name is kept apart");
    assert.equal(other.body.repos[0].path, join(reposRoot, 'beta', 'beta-Aikalocker-Cloud'));
  });

  test('one repository becomes a project of its own; a folder in the way is never cloned over', async () => {
    const inTheWay = join(reposRoot, 'acme', 'Scripts');
    await mkdir(inTheWay, { recursive: true });
    writeFileSync(join(inTheWay, 'mine.txt'), 'keep');
    const refused = await call('POST', '/api/projects/azdo', { org: 'acme', repos: ['5'] });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /not a clone of Scripts\/Scripts/);
    assert.ok(existsSync(join(inTheWay, 'mine.txt')));

    await rm(inTheWay, { recursive: true, force: true });
    const res = await call('POST', '/api/projects/azdo', { org: 'acme', repos: ['5'] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.name, 'Scripts');
    assert.equal(res.body.workspace, undefined);
    assert.deepEqual(res.body.sourceControl, { kind: 'remote', url: 'https://dev.azure.com/acme/Scripts/_git/Scripts' });

    const twice = await call('POST', '/api/projects/azdo', { org: 'acme', repos: ['5'] });
    assert.equal(twice.status, 400);
    assert.match(twice.body.error, /already in the project Scripts/);
  });

  test('an existing clone is used as it is, so a failed add can be repeated', async () => {
    const res = await call('POST', '/api/projects/azdo', { org: 'beta', repos: ['7'], name: 'beta-cloud' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const path = join(reposRoot, 'beta', 'beta-Aikalocker-Cloud');
    assert.equal(res.body.path, path);
    sh(path, 'branch', 'keep-me'); // the folder is the same clone after a repeat
    await call('POST', `/api/projects/${res.body.name}/delete`, {});
    const repeat = await call('POST', '/api/projects/azdo', { org: 'beta', repos: ['7'], name: 'beta-cloud' });
    assert.equal(repeat.status, 201, JSON.stringify(repeat.body));
    assert.match(sh(path, 'branch', '--list', 'keep-me'), /keep-me/);
  });
});
