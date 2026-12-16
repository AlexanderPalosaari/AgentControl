import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from './fsutil.js';

export const STATUSES = ['inbox', 'refining', 'ready', 'running', 'needs_input', 'review', 'done', 'archive'];
export const PRIORITIES = ['low', 'normal', 'high'];

/**
 * Moves a person may make by hand. The rest happen by themselves (refiner, runner, publisher) and
 * go through the store directly: a hand-made jump such as inbox -> running would skip the plan,
 * the worktree or the review and leave the card in a state nothing is watching.
 */
export const MANUAL_MOVES = {
  inbox: ['archive'],
  refining: ['inbox', 'archive'],
  ready: ['refining', 'archive'],
  running: [],                       // use Stop
  needs_input: ['archive'],
  review: ['done', 'archive'],
  done: ['review', 'archive'],
  archive: ['inbox', 'done'],
};
export const canMove = (from, to) => from === to || (MANUAL_MOVES[from] ?? []).includes(to);

const ID_RE = /^c-[a-z0-9]+$/;

/**
 * What a card waits for in the card it depends on (`after`): `done` = that card's implementation is finished,
 * `planned` = its plan is approved (it has left refining), so this one can be designed against it.
 */
export const AFTER_KINDS = ['done', 'planned'];
const MET = {
  done: new Set(['done', 'archive']),
  planned: new Set(['ready', 'running', 'needs_input', 'review', 'done', 'archive']),
};

/** What kind of card it is: `task` changes code; `research` only studies (code, documents, the web) and reports. */
export const CARD_KINDS = ['task', 'research'];

// A commit, branch or tag as a person names it: no spaces, nothing that reads as an option or a range.
const REF_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/**
 * The old versions a UI comparison runs the new one against, as { repo: ref } (a commit, branch or tag per
 * repository), or null when there are none. Takes an object or the text "repo=ref, repo2=ref2".
 */
export function parseCompareWith(value) {
  if (value == null || value === '') return null;
  let entries;
  if (typeof value === 'string') {
    entries = value.split(',').map((s) => s.trim()).filter(Boolean).map((pair) => {
      const at = pair.indexOf('=');
      if (at < 1) throw new ValidationError(`compareWith: write each old version as repo=ref (got "${pair}")`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    });
  } else if (typeof value === 'object' && !Array.isArray(value)) {
    entries = Object.entries(value);
  } else {
    throw new ValidationError('compareWith must be an object { repo: ref } or the text "repo=ref, ..."');
  }
  const out = {};
  for (const [repo, ref] of entries) {
    const name = str(repo);
    const r = str(ref);
    if (!name) throw new ValidationError('compareWith: every old version needs a repository name');
    if (!REF_RE.test(r)) throw new ValidationError(`compareWith: "${r}" is not a commit, branch or tag name (${name})`);
    out[name] = r;
  }
  return Object.keys(out).length ? out : null;
}

/** A UI comparison: a research card with old versions to compare the new one against. */
export const isCompare = (card) => card?.kind === 'research' && Boolean(card.compareWith && Object.keys(card.compareWith).length);

/** What a UI comparison covers: the web app in a browser, the Android app on the emulators, or both (the default). */
export const COMPARE_PLATFORMS = ['web', 'android'];

/** The platforms a person chose, as a list in COMPARE_PLATFORMS order, or null for the default (both). */
export function parsePlatforms(value) {
  if (value == null || value === '') return null;
  const list = (Array.isArray(value) ? value : String(value).split(',')).map((p) => str(p).toLowerCase()).filter(Boolean);
  const bad = list.find((p) => !COMPARE_PLATFORMS.includes(p));
  if (bad) throw new ValidationError(`comparePlatforms: "${bad}" is not one of ${COMPARE_PLATFORMS.join(', ')}`);
  if (!list.length) throw new ValidationError('comparePlatforms: choose at least one platform');
  const chosen = COMPARE_PLATFORMS.filter((p) => list.includes(p));
  return chosen.length === COMPARE_PLATFORMS.length ? null : chosen;
}

/** The platforms a UI comparison covers (both unless it chose one); none for other cards. */
export const comparePlatforms = (card) => (isCompare(card) ? card.comparePlatforms ?? COMPARE_PLATFORMS : []);

/** Whether a research card also does runtime testing (builds and runs the apps in its own environment): true or false. */
export function parseRuntime(value) {
  if (value == null || value === false || value === 'false' || value === '') return false;
  if (value === true || value === 'true') return true;
  throw new ValidationError('runtime must be true or false');
}

function checkRuntime(card) {
  if (!card.runtime) return;
  if (card.kind !== 'research') throw new ValidationError('Runtime testing (runtime) is for research cards only; an implementation agent runs the apps anyway');
  if (isCompare(card)) throw new ValidationError('A UI comparison runs the apps already; runtime testing is for plain research cards');
}

function checkCompare(card) {
  if (card.comparePlatforms && !card.compareWith) throw new ValidationError('comparePlatforms is for UI comparison cards only');
  if (!card.compareWith) return;
  if (card.kind !== 'research') throw new ValidationError('Old versions (compareWith) are for UI comparison cards only, which are research cards');
  const stray = Object.keys(card.compareWith).filter((r) => !card.repos.includes(r));
  if (stray.length) throw new ValidationError(`compareWith: ${stray.join(', ')} is not one of the card's repositories`);
}

/**
 * A card's dependencies as [{ id, kind }]. Cards written before a card could have several kept one in
 * `after` / `afterKind`; those read as a list of one.
 */
export function depsOf(card) {
  if (Array.isArray(card?.deps)) return card.deps;
  return card?.after ? [{ id: card.after, kind: card.afterKind ?? 'done' }] : [];
}

/** Every dependency of `card` that is not met yet, as [{ dep, kind }] in the card's order. A deleted card is nothing to wait for. */
export function unmetDependencies(card, cards) {
  return depsOf(card).flatMap(({ id, kind }) => {
    const dep = cards.find((c) => c.id === id);
    return dep && !MET[kind ?? 'done'].has(dep.status) ? [{ dep, kind: kind ?? 'done' }] : [];
  });
}

/** The first card that `card` still waits for, or null when its dependencies are met (or it has none). */
export function unmetDependency(card, cards) {
  return unmetDependencies(card, cards)[0]?.dep ?? null;
}

/** Whether `card` waits for the card `id` (either kind). */
export const dependsOn = (card, id) => depsOf(card).some((d) => d.id === id);

export class ValidationError extends Error {}
/** The card's work and the base branch changed the same lines; `files` are the files in conflict. The agent can resolve it. */
export class MergeConflictError extends ValidationError {
  constructor(message, files = []) { super(message); this.files = files; }
}
export class NotFoundError extends Error {}
/** A step the person must confirm first (e.g. refining a card whose dependency is not met); `details` says why. */
export class ConfirmationError extends Error {
  constructor(message, details = {}) { super(message); this.details = details; }
}

const STATUS_LABEL = {
  inbox: 'Inbox', refining: 'Refining', ready: 'Ready', running: 'Running', needs_input: 'Needs input', review: 'Review', done: 'Done', archive: 'Archive',
};

/** Where a card's base branch can still change: its worktrees are made from it when the work starts. */
const BASE_EDITABLE = new Set(['inbox', 'refining', 'ready', 'needs_input', 'archive']);

/**
 * `log(kind, text, extra)`: the event journal (new cards and every column change); a no-op by default.
 * `checkBase(card)`: throws when the card's `baseBranch` is not in each of its repositories; called when either changes.
 */
export function createCardStore(dataDir, { log = () => {}, checkBase = async () => {} } = {}) {
  const cardsDir = join(dataDir, 'cards');
  const cardFile = (id) => join(cardsDir, id, 'card.json');

  // The runner and the page ask for every card several times a second. A card file is only parsed again when its
  // size or modification time changed; callers get a copy, since they edit what they read.
  // The modification time alone cannot tell two quick writes apart (Windows stamps files only every ~15 ms), and a
  // change such as inbox -> ready keeps the size, so every write of this store also drops the cached card, and a read
  // that overlapped a write is not cached.
  const cache = new Map(); // id -> { sig, card }
  const writes = new Map(); // id -> how many times this store has written the card

  async function write(card) {
    writes.set(card.id, (writes.get(card.id) ?? 0) + 1);
    cache.delete(card.id);
    await writeJsonAtomic(cardFile(card.id), card);
    cache.delete(card.id);
  }

  async function get(id) {
    if (!ID_RE.test(id)) throw new NotFoundError(`Card ${id} not found`);
    try {
      const seen = writes.get(id);
      const s = await stat(cardFile(id));
      const sig = `${s.mtimeMs}|${s.size}`;
      let hit = cache.get(id);
      if (hit?.sig !== sig) {
        hit = { sig, card: normalize(JSON.parse(await readFile(cardFile(id), 'utf8'))) };
        if (writes.get(id) === seen) cache.set(id, hit);
      }
      return structuredClone(hit.card);
    } catch (e) {
      cache.delete(id);
      if (e.code === 'ENOENT') throw new NotFoundError(`Card ${id} not found`);
      throw e;
    }
  }

  async function list() {
    let ids;
    try {
      ids = await readdir(cardsDir);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const cards = [];
    for (const id of ids.filter((i) => ID_RE.test(i))) {
      try {
        cards.push(await get(id));
      } catch (e) {
        if (!(e instanceof NotFoundError)) console.error(`Skipping unreadable card ${id}:`, e.message);
      }
    }
    return cards.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async function create(input) {
    const title = str(input.title);
    const brief = str(input.brief);
    if (!title) throw new ValidationError('title is required');
    const priority = input.priority ?? 'normal';
    if (!PRIORITIES.includes(priority)) throw new ValidationError(`priority must be one of ${PRIORITIES.join(', ')}`);
    const repos = strList(input.repos);
    const deps = parseDeps(input);
    for (const d of deps) await get(d.id).catch(() => { throw new ValidationError(`deps: card ${d.id} not found`); });
    const kind = input.kind ?? 'task';
    if (!CARD_KINDS.includes(kind)) throw new ValidationError(`kind must be one of ${CARD_KINDS.join(', ')}`);
    const compareWith = parseCompareWith(input.compareWith);
    const platforms = parsePlatforms(input.comparePlatforms);
    const workItem = parseWorkItem(input.workItem);
    const runtime = parseRuntime(input.runtime);
    const integration = parseIntegration(input.integration, repos);
    if (integration && kind !== 'task') throw new ValidationError('An integration combines finished work into a branch: it is a task card');
    for (const c of integration?.cards ?? []) await get(c.id).catch(() => { throw new ValidationError(`integration: card ${c.id} not found`); });
    const now = new Date().toISOString();
    const card = {
      id: `c-${Date.now().toString(36)}${randomBytes(3).toString('hex')}`,
      title,
      brief,
      repos,
      priority,
      kind,
      deps,
      model: str(input.model) || null,
      effort: str(input.effort) || null,
      // The branch the work forks from and goes back into (pull request target); null = the project's, else the repository's default.
      baseBranch: normalizeBranch(input.baseBranch),
      project: str(input.project) || null, // set on a project's planning card: the project dialog stands in for refinement
      ...(compareWith ? { compareWith } : {}), // a UI comparison's old versions, { repo: ref }
      ...(platforms ? { comparePlatforms: platforms } : {}), // and what it covers, when not both web and Android
      ...(runtime ? { runtime } : {}), // a research card that also builds and runs the apps in its own environment
      ...(workItem ? { workItem } : {}), // the Azure Boards work item the card was taken from
      ...(integration ? { integration } : {}), // other cards' branches it merges and tests together (see integration.js)
      status: 'inbox',
      createdAt: now,
      updatedAt: now,
    };
    checkCompare(card);
    checkRuntime(card);
    if (card.baseBranch) await checkBase(card);
    await write(card);
    const what = isCompare(card) ? 'UI-vertailukortti' : kind === 'research' ? 'selvityskortti' : 'kortti';
    log('card', `Uusi ${what}: ${card.title}${repos.length ? ` (${repos.join(', ')})` : ''}`, { card: card.id });
    return card;
  }

  async function update(id, patch) {
    const card = await get(id);
    const from = card.status;
    if ('status' in patch) {
      if (!STATUSES.includes(patch.status)) throw new ValidationError(`status must be one of ${STATUSES.join(', ')}`);
      card.status = patch.status;
    }
    if ('title' in patch) {
      card.title = str(patch.title);
      if (!card.title) throw new ValidationError('title is required');
    }
    if ('brief' in patch) card.brief = str(patch.brief);
    if ('model' in patch) card.model = str(patch.model) || null;
    if ('effort' in patch) card.effort = str(patch.effort) || null;
    if ('repos' in patch) card.repos = strList(patch.repos);
    if ('baseBranch' in patch) {
      const baseBranch = normalizeBranch(patch.baseBranch);
      if (baseBranch !== (card.baseBranch ?? null) && !BASE_EDITABLE.has(from)) {
        throw new ValidationError(`The work has already started from ${card.baseBranch ?? 'the default branch'}; the base branch cannot change in ${STATUS_LABEL[from]}`);
      }
      card.baseBranch = baseBranch;
    }
    if (card.baseBranch && ('baseBranch' in patch || 'repos' in patch)) await checkBase(card);
    if ('priority' in patch) {
      if (!PRIORITIES.includes(patch.priority)) throw new ValidationError(`priority must be one of ${PRIORITIES.join(', ')}`);
      card.priority = patch.priority;
    }
    if ('kind' in patch) {
      if (!CARD_KINDS.includes(patch.kind)) throw new ValidationError(`kind must be one of ${CARD_KINDS.join(', ')}`);
      if (patch.kind !== card.kind && !['inbox', 'refining', 'archive'].includes(from)) throw new ValidationError(`A card's kind cannot change in ${STATUS_LABEL[from]}`);
      if (patch.kind !== 'task' && card.integration) throw new ValidationError('An integration card is a task card');
      card.kind = patch.kind;
      if (card.kind !== 'research' && !('runtime' in patch)) delete card.runtime; // runtime testing goes with the research kind
    }
    if ('runtime' in patch) {
      const next = parseRuntime(patch.runtime);
      if (next !== Boolean(card.runtime) && !BASE_EDITABLE.has(from)) {
        throw new ValidationError(`The research has already started; runtime testing can change only while it is stopped or waiting (now ${STATUS_LABEL[from]})`);
      }
      if (next) card.runtime = true;
      else delete card.runtime;
    }
    if ('compareWith' in patch) {
      const next = parseCompareWith(patch.compareWith);
      if (JSON.stringify(next) !== JSON.stringify(card.compareWith ?? null) && !BASE_EDITABLE.has(from)) {
        throw new ValidationError(`The comparison has already started; its old versions cannot change in ${STATUS_LABEL[from]}`);
      }
      if (next) card.compareWith = next;
      else delete card.compareWith;
    }
    if ('comparePlatforms' in patch) {
      const next = parsePlatforms(patch.comparePlatforms);
      if (JSON.stringify(next) !== JSON.stringify(card.comparePlatforms ?? null) && !BASE_EDITABLE.has(from)) {
        throw new ValidationError(`The comparison is running; what it covers can change only while it is stopped or waiting (now ${STATUS_LABEL[from]})`);
      }
      if (next) card.comparePlatforms = next;
      else delete card.comparePlatforms;
    }
    if ('compareWith' in patch || 'comparePlatforms' in patch || 'repos' in patch || 'kind' in patch) checkCompare(card);
    if ('runtime' in patch || 'kind' in patch || 'compareWith' in patch) checkRuntime(card);
    if ('deps' in patch || 'after' in patch || 'afterKind' in patch) {
      let deps;
      if ('deps' in patch || 'after' in patch) deps = parseDeps(patch);
      else { // `afterKind` alone: the old one-dependency API changing the kind of what the card waits for
        if (!AFTER_KINDS.includes(patch.afterKind)) throw new ValidationError(`afterKind must be one of ${AFTER_KINDS.join(', ')}`);
        deps = card.deps.map((d) => ({ ...d, kind: patch.afterKind }));
      }
      // Walk every chain from the new dependencies: reaching this card again would be a cycle nothing can start.
      const seen = new Set();
      const walk = async (at) => {
        if (at === id) throw new ValidationError('deps: that dependency would make a cycle');
        if (seen.has(at)) return;
        seen.add(at);
        if (seen.size > 5000) throw new ValidationError('deps: the dependency chain is too long');
        const dep = await get(at).catch(() => { throw new ValidationError(`deps: card ${at} not found`); });
        for (const d of dep.deps) await walk(d.id);
      };
      for (const d of deps) await walk(d.id);
      card.deps = deps;
    }
    card.updatedAt = new Date().toISOString();
    await write(card);
    if (card.status !== from) log('card', `${card.title}: ${STATUS_LABEL[from]} → ${STATUS_LABEL[card.status]}`, { card: id });
    return card;
  }

  const dir = (id) => join(cardsDir, id);

  return { get, list, create, update, dir };
}

/** A card as the code expects it: `kind` and `deps` always there, the old single-dependency fields folded into `deps`. */
function normalize(card) {
  card.deps = depsOf(card);
  delete card.after;
  delete card.afterKind;
  card.kind ??= 'task';
  return card;
}

/**
 * The dependencies a request asks for: `deps` (a list of { id, kind } or plain ids), or the old single
 * `after` + `afterKind`. Duplicates are merged, keeping the first kind given.
 */
function parseDeps(input) {
  let list;
  if (input.deps != null) {
    if (!Array.isArray(input.deps)) throw new ValidationError('deps must be an array of { id, kind }');
    list = input.deps.map((d) => (typeof d === 'string' ? { id: d } : d ?? {}));
  } else {
    list = input.after ? [{ id: input.after, kind: input.afterKind }] : [];
  }
  const out = [];
  for (const d of list) {
    const id = str(d.id);
    if (!id) throw new ValidationError('deps: every dependency needs a card id');
    const kind = d.kind ?? 'done';
    if (!AFTER_KINDS.includes(kind)) throw new ValidationError(`deps: kind must be one of ${AFTER_KINDS.join(', ')}`);
    if (!out.some((x) => x.id === id)) out.push({ id, kind });
  }
  return out;
}

/**
 * The Azure Boards work item a card is made from: { org, project, id, type, url }, `org` being the organization's
 * address (https://dev.azure.com/x). Null when none.
 */
function parseWorkItem(value) {
  if (value == null) return null;
  const id = Number(value.id);
  const org = str(value.org).replace(/\/+$/, '');
  const url = str(value.url);
  if (!Number.isInteger(id) || id < 1) throw new ValidationError('workItem.id must be a work item number');
  if (!/^https?:\/\/[^\s/]+(\/[^\s/]+)?$/.test(org)) throw new ValidationError('workItem.org must be the address of an Azure DevOps organization');
  if (url && !url.startsWith(`${org}/`)) throw new ValidationError('workItem.url must be an address in its organization');
  return { org, project: str(value.project), id, type: str(value.type), url: url || null };
}

/**
 * What an integration card merges: { cards: [{ id, title }], repos: { repo: { base, merges: [{ card, title, branch }] } } },
 * `base` being the branch the source cards forked from (the integration forks from it too). Null when none.
 */
function parseIntegration(value, repos) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('integration must be an object');
  const cards = (Array.isArray(value.cards) ? value.cards : []).map((c) => ({ id: str(c?.id), title: str(c?.title) }));
  if (cards.length < 2 || cards.some((c) => !ID_RE.test(c.id))) throw new ValidationError('integration.cards: at least two cards, each { id, title }');
  const out = {};
  for (const [repo, r] of Object.entries(value.repos && typeof value.repos === 'object' ? value.repos : {})) {
    if (!repos.includes(repo)) throw new ValidationError(`integration.repos: ${repo} is not one of the card's repositories`);
    const base = normalizeBranch(r?.base);
    if (!base) throw new ValidationError(`integration.repos.${repo}.base: the branch the work forked from is required`);
    const merges = (Array.isArray(r?.merges) ? r.merges : []).map((m) => {
      const branch = normalizeBranch(m?.branch);
      if (!branch) throw new ValidationError(`integration.repos.${repo}: every merge needs a branch`);
      if (!cards.some((c) => c.id === str(m?.card))) throw new ValidationError(`integration.repos.${repo}: ${branch} is not from one of integration.cards`);
      return { card: str(m.card), title: str(m.title), branch };
    });
    if (!merges.length) throw new ValidationError(`integration.repos.${repo}: nothing to merge`);
    out[repo] = { base, merges };
  }
  if (!Object.keys(out).length) throw new ValidationError('integration.repos: nothing to merge');
  return { cards, repos: out };
}

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * A branch name as a person writes it (features/x, origin/features/x, refs/heads/features/x) as the plain name,
 * or null when empty. Throws a ValidationError for anything git would not take as a branch name.
 */
export function normalizeBranch(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new ValidationError('baseBranch must be a branch name, e.g. features/maui-dev');
  const name = value.trim().replace(/^refs\/heads\//, '').replace(/^(refs\/remotes\/)?origin\//, '');
  if (!name) return null;
  if (name.length > 200 || name === 'HEAD' || /^[-/.]|[/.]$|\.\.|\/\/|@\{|\.lock(\/|$)|\/\.|[\s~^:?*[\\\x00-\x1f\x7f]/.test(name)) {
    throw new ValidationError(`"${value}" is not a valid branch name`);
  }
  return name;
}

/** What a card's branch name starts with when its project chose nothing (see `parseBranchPrefix`). */
export const DEFAULT_BRANCH_PREFIX = 'ac/';

/**
 * A project's branch prefix: its cards' branches are named `<prefix><card id>-<slug>`, e.g. feature/ or ac/.
 * undefined = not given; empty or null = back to DEFAULT_BRANCH_PREFIX. The prefix with a card's name after it must
 * be a valid branch name, and it may not start with origin/ or refs/, which would read as another ref.
 */
export function parseBranchPrefix(v) {
  if (v === undefined) return undefined;
  if (v !== null && typeof v !== 'string') throw new ValidationError('branchPrefix must be a string, e.g. feature/');
  const s = (v ?? '').trim();
  if (!s) return null;
  const probe = `${s}c-x`;
  let ok = s.length <= 50 && !/^(origin|refs)\//.test(s);
  try { ok &&= normalizeBranch(probe) === probe; } catch { ok = false; }
  if (!ok) throw new ValidationError(`"${s}" cannot start a branch name (use e.g. feature/ or ac/: letters, digits, "-", "_", "." and "/", at most 50 characters)`);
  return s;
}

function strList(v) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new ValidationError('repos must be an array of strings');
  return v.map(str).filter(Boolean);
}
