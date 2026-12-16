import { ValidationError } from './cards.js';
import { MAX_WORK_ITEMS, isMe, parseRemote } from './azdo.js';
import { git } from './git.js';

/** Azure DevOps priority (1 = most important) as a card's. */
const PRIORITY_OF = { 1: 'high', 2: 'normal', 3: 'low', 4: 'low' };
const CLOSED = new Set(['Completed', 'Removed', 'Resolved']);
const MAX_TAKE = 50;
const MAX_TEXT = 12_000; // of one work item text (description, acceptance criteria, repro steps) in the card

const defaultReadOrigin = (path) => git(['config', '--get', 'remote.origin.url'], path);

/**
 * Azure Boards work items as cards. A team shares its tickets in Boards, where "assigned to" says who works on what;
 * AgentControl is one person's board, so it only ever takes what that person chooses:
 * - `list` shows the open work items of the project's Azure DevOps projects that are free (assigned to nobody) or
 *   already the person's, with the card made of each, if any.
 * - `take` assigns each chosen work item to the person in Boards, moves a not-started one to its type's in-progress
 *   state (so the team sees it is being worked on), and makes an Inbox card of it. A work item someone else took,
 *   or that changed in Boards after it was read, is refused rather than taken over.
 * `readOrigin(path)`: the git origin address of a repository folder.
 */
export function createWorkItems({ store, projects, azdo, readOrigin = defaultReadOrigin, log = () => {} }) {
  const taking = new Set(); // `${org}|${id}` being taken right now

  /**
   * The project's Azure DevOps side: per organization, its Azure DevOps projects and the repositories of ours in each
   * (keys in lower case: Azure DevOps project names ignore case).
   */
  async function boardsOf(name) {
    if (!azdo?.openWorkItems) throw new ValidationError('Azure DevOps is not available in this AgentControl');
    const p = await projects.get(name);
    const members = p.workspace ? p.workspaceRepos : [{ name: p.name, path: p.path }];
    const orgs = new Map(); // lower-case baseUrl -> { baseUrl, projects: Map(lower-case project -> { name, repos }) }
    for (const m of members) {
      const remote = parseRemote(await readOrigin(m.path).catch(() => ''));
      if (!remote) continue;
      const org = orgs.get(remote.baseUrl.toLowerCase()) ?? { baseUrl: remote.baseUrl, projects: new Map() };
      const key = remote.project.toLowerCase();
      const entry = org.projects.get(key) ?? { name: remote.project, repos: [] };
      entry.repos.push(m.name);
      org.projects.set(key, entry);
      orgs.set(remote.baseUrl.toLowerCase(), org);
    }
    if (!orgs.size) throw new ValidationError(`None of the repositories of ${name} is in Azure DevOps, so the project has no Azure Boards`);
    return { members: members.map((m) => m.name), orgs: [...orgs.values()] };
  }

  const reposIn = (org, project) => org.projects.get(String(project).toLowerCase())?.repos ?? [];
  const keyOf = (org, id) => `${String(org).toLowerCase()}|${id}`;

  /** Cards made from work items, by `${org}|${id}`. */
  async function cardsByItem() {
    const cards = await store.list();
    return new Map(cards.filter((c) => c.workItem).map((c) => [keyOf(c.workItem.org, c.workItem.id), c]));
  }

  async function list(name) {
    const { members, orgs } = await boardsOf(name);
    const made = await cardsByItem();
    const items = [];
    let more = false;
    for (const org of orgs) {
      const [me, found] = await Promise.all([azdo.me(org), azdo.openWorkItems(org, [...org.projects.values()].map((x) => x.name))]);
      more ||= found.more;
      for (const w of found.items) {
        const card = made.get(keyOf(org.baseUrl, w.id));
        items.push({ ...w, org: org.baseUrl, mine: isMe(w.assignedTo, me), repos: reposIn(org, w.project), card: card ? { id: card.id, title: card.title, status: card.status } : null });
      }
    }
    return { project: name, repos: members, items, more, max: MAX_WORK_ITEMS };
  }

  /**
   * Takes the work items `ids` (of `org`, needed only when the project spans several organizations) into work.
   * `repos`: the repositories every new card works in; by default each work item's own, the repositories of ours in
   * its Azure DevOps project. Returns { taken: [{ id, card, state }], failed: [{ id, error }] }: one work item that
   * cannot be taken does not stop the others.
   */
  async function take(name, input = {}) {
    const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) throw new ValidationError('Choose at least one work item (ids)');
    if (ids.length > MAX_TAKE) throw new ValidationError(`Take at most ${MAX_TAKE} work items at a time`);
    const { members, orgs } = await boardsOf(name);
    let repos = null;
    if (input.repos != null) {
      if (!Array.isArray(input.repos)) throw new ValidationError('repos must be an array of repository names');
      repos = [...new Set(input.repos.map((r) => String(r).trim()).filter(Boolean))];
      const stray = repos.filter((r) => !members.includes(r));
      if (stray.length) throw new ValidationError(`${stray.join(', ')} is not a repository of ${name}`);
      if (!repos.length) repos = null;
    }
    const wanted = String(input.org ?? '').trim().replace(/\/+$/, '').toLowerCase();
    const org = wanted ? orgs.find((o) => o.baseUrl.toLowerCase() === wanted) : orgs.length === 1 ? orgs[0] : null;
    if (!org) throw new ValidationError(wanted ? `${input.org} is not an organization of ${name}` : `The project spans several Azure DevOps organizations: say which one (org)`);
    const me = await signedIn(org);
    const made = await cardsByItem();
    const taken = [];
    const failed = [];
    for (const id of ids) {
      const key = keyOf(org.baseUrl, id);
      if (taking.has(key)) { failed.push({ id, error: 'It is being taken right now' }); continue; }
      taking.add(key);
      try {
        const existing = made.get(key);
        if (existing) throw new ValidationError(`It already has a card: ${existing.title}`);
        const w = await azdo.getWorkItem(org, id);
        const cardRepos = repos ?? reposIn(org, w.project);
        if (!cardRepos.length) throw new ValidationError(`It is in the Azure DevOps project ${w.project}, which has no repository in ${name}`);
        const doing = await assign(org, w, me);
        const card = await store.create({
          title: `#${id} ${w.title}`.slice(0, 300),
          brief: briefOf(w),
          repos: cardRepos,
          priority: PRIORITY_OF[w.priority] ?? 'normal',
          workItem: { org: org.baseUrl, project: w.project, id, type: w.type, url: w.url },
        });
        made.set(key, card);
        taken.push({ id, card: { id: card.id, title: card.title }, state: doing ?? w.state });
        log('boards', `Azure Boards: ${w.type} #${id} otettiin työn alle${doing ? ` (${doing})` : ''}: ${w.title}`, { card: card.id, project: name });
      } catch (e) {
        const error = e.status === 412 ? 'It changed in Boards after it was read: fetch the list again and retry' : e.message;
        failed.push({ id, error });
        log('boards', `Azure Boards: #${id} jäi ottamatta: ${error}`, { project: name, level: 'warn' });
      } finally {
        taking.delete(key);
      }
    }
    return { taken, failed };
  }

  async function signedIn(org) {
    const me = await azdo.me(org);
    if (!me.email) throw new ValidationError('Azure DevOps did not say who is signed in, so the work items cannot be assigned to you. Run "az login" and try again.');
    return me;
  }

  /**
   * Assigns the work item `w` (as getWorkItem read it) to `me` and moves a not-started one to its type's in-progress
   * state. Refused when it is closed, someone else has it, or it changed since it was read. Returns the new state, or
   * null when the state stayed.
   */
  async function assign(org, w, me) {
    if (CLOSED.has(w.stateCategory)) throw new ValidationError(`It is already ${w.state}`);
    if (w.assignedTo && !isMe(w.assignedTo, me)) throw new ValidationError(`${w.assignedTo.name} has it`);
    const doing = w.stateCategory === 'Proposed' ? w.states.find((s) => s.category === 'InProgress')?.name ?? null : null;
    const ops = [{ op: 'test', path: '/rev', value: w.rev }]; // refused if anyone changed it since it was read
    if (!w.assignedTo) ops.push({ op: 'add', path: '/fields/System.AssignedTo', value: me.email });
    if (doing) ops.push({ op: 'add', path: '/fields/System.State', value: doing });
    if (ops.length > 1) await azdo.updateWorkItem(org, w.id, ops);
    return doing;
  }

  // ---------- one card's work item ----------

  async function cardItem(id) {
    const card = await store.get(id);
    if (!card.workItem) throw new ValidationError('The card was not taken from Azure Boards');
    if (!azdo?.getWorkItem) throw new ValidationError('Azure DevOps is not available in this AgentControl');
    const org = { baseUrl: card.workItem.org };
    const [w, me] = await Promise.all([azdo.getWorkItem(org, card.workItem.id), azdo.me(org)]);
    return { card, org, w, me };
  }

  /**
   * What giving the card up would undo in Boards: the assignment when it is the person's, and an in-progress state
   * back to its type's first not-started one. Null when there is nothing to undo.
   */
  function releasePlan(w, me) {
    if (CLOSED.has(w.stateCategory)) return null;
    const unassign = isMe(w.assignedTo, me);
    const state = w.stateCategory === 'InProgress' ? w.states.find((s) => s.category === 'Proposed')?.name ?? null : null;
    return unassign || state ? { unassign, state } : null;
  }

  /** The state a finished card's work item is marked in: its type's first Resolved state, else its first Completed one. */
  const doneState = (w) => w.states.find((s) => s.category === 'Resolved')?.name ?? w.states.find((s) => s.category === 'Completed')?.name ?? null;

  /**
   * The card's work item as it is in Boards now, and what can be done to it from here: `release` (the card is given
   * up: what would be undone) and `complete` (the card is done: the state it would be marked in).
   */
  async function status(id) {
    const { card, w, me } = await cardItem(id);
    const closed = CLOSED.has(w.stateCategory);
    return {
      id: w.id, type: w.type, title: w.title, url: w.url, state: w.state, stateCategory: w.stateCategory,
      assignedTo: w.assignedTo?.name ?? null, mine: isMe(w.assignedTo, me),
      release: card.status !== 'done' ? releasePlan(w, me) : null,
      complete: card.status === 'done' && !closed ? doneState(w) : null,
    };
  }

  /**
   * Gives the card's work item back to the team: unassigns it from the person and moves an in-progress one back to
   * not started, so others see it is free. For a card that will not be finished (it is archived undone).
   */
  async function release(id) {
    const { card, org, w, me } = await cardItem(id);
    if (card.status === 'done') throw new ValidationError('The card is done: mark the work item done instead of releasing it');
    const plan = releasePlan(w, me);
    if (!plan) throw new ValidationError(CLOSED.has(w.stateCategory) ? `The work item is already ${w.state}` : 'The work item is not yours and not in progress: there is nothing to give back');
    const ops = [{ op: 'test', path: '/rev', value: w.rev }];
    if (plan.unassign) ops.push({ op: 'remove', path: '/fields/System.AssignedTo' });
    if (plan.state) ops.push({ op: 'add', path: '/fields/System.State', value: plan.state });
    await update(org, w.id, ops);
    log('boards', `Azure Boards: ${w.type} #${w.id} vapautettiin${plan.state ? ` (${plan.state})` : ''}: ${w.title}`, { card: id });
    return status(id);
  }

  /** Marks a done card's work item resolved (or completed, when its type has no resolved state) in Boards. */
  async function complete(id) {
    const { card, org, w } = await cardItem(id);
    if (card.status !== 'done') throw new ValidationError('Only a done card marks its work item done');
    if (CLOSED.has(w.stateCategory)) throw new ValidationError(`The work item is already ${w.state}`);
    const state = doneState(w);
    if (!state) throw new ValidationError(`The work item type ${w.type} has no resolved or completed state`);
    await update(org, w.id, [{ op: 'test', path: '/rev', value: w.rev }, { op: 'add', path: '/fields/System.State', value: state }]);
    log('boards', `Azure Boards: ${w.type} #${w.id} merkittiin tilaan ${state}: ${w.title}`, { card: id });
    return status(id);
  }

  async function update(org, id, ops) {
    try {
      await azdo.updateWorkItem(org, id, ops);
    } catch (e) {
      if (e.status === 412) throw new ValidationError('The work item changed in Boards while this was being done: look again and retry');
      throw e;
    }
  }

  // ---------- epics and features, planned into cards ----------

  /** The open epics and features of the project's Azure DevOps projects, for planning one into cards. */
  async function epics(name) {
    const { orgs } = await boardsOf(name);
    const items = [];
    let more = false;
    for (const org of orgs) {
      const found = await azdo.openEpics(org, [...org.projects.values()].map((x) => x.name));
      more ||= found.more;
      items.push(...found.items.map((w) => ({ ...w, org: org.baseUrl, repos: reposIn(org, w.project) })));
    }
    return { project: name, items, more };
  }

  /**
   * An epic or feature with its open work items, for the project planner: `text` describes them (the planner sees
   * which already have a card or someone else), `workItems` are those a planned task may take: [{ org, project, id,
   * type, title, url }].
   */
  async function epicPlan(name, input = {}) {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id < 1) throw new ValidationError('Choose an epic or feature (id)');
    const { orgs } = await boardsOf(name);
    const wanted = String(input.org ?? '').trim().replace(/\/+$/, '').toLowerCase();
    const org = wanted ? orgs.find((o) => o.baseUrl.toLowerCase() === wanted) : orgs.length === 1 ? orgs[0] : null;
    if (!org) throw new ValidationError(wanted ? `${input.org} is not an organization of ${name}` : 'The project spans several Azure DevOps organizations: say which one (org)');
    const [epic, children, me, made] = await Promise.all([azdo.getWorkItem(org, id), azdo.childWorkItems(org, id), azdo.me(org), cardsByItem()]);
    if (!reposIn(org, epic.project).length && !children.items.some((w) => reposIn(org, w.project).length)) {
      throw new ValidationError(`It is in the Azure DevOps project ${epic.project}, which has no repository in ${name}`);
    }
    const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}… (cut; the rest is in Boards)` : s);
    const free = [];
    const groups = new Set(children.items.map((w) => w.parent?.id).filter(Boolean)); // a feature under the epic: its stories are the work
    const lines = children.items.map((w) => {
      const card = made.get(keyOf(org.baseUrl, w.id));
      const other = w.assignedTo && !isMe(w.assignedTo, me) ? w.assignedTo.name : null;
      const note = card ? `already has a card: "${card.title}" (${card.status}); do not plan it again`
        : other ? `${other} has it; do not plan it`
          : groups.has(w.id) ? 'it groups the work items under it; plan those, not this one' : 'free to plan';
      if (!card && !other && !groups.has(w.id)) free.push({ org: org.baseUrl, project: w.project, id: w.id, type: w.type, title: w.title, url: w.url });
      return [
        `### #${w.id} ${w.type}: ${w.title} [${w.state}; ${note}]${w.parent && w.parent.id !== id ? ` (under #${w.parent.id} ${w.parent.title ?? ''})` : ''}`,
        w.description && cut(w.description, 2500),
        w.acceptanceCriteria && `Acceptance criteria:\n${cut(w.acceptanceCriteria, 1500)}`,
        w.reproSteps && `Repro steps:\n${cut(w.reproSteps, 1500)}`,
      ].filter(Boolean).join('\n');
    });
    const text = [
      `## Azure Boards ${epic.type} #${epic.id}: ${epic.title}`,
      epic.url,
      epic.description && cut(epic.description, 6000),
      epic.acceptanceCriteria && `Acceptance criteria:\n${cut(epic.acceptanceCriteria, 3000)}`,
      children.items.length ? `\n## Its open work items (${children.items.length}${children.more ? ', more in Boards' : ''})\n\n${lines.join('\n\n')}` : '\nIt has no open work items under it yet: plan the work from its description.',
    ].filter(Boolean).join('\n');
    return { epic: { org: org.baseUrl, project: epic.project, id: epic.id, type: epic.type, title: epic.title, url: epic.url }, text, workItems: free };
  }

  /**
   * Takes a work item for a card the planner made (see projects.createTasks): assigns it to the person and moves it
   * in progress, like `take`, and returns the card's `workItem`. Throws when it cannot be taken.
   */
  async function claim({ org: baseUrl, id }) {
    const org = { baseUrl };
    const key = keyOf(baseUrl, id);
    if (taking.has(key)) throw new ValidationError('It is being taken right now');
    taking.add(key);
    try {
      const existing = (await cardsByItem()).get(key);
      if (existing) throw new ValidationError(`It already has a card: ${existing.title}`);
      const [w, me] = await Promise.all([azdo.getWorkItem(org, id), signedIn(org)]);
      const doing = await assign(org, w, me);
      log('boards', `Azure Boards: ${w.type} #${id} otettiin työn alle suunnitelmasta${doing ? ` (${doing})` : ''}: ${w.title}`);
      return { org: baseUrl, project: w.project, id, type: w.type, url: w.url };
    } catch (e) {
      if (e.status === 412) throw new ValidationError('It changed in Boards after it was read');
      throw e;
    } finally {
      taking.delete(key);
    }
  }

  return { list, take, status, release, complete, epics, epicPlan, claim };
}

/** A card's brief from its work item: where it is, what it belongs to, and its own text. */
export function briefOf(w) {
  const cut = (s) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n(katkaistu, lue loput Boardsista)` : s);
  return [
    `Azure Boards ${w.type} #${w.id}: ${w.url}`,
    w.parent ? `Kuuluu kokonaisuuteen: ${[w.parent.type, `#${w.parent.id}`, w.parent.title].filter(Boolean).join(' ')}` : '',
    w.tags?.length ? `Tagit: ${w.tags.join(', ')}` : '',
    w.description && `Kuvaus:\n${cut(w.description)}`,
    w.reproSteps && `Toisto-ohje:\n${cut(w.reproSteps)}`,
    w.acceptanceCriteria && `Hyväksymisehdot:\n${cut(w.acceptanceCriteria)}`,
  ].filter(Boolean).join('\n\n');
}
