import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { createAzCliToken, createAzdo, createAzdoGitAuth, createTenantFinder, parseOrg } from '../lib/azdo.js';
import { git, setNetworkAuth } from '../lib/git.js';

const TENANT = '9fd81cfe-f9a0-4c91-ac6f-561881f0e077';
const far = () => new Date(Date.now() + 3600_000).toISOString();

describe('parseOrg', () => {
  test('finds the organization in a name or in any address inside it', () => {
    const acme = { name: 'acme', baseUrl: 'https://dev.azure.com/acme' };
    for (const input of ['acme', ' acme ', 'https://dev.azure.com/acme', 'https://dev.azure.com/acme/', 'dev.azure.com/acme',
      'https://acme@dev.azure.com/acme/My%20Project/_git/api', 'git@ssh.dev.azure.com:v3/acme/My%20Project/api']) {
      assert.deepEqual(parseOrg(input), acme, input);
    }
    assert.deepEqual(parseOrg('https://acme.visualstudio.com/DefaultCollection/P'), { name: 'acme', baseUrl: 'https://acme.visualstudio.com' });
    assert.deepEqual(parseOrg('acme.visualstudio.com'), { name: 'acme', baseUrl: 'https://acme.visualstudio.com' });
  });
  test('names no organization in anything else', () => {
    for (const input of ['', '   ', null, 'two words', 'https://github.com/acme/api', 'C:\\code\\acme', 'https://evil.example/dev.azure.com/acme', '-acme']) {
      assert.equal(parseOrg(input), null, String(input));
    }
  });
});

describe('tenant of an organization', () => {
  test('comes from the header the organization sends before sign-in, and is remembered', async () => {
    const asked = [];
    const tenantOf = createTenantFinder({ fetchImpl: async (url, opts) => { asked.push([url, opts.redirect]); return { headers: new Headers({ 'x-vss-resourcetenant': TENANT }) }; } });
    assert.equal(await tenantOf('https://dev.azure.com/acme'), TENANT);
    assert.equal(await tenantOf('https://dev.azure.com/acme'), TENANT);
    assert.deepEqual(asked, [['https://dev.azure.com/acme/_apis/connectionData', 'manual']]);
  });
  test('is null when it cannot be told, and asked again next time', async () => {
    let calls = 0;
    const tenantOf = createTenantFinder({ fetchImpl: async () => { calls++; if (calls === 1) throw new Error('offline'); return { headers: new Headers({ 'x-vss-resourcetenant': '00000000-0000-0000-0000-000000000000' }) }; } });
    assert.equal(await tenantOf('https://dev.azure.com/acme'), null);
    assert.equal(await tenantOf('https://dev.azure.com/acme'), null, 'a personal account has no tenant');
    assert.equal(calls, 2);
  });
});

describe('az token per organization', () => {
  test("asks az for the token of the organization's tenant, once per tenant", async () => {
    const runs = [];
    const getToken = createAzCliToken({
      tenantOf: async (baseUrl) => (baseUrl.endsWith('/customer') ? TENANT : null),
      run: async (args) => { runs.push(args); return JSON.stringify({ accessToken: `tok${runs.length}`, expiresOn: far() }); },
    });
    const [a, b] = await Promise.all([getToken('https://dev.azure.com/customer'), getToken('https://dev.azure.com/customer')]);
    assert.equal(a, 'tok1');
    assert.equal(b, 'tok1', 'two calls at once share one az run');
    assert.equal(await getToken('https://dev.azure.com/own'), 'tok2');
    assert.equal(await getToken(), 'tok2', "without an organization: az's default tenant");
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[0].slice(-2), ['--tenant', TENANT]);
    assert.ok(!runs[1].includes('--tenant'));
  });
  test('tells which tenant to sign in to when az has no token for it, and tries again next time', async () => {
    let fail = true;
    const getToken = createAzCliToken({
      tenantOf: async () => TENANT,
      run: async () => { if (fail) throw Object.assign(new Error('az failed. Run "az login" and try again.'), { expose: true }); return JSON.stringify({ accessToken: 'ok', expiresOn: far() }); },
    });
    await assert.rejects(getToken('https://dev.azure.com/customer'), (e) => e.message.includes(`az login --tenant ${TENANT}`) && e.expose === true);
    fail = false;
    assert.equal(await getToken('https://dev.azure.com/customer'), 'ok');
  });
});

describe('git credentials from az', () => {
  const auth = createAzdoGitAuth(async (baseUrl) => (baseUrl === 'https://dev.azure.com/acme' ? 'secret' : Promise.reject(new Error('no az'))));
  test('an Authorization header for that organization only', async () => {
    assert.deepEqual(await auth('https://acme@dev.azure.com/acme/P/_git/r'), { 'http.https://dev.azure.com/acme.extraheader': 'Authorization: Bearer secret' });
  });
  test("nothing for other remotes, ssh, or when az has no token: git's own credential helper decides", async () => {
    assert.equal(await auth('https://github.com/acme/r.git'), null);
    assert.equal(await auth('git@ssh.dev.azure.com:v3/acme/P/r'), null);
    assert.equal(await auth('https://dev.azure.com/other/P/_git/r'), null);
  });
});

describe('git network commands', () => {
  let dir, origin;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentcontrol-gitauth-'));
    origin = join(dir, 'origin');
    const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    sh(dir, 'init', '-q', '-b', 'main', 'origin');
    sh(origin, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first');
  });
  after(async () => { setNetworkAuth(null); await rm(dir, { recursive: true, force: true }); });

  test("get the remote's extra config through the environment", async () => {
    const asked = [];
    // A setting whose effect shows locally stands in for the Authorization header.
    setNetworkAuth(async (url) => { asked.push(url); return { 'clone.defaultRemoteName': 'upstream' }; });
    const url = pathToFileURL(origin).href;
    await git(['clone', '--quiet', url, join(dir, 'a')], dir);
    assert.equal(await git(['remote'], join(dir, 'a')), 'upstream');
    await git(['fetch', 'upstream', '--quiet'], join(dir, 'a'));
    assert.deepEqual(asked, [url, url], 'the clone URL, then the URL of the remote the fetch names');
    await git(['log', '-1'], join(dir, 'a'));
    assert.equal(asked.length, 2, 'commands that stay on this machine never ask');
  });
  test('go ahead with git’s own credentials when the remote is unknown or the auth fails', async () => {
    setNetworkAuth(async () => { throw new Error('no az'); });
    await git(['clone', '--quiet', pathToFileURL(origin).href, join(dir, 'b')], dir);
    assert.equal(await git(['remote'], join(dir, 'b')), 'origin');
    await git(['fetch', '--quiet'], join(dir, 'b'));
    setNetworkAuth(null);
    await git(['clone', '--quiet', pathToFileURL(origin).href, join(dir, 'c')], dir);
    assert.equal(await git(['remote'], join(dir, 'c')), 'origin');
  });
});

describe('listing the repositories of an organization', () => {
  test('maps what Azure DevOps returns, without the user name in the clone address, sorted by project', async () => {
    const calls = [];
    const azdo = createAzdo({
      getToken: async (baseUrl) => { calls.push(baseUrl); return 'tok'; },
      fetchImpl: async (url, opts) => {
        calls.push(url, opts.headers.Authorization);
        return new Response(JSON.stringify({ value: [
          { id: 'b', name: 'Web', project: { name: 'Zeta' }, defaultBranch: 'refs/heads/master', size: 2048, remoteUrl: 'https://acme@dev.azure.com/acme/Zeta/_git/Web', webUrl: 'https://dev.azure.com/acme/Zeta/_git/Web' },
          { id: 'a', name: 'Cloud (Legacy)', project: { name: 'Alpha' }, size: 0, isDisabled: true, isFork: true, remoteUrl: 'https://acme@dev.azure.com/acme/Alpha/_git/Cloud%20(Legacy)' },
        ] }), { status: 200 });
      },
    });
    const repos = await azdo.listRepos({ baseUrl: 'https://dev.azure.com/acme' });
    assert.deepEqual(calls, ['https://dev.azure.com/acme', 'https://dev.azure.com/acme/_apis/git/repositories?api-version=7.1', 'Bearer tok']);
    assert.deepEqual(repos.map((r) => [r.project, r.name, r.defaultBranch, r.empty, r.disabled, r.fork, r.cloneUrl]), [
      ['Alpha', 'Cloud (Legacy)', null, true, true, true, 'https://dev.azure.com/acme/Alpha/_git/Cloud%20(Legacy)'],
      ['Zeta', 'Web', 'master', false, false, false, 'https://dev.azure.com/acme/Zeta/_git/Web'],
    ]);
  });
  test('a sign-in redirect is an error that says to sign in', async () => {
    const azdo = createAzdo({ getToken: async () => 'tok', fetchImpl: async () => new Response('', { status: 302, headers: { Location: 'https://login' } }) });
    await assert.rejects(azdo.listRepos({ baseUrl: 'https://dev.azure.com/acme' }), (e) => e.status === 401 && /az login/.test(e.message));
  });
});
