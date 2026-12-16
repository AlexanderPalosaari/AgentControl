import { spawn } from 'node:child_process';

const API_VERSION = '7.1';
const AZDO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798'; // Azure DevOps' application id for `az account get-access-token`
const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,49}$/;
const TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Splits an Azure DevOps git remote URL into what the REST API needs.
 * Handles dev.azure.com (https, with or without user@), ssh.dev.azure.com and the older *.visualstudio.com.
 * Returns null for anything else.
 */
export function parseRemote(url) {
  const u = String(url).trim();
  const dec = decodeURIComponent;
  let m = u.match(/^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/i);
  if (m) return { baseUrl: `https://dev.azure.com/${m[1]}`, project: dec(m[2]), repo: dec(m[3]) };
  m = u.match(/^https:\/\/([^./@]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/i);
  if (m) return { baseUrl: `https://${m[1]}.visualstudio.com`, project: dec(m[2]), repo: dec(m[3]) };
  m = u.match(/^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com[:/](?:\d+\/)?v3\/([^/]+)\/([^/]+)\/([^/?#]+)/i);
  if (m) return { baseUrl: `https://dev.azure.com/${m[1]}`, project: dec(m[2]), repo: dec(m[3]) };
  return null;
}

/**
 * The Azure DevOps organization in what the person typed: its name, an https address of the organization or of
 * anything in it (dev.azure.com or *.visualstudio.com, with or without user@), or an ssh remote.
 * Returns { name, baseUrl }, or null when it names no organization.
 */
export function parseOrg(input) {
  const u = String(input ?? '').trim().replace(/\/+$/, '');
  let m = u.match(/^(?:https:\/\/)?(?:[^@/]+@)?dev\.azure\.com\/([^/?#]+)/i)
    ?? u.match(/^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com[:/](?:\d+\/)?v3\/([^/]+)/i)
    ?? u.match(/^([A-Za-z0-9-]+)$/);
  if (m && ORG_RE.test(m[1])) return { name: m[1], baseUrl: `https://dev.azure.com/${m[1]}` };
  m = u.match(/^(?:https:\/\/)?(?:[^@/]+@)?([^./@]+)\.visualstudio\.com(?:[/?#]|$)/i);
  if (m && ORG_RE.test(m[1])) return { name: m[1], baseUrl: `https://${m[1]}.visualstudio.com` };
  return null;
}

/**
 * Finds the Entra tenant that owns an Azure DevOps organization: the organization says it, even before sign-in, in
 * the X-VSS-ResourceTenant header. A customer's organization often lives in the customer's tenant, where a token of
 * the person's own (default) tenant is not accepted. Null when it cannot be told (offline, a personal account).
 */
export function createTenantFinder({ fetchImpl = fetch } = {}) {
  const known = new Map(); // baseUrl -> tenant id; a failure is not remembered, so the next call tries again
  return async function tenantOf(baseUrl) {
    if (known.has(baseUrl)) return known.get(baseUrl);
    try {
      const res = await fetchImpl(`${baseUrl}/_apis/connectionData`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      const tenant = res.headers.get('x-vss-resourcetenant');
      if (tenant && TENANT_RE.test(tenant) && !/^[0-]+$/.test(tenant)) {
        known.set(baseUrl, tenant);
        return tenant;
      }
    } catch { /* offline or not an organization: the default tenant */ }
    return null;
  };
}

/**
 * Gets a bearer token for Azure DevOps from the Azure CLI session (`az login`), cached until shortly before it expires.
 * Given the organization (`baseUrl`), the token is for the tenant that owns it, so one sign-in reaches customers'
 * organizations too; without it, az's default tenant.
 * `az` is a .cmd on Windows, which cannot be spawned directly, so it goes through cmd.exe with fixed arguments only.
 */
export function createAzCliToken({ run = runAz, tenantOf = createTenantFinder() } = {}) {
  const cache = new Map(); // tenant ('' = az's default) -> { token, expiresAt }, or the request on its way
  return async function getToken(baseUrl = null) {
    const tenant = baseUrl ? await tenantOf(baseUrl) : null;
    const key = tenant ?? '';
    const hit = cache.get(key);
    if (hit instanceof Promise) return (await hit).token;
    if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;
    const pending = (async () => {
      const args = ['account', 'get-access-token', '--resource', AZDO_RESOURCE, '--output', 'json', ...(tenant ? ['--tenant', tenant] : [])];
      const out = await run(args).catch((e) => {
        if (tenant) e.message = `${e.message} ${baseUrl} belongs to the Entra tenant ${tenant}: sign in to it with "az login --tenant ${tenant}".`;
        throw e;
      });
      const { accessToken, expiresOn } = JSON.parse(out);
      return { token: accessToken, expiresAt: Date.parse(expiresOn) || Date.now() + 30 * 60_000 };
    })();
    cache.set(key, pending); // calls at the same moment share one az run
    try {
      const got = await pending;
      cache.set(key, got);
      return got.token;
    } catch (e) {
      cache.delete(key);
      throw e;
    }
  };
}

/**
 * Git's credentials for an Azure DevOps https remote, from the same az session as the REST calls: an Authorization
 * header that git sends to that organization only. Git Credential Manager would have to ask the person to sign in to
 * every new tenant, in a window nobody may be watching; this needs nothing more than `az login`.
 * Null for other remotes and when az has no token, so git falls back to its own credential helper.
 * For git.js `setNetworkAuth`.
 */
export function createAzdoGitAuth(getToken) {
  return async function auth(url) {
    if (!/^https:\/\//i.test(url)) return null; // ssh remotes authenticate with keys
    const remote = parseRemote(url);
    if (!remote) return null;
    const token = await getToken(remote.baseUrl).catch(() => null);
    return token ? { [`http.${remote.baseUrl}.extraheader`]: `Authorization: Bearer ${token}` } : null;
  };
}

function runAz(args) {
  const [cmd, cmdArgs] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'az', ...args]] : ['az', args];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('az timed out')); }, 60_000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const expose = (message) => Object.assign(new Error(message), { expose: true });
    child.on('error', (e) => { clearTimeout(timer); reject(expose(`Could not run the Azure CLI (az): ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(expose(`az failed. Run "az login" and try again. ${stderr.trim().split('\n').pop()}`));
    });
  });
}

export class AzdoError extends Error {
  constructor(message, status) { super(message); this.status = status; this.expose = true; }
}

/** Work item fields the Boards listing reads; they exist in every process (Basic, Agile, Scrum, CMMI). */
const LIST_FIELDS = ['System.Id', 'System.Rev', 'System.Title', 'System.WorkItemType', 'System.State', 'System.AssignedTo', 'System.Tags',
  'System.TeamProject', 'System.Parent', 'Microsoft.VSTS.Common.Priority'];
/** The kinds of work item a person works on: requirements (Issue, User Story, PBI), bugs and tasks; never epics or features. */
const WORK_CATEGORIES = ['Microsoft.RequirementCategory', 'Microsoft.BugCategory', 'Microsoft.TaskCategory'];
/** The kinds of work item that group others: epics and features, planned into several cards. */
const GROUP_CATEGORIES = ['Microsoft.EpicCategory', 'Microsoft.FeatureCategory'];
export const MAX_CHILDREN = 150;
const CHILD_LINK = 'System.LinkTypes.Hierarchy-Forward';
/** State categories of a work item nobody works on any more. */
const CLOSED_CATEGORIES = new Set(['Completed', 'Removed', 'Resolved']);
export const MAX_WORK_ITEMS = 500;

const wiqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * A work item's HTML (description, acceptance criteria) as plain text for a card: paragraphs, line breaks and list
 * items keep their lines, tags go, entities are decoded.
 */
export function htmlToText(html) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(html ?? '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|ul|ol|h[1-6]|tr|table|pre|blockquote)>/gi, '\n') // not </li>: the next <li> starts its own line
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] !== '#') return named[e.toLowerCase()] ?? m;
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Whether an Azure DevOps identity (System.AssignedTo) is the signed-in account `me` (from `azdo.me`). */
export function isMe(identity, me) {
  if (!identity || !me) return false;
  const lower = (s) => String(s ?? '').toLowerCase();
  return Boolean((identity.id && identity.id === me.id) || (me.email && lower(identity.uniqueName) === lower(me.email)));
}

export function createAzdo({ getToken, fetchImpl = fetch }) {
  /**
   * A REST call to the organization at `baseUrl`; `path` is relative to it. `version: null` sends no api-version
   * (connectionData refuses one); `contentType` is for the json-patch of a work item update.
   */
  async function call(baseUrl, method, path, body, { version = API_VERSION, contentType = 'application/json' } = {}) {
    const url = version ? `${baseUrl}/${path}${path.includes('?') ? '&' : '?'}api-version=${version}` : `${baseUrl}/${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${await getToken(baseUrl)}`, 'Content-Type': contentType, Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual', // a sign-in redirect means the token was not accepted; do not follow it to an HTML page
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (res.status >= 300 && res.status < 400) throw new AzdoError(`Azure DevOps (${baseUrl}) redirected to a sign-in page: the token was not accepted. Run "az login", and check that your account has access to the organization.`, 401);
    if (!res.ok) throw new AzdoError(`Azure DevOps ${method} ${path.split('?')[0]} failed (${res.status}): ${json?.message ?? text.slice(0, 200)}`, res.status);
    return json;
  }
  const request = (remote, method, path, body) => call(remote.baseUrl, method,
    `${encodeURIComponent(remote.project)}/_apis/git/repositories/${encodeURIComponent(remote.repo)}/${path}`, body);

  const prUrl = (remote, id) => `${remote.baseUrl}/${encodeURIComponent(remote.project)}/_git/${encodeURIComponent(remote.repo)}/pullrequest/${id}`;
  const shape = (remote, pr) => ({ id: pr.pullRequestId, url: prUrl(remote, pr.pullRequestId), state: pr.status, mergeStatus: pr.mergeStatus ?? null });

  const workItemUrl = (org, project, id) => `${org.baseUrl}/${encodeURIComponent(project)}/_workitems/edit/${id}`;

  /**
   * The fields of the work items `ids` of `org`, in the order of `ids` (200 per request, the API's limit). With
   * `expand` ("relations") every field comes, and the links too: the API takes either fields or expand.
   */
  async function batch(org, ids, fields, { expand = null } = {}) {
    const out = [];
    for (let i = 0; i < ids.length; i += 200) {
      const got = await call(org.baseUrl, 'POST', '_apis/wit/workitemsbatch', { ids: ids.slice(i, i + 200), ...(expand ? { $expand: expand } : { fields }), errorPolicy: 'omit' });
      out.push(...(got?.value ?? []).filter(Boolean));
    }
    const at = new Map(ids.map((id, i) => [id, i]));
    return out.sort((a, b) => at.get(a.id) - at.get(b.id));
  }

  /** Per work item type of the Azure DevOps project, its states and their categories, keyed `project|type` in lower case. */
  async function statesOf(org, projects) {
    const states = new Map();
    await Promise.all(projects.map(async (project) => {
      const list = await call(org.baseUrl, 'GET', `${encodeURIComponent(project)}/_apis/wit/workitemtypes`);
      for (const t of list?.value ?? []) {
        states.set(`${project}|${t.name}`.toLowerCase(), (t.states ?? []).map((s) => ({ name: String(s.name), category: String(s.category ?? '') })));
      }
    }));
    return states;
  }

  /**
   * The open work items of the categories `categories` in the Azure DevOps projects `projects`, most important first,
   * each with its parent's title. `freeOrMine`: only those assigned to nobody or to the signed-in account.
   */
  async function findOpen(org, projects, categories, { freeOrMine }) {
    if (!projects.length) return { items: [], more: false };
    const states = await statesOf(org, projects);
    const closed = [...new Set([...states.values()].flat().filter((s) => CLOSED_CATEGORIES.has(s.category)).map((s) => s.name))];
    const query = [
      'SELECT [System.Id] FROM WorkItems',
      `WHERE [System.TeamProject] IN (${projects.map(wiqlText).join(', ')})`,
      `AND (${categories.map((c) => `[System.WorkItemType] IN GROUP ${wiqlText(c)}`).join(' OR ')})`,
      closed.length ? `AND [System.State] NOT IN (${closed.map(wiqlText).join(', ')})` : '',
      freeOrMine ? "AND ([System.AssignedTo] = '' OR [System.AssignedTo] = @Me)" : '',
      'ORDER BY [Microsoft.VSTS.Common.Priority], [System.Id]',
    ].filter(Boolean).join(' ');
    const found = await call(org.baseUrl, 'POST', `_apis/wit/wiql?$top=${MAX_WORK_ITEMS + 1}`, { query });
    const ids = (found?.workItems ?? []).map((w) => w.id);
    const raw = await batch(org, ids.slice(0, MAX_WORK_ITEMS), LIST_FIELDS);
    const parentIds = [...new Set(raw.map((w) => Number(w.fields?.['System.Parent'])).filter(Boolean))];
    const parents = new Map((await batch(org, parentIds, ['System.Id', 'System.Title', 'System.WorkItemType']))
      .map((w) => [w.id, { title: String(w.fields?.['System.Title'] ?? ''), type: String(w.fields?.['System.WorkItemType'] ?? '') }]));
    const items = raw.map((w) => shapeItem(org, w, states, parents)).filter((w) => !CLOSED_CATEGORIES.has(w.stateCategory));
    return { items, more: ids.length > MAX_WORK_ITEMS };
  }

  /** The ids of a work item's children, from its links (fetched with $expand=relations). */
  const childIdsOf = (w) => (w?.relations ?? [])
    .filter((r) => r.rel === CHILD_LINK)
    .map((r) => Number(String(r.url ?? '').match(/\/workItems\/(\d+)$/i)?.[1]))
    .filter((n) => Number.isInteger(n) && n > 0);

  const identity = (v) => (v && typeof v === 'object' ? { id: v.id ?? null, name: String(v.displayName ?? v.uniqueName ?? ''), uniqueName: v.uniqueName ?? null } : null);

  function shapeItem(org, w, states, parents = new Map()) {
    const f = w.fields ?? {};
    const project = String(f['System.TeamProject'] ?? '');
    const type = String(f['System.WorkItemType'] ?? '');
    const typeStates = states.get(`${project}|${type}`.toLowerCase()) ?? [];
    const state = String(f['System.State'] ?? '');
    const parentId = Number(f['System.Parent']) || null;
    const priority = Number(f['Microsoft.VSTS.Common.Priority']);
    return {
      id: w.id,
      rev: w.rev ?? f['System.Rev'] ?? null,
      title: String(f['System.Title'] ?? ''),
      type,
      state,
      stateCategory: typeStates.find((s) => s.name === state)?.category ?? null,
      project,
      assignedTo: identity(f['System.AssignedTo']),
      tags: String(f['System.Tags'] ?? '').split(';').map((t) => t.trim()).filter(Boolean),
      priority: Number.isFinite(priority) ? priority : null,
      parent: parentId ? { id: parentId, ...(parents.get(parentId) ?? {}) } : null,
      url: workItemUrl(org, project, w.id),
    };
  }

  return {
    /** `workItems`: ids of work items of the same organization to link to the pull request. */
    async createPr(remote, { source, target, title, description, workItems = [] }) {
      const pr = await request(remote, 'POST', 'pullrequests', {
        sourceRefName: `refs/heads/${source}`, targetRefName: `refs/heads/${target}`, title, description,
        ...(workItems.length ? { workItemRefs: workItems.map((id) => ({ id: String(id) })) } : {}),
      });
      return shape(remote, pr);
    },
    /** The signed-in account in the organization `org` ({ baseUrl }): { id, name, email }. */
    async me(org) {
      const c = await call(org.baseUrl, 'GET', '_apis/connectionData', null, { version: null });
      const u = c?.authenticatedUser ?? {};
      return { id: u.id ?? null, name: u.providerDisplayName ?? null, email: u.properties?.Account?.$value ?? null };
    },
    /**
     * The work items of the Azure DevOps projects `projects` in `org` that a person can take now: requirements, bugs
     * and tasks that are still open (not Completed, Resolved or Removed) and assigned to nobody or to the signed-in
     * account, most important first, each with its parent's title. At most MAX_WORK_ITEMS; `more` says there were more.
     */
    async openWorkItems(org, projects) {
      return findOpen(org, projects, WORK_CATEGORIES, { freeOrMine: true });
    },
    /**
     * The open epics and features of the Azure DevOps projects `projects` in `org`, whoever has them, most important
     * first: the bigger pieces of work a planner splits into cards. Same shape as openWorkItems.
     */
    async openEpics(org, projects) {
      return findOpen(org, projects, GROUP_CATEGORIES, { freeOrMine: false });
    },
    /**
     * The open work items under the work item `id` (its children, and theirs: an epic's features and their stories),
     * each with its text, at most MAX_CHILDREN. `more` says there were more.
     */
    async childWorkItems(org, id) {
      const top = await call(org.baseUrl, 'GET', `_apis/wit/workitems/${Number(id)}?$expand=relations`);
      const level1 = childIdsOf(top);
      const rows1 = await batch(org, level1.slice(0, MAX_CHILDREN), null, { expand: 'relations' });
      const level2 = [...new Set(rows1.flatMap(childIdsOf))].filter((x) => !level1.includes(x));
      const room = Math.max(0, MAX_CHILDREN - rows1.length);
      const rows2 = await batch(org, level2.slice(0, room), null, { expand: 'relations' });
      const rows = [...rows1, ...rows2];
      const states = await statesOf(org, [...new Set(rows.map((w) => String(w.fields?.['System.TeamProject'] ?? '')).filter(Boolean))]);
      const parents = new Map([top, ...rows1].map((w) => [w.id, { title: String(w.fields?.['System.Title'] ?? ''), type: String(w.fields?.['System.WorkItemType'] ?? '') }]));
      const items = rows.map((w) => ({
        ...shapeItem(org, w, states, parents),
        description: htmlToText(w.fields?.['System.Description']),
        acceptanceCriteria: htmlToText(w.fields?.['Microsoft.VSTS.Common.AcceptanceCriteria']),
        reproSteps: htmlToText(w.fields?.['Microsoft.VSTS.TCM.ReproSteps']),
      })).filter((w) => !CLOSED_CATEGORIES.has(w.stateCategory));
      return { items, more: level1.length + level2.length > rows.length };
    },
    /**
     * One work item as it is now, for taking it: the listing's shape plus its text (description, acceptance criteria,
     * repro steps, as plain text) and `states`, the states of its type with their categories.
     */
    async getWorkItem(org, id) {
      const w = await call(org.baseUrl, 'GET', `_apis/wit/workitems/${Number(id)}`);
      const f = w?.fields ?? {};
      const project = String(f['System.TeamProject'] ?? '');
      const states = await statesOf(org, [project]);
      const parentId = Number(f['System.Parent']) || null;
      const parents = new Map(parentId ? (await batch(org, [parentId], ['System.Id', 'System.Title', 'System.WorkItemType']))
        .map((p) => [p.id, { title: String(p.fields?.['System.Title'] ?? ''), type: String(p.fields?.['System.WorkItemType'] ?? '') }]) : []);
      return {
        ...shapeItem(org, w, states, parents),
        description: htmlToText(f['System.Description']),
        acceptanceCriteria: htmlToText(f['Microsoft.VSTS.Common.AcceptanceCriteria']),
        reproSteps: htmlToText(f['Microsoft.VSTS.TCM.ReproSteps']),
        states: states.get(`${project}|${f['System.WorkItemType']}`.toLowerCase()) ?? [],
      };
    },
    /**
     * Changes a work item with a JSON Patch (`ops`). A `test` of /rev in `ops` makes it fail if anyone changed the
     * item since it was read. `validateOnly`: Azure DevOps checks the change and saves nothing.
     */
    async updateWorkItem(org, id, ops, { validateOnly = false } = {}) {
      return call(org.baseUrl, 'PATCH', `_apis/wit/workitems/${Number(id)}${validateOnly ? '?validateOnly=true' : ''}`, ops, { contentType: 'application/json-patch+json' });
    },
    async getPr(remote, id) {
      return shape(remote, await request(remote, 'GET', `pullrequests/${id}`));
    },
    /**
     * The comment threads people wrote on a pull request (system messages such as votes and pushes left out), oldest
     * first: { id, status (active, pending, fixed, wontFix, closed, byDesign), file, line, comments: [{ id, author, content, at }] }.
     */
    async prThreads(remote, id) {
      const list = await request(remote, 'GET', `pullrequests/${id}/threads`);
      return (list?.value ?? [])
        .filter((t) => !t.isDeleted)
        .map((t) => {
          const ctx = t.threadContext ?? {};
          const comments = (t.comments ?? [])
            .filter((c) => !c.isDeleted && c.commentType !== 'system' && String(c.content ?? '').trim())
            .map((c) => ({ id: c.id, author: String(c.author?.displayName ?? c.author?.uniqueName ?? ''), content: String(c.content), at: c.publishedDate ?? null }));
          return { id: t.id, status: t.status ?? 'unknown', file: ctx.filePath ?? null, line: ctx.rightFileStart?.line ?? ctx.leftFileStart?.line ?? null, comments };
        })
        .filter((t) => t.comments.length);
    },
    /** Answers a comment thread of a pull request (under its first comment). */
    async replyToThread(remote, prId, threadId, content, parentCommentId = 1) {
      return request(remote, 'POST', `pullrequests/${prId}/threads/${threadId}/comments`, { content, parentCommentId, commentType: 1 });
    },
    /** Sets a comment thread's status, e.g. "fixed". */
    async setThreadStatus(remote, prId, threadId, status) {
      return request(remote, 'PATCH', `pullrequests/${prId}/threads/${threadId}`, { status });
    },
    async findActivePr(remote, { source, target }) {
      const q = `searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${source}`)}&searchCriteria.targetRefName=${encodeURIComponent(`refs/heads/${target}`)}&searchCriteria.status=active`;
      const list = await request(remote, 'GET', `pullrequests?${q}`);
      return list?.value?.[0] ? shape(remote, list.value[0]) : null;
    },
    /**
     * Every git repository of the organization `org` ({ baseUrl }) that the signed-in account can see, sorted by
     * Azure DevOps project, with the address to clone it from (no user name in it). `empty`: no commits yet.
     */
    async listRepos(org) {
      const list = await call(org.baseUrl, 'GET', '_apis/git/repositories');
      return (list?.value ?? []).map((r) => ({
        id: String(r.id),
        project: String(r.project?.name ?? ''),
        name: String(r.name),
        defaultBranch: r.defaultBranch ? String(r.defaultBranch).replace(/^refs\/heads\//, '') : null,
        size: Number.isFinite(r.size) ? r.size : null,
        disabled: r.isDisabled === true,
        fork: r.isFork === true,
        empty: !r.defaultBranch,
        webUrl: typeof r.webUrl === 'string' ? r.webUrl : null,
        cloneUrl: String(r.remoteUrl ?? '').replace(/^(https:\/\/)[^@/]+@/i, '$1'),
      })).sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
    },
  };
}
