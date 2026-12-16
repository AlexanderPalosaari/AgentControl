import { ValidationError, depsOf, normalizeBranch } from './cards.js';
import { git, mergeTree } from './git.js';

/** At most this many cards in one integration: past that the forecast and the agent's task get unwieldy. */
export const MAX_INTEGRATION_CARDS = 12;
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

/**
 * Integration cards: the finished work of several cards in review, merged into one branch per repository and tested
 * together, e.g. tickets that touch the same code. The cards' own branches are never changed; the integration card
 * gets a branch of its own, which can then be accepted or published like any card's.
 *
 * This module chooses what can be combined, puts the merges in order (a card after the cards it depends on) and
 * writes the card, including what git can foresee before anything is merged: which merge will conflict, in which
 * files, and which files several cards change. The runner does the merges when the card's agent starts (runs.js
 * `integrate`), so the agent only resolves conflicts, merges the rest and tests the whole.
 */
export function createIntegrations({ store, runner, repos, log = () => {} }) {
  const repoPath = (name) => { try { return repos.path(name); } catch { return null; } };

  /**
   * The cards whose work can go into an integration: in review, finished, with a branch that has commits of its own
   * in at least one repository. [{ id, title, priority, project, repos: [{ repo, branch, base, sha, commits }] }]
   */
  async function candidates() {
    const out = [];
    for (const c of await store.list()) {
      if (c.status !== 'review' || c.kind === 'research') continue;
      const run = await runner.run(c.id).catch(() => null);
      if (run?.state !== 'finished') continue;
      const branches = [];
      for (const wt of run.worktrees ?? []) {
        const path = repoPath(wt.repo);
        if (!path) continue;
        const sha = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}^{commit}`], path).catch(() => null);
        if (!sha) continue; // the branch is gone (accepted or removed by hand)
        const commits = await git(['rev-list', '--count', `${wt.base}..${sha}`], path).then(Number, () => 0);
        if (commits > 0) branches.push({ repo: wt.repo, branch: wt.branch, base: wt.base, sha, commits });
      }
      if (branches.length) out.push({ id: c.id, title: c.title, priority: c.priority, project: c.project ?? null, integration: Boolean(c.integration), repos: branches });
    }
    return out;
  }

  /** The chosen cards in merge order: a card after the chosen cards it depends on, otherwise oldest first. */
  function order(chosen) {
    const ids = new Set(chosen.map((c) => c.id));
    const after = new Map(chosen.map((c) => [c.id, depsOf(c.card).map((d) => d.id).filter((d) => ids.has(d))]));
    const out = [];
    const done = new Set();
    while (out.length < chosen.length) {
      const next = chosen.find((c) => !done.has(c.id) && after.get(c.id).every((d) => done.has(d)))
        ?? chosen.find((c) => !done.has(c.id)); // a cycle cannot be saved by a card store, but never loop on one
      done.add(next.id);
      out.push(next);
    }
    return out;
  }

  /**
   * Merges the repository's branches one after another on top of its base, in git's object store only (see
   * mergeTree): which merge stops on conflicts and in which files, and which files more than one card changes.
   */
  async function foresee(repo, plan) {
    const path = repoPath(repo);
    let at = await git(['rev-parse', `${plan.base}^{commit}`], path);
    const touched = new Map(); // file -> titles of the cards that change it
    const steps = [];
    let approximate = false;
    for (const m of plan.merges) {
      const tip = await git(['rev-parse', `refs/heads/${m.branch}^{commit}`], path);
      const fork = await git(['merge-base', plan.base, tip], path).catch(() => null);
      const files = fork ? (await git(['diff', '--name-only', fork, tip], path)).split('\n').filter(Boolean) : [];
      for (const f of files) touched.set(f, [...(touched.get(f) ?? []), m.title]);
      const res = await mergeTree(path, at, tip);
      steps.push({ card: m.card, title: m.title, branch: m.branch, files: files.length, conflicts: res.conflicts, approximate });
      if (res.conflicts.length) approximate = true; // later merges are tried against a tree with conflict markers
      if (res.tree) at = await git(['commit-tree', res.tree, '-p', at, '-p', tip, '-m', 'AgentControl: integration forecast'], path);
    }
    const overlaps = [...touched].filter(([, who]) => who.length > 1).map(([file, cards]) => ({ file, cards }));
    return { steps, overlaps };
  }

  /**
   * What an integration of the cards `ids` would do: { cards: [{ id, title }] in merge order, repos: { repo: { base,
   * merges: [{ card, title, branch }] } }, forecast: { repo: { steps, overlaps } } }. Nothing is changed.
   */
  async function preview(ids) {
    if (!Array.isArray(ids) || new Set(ids).size < 2) throw new ValidationError('Valitse vähintään kaksi korttia yhdistettäväksi');
    if (new Set(ids).size > MAX_INTEGRATION_CARDS) throw new ValidationError(`Yhteen integraatioon mahtuu enintään ${MAX_INTEGRATION_CARDS} korttia`);
    const all = await candidates();
    const cards = await store.list();
    const chosen = [...new Set(ids)].map((id) => {
      const c = all.find((x) => x.id === id);
      if (!c) throw new ValidationError(`Kortti ${cards.find((x) => x.id === id)?.title ?? id} ei käy integraatioon: sen pitää olla Review-sarakkeessa valmiina, ja sen haarassa on oltava omia committeja`);
      return { ...c, card: cards.find((x) => x.id === id) };
    }).sort((x, y) => x.card.createdAt.localeCompare(y.card.createdAt)); // oldest first, whatever order they were picked in
    const ordered = order(chosen);
    const plan = {};
    for (const c of ordered) {
      for (const b of c.repos) {
        const r = (plan[b.repo] ??= { base: b.base, merges: [] });
        if (r.base !== b.base) throw new ValidationError(`${b.repo}: kortit on tehty eri pohjahaaroista (${r.base} ja ${b.base}), joten niitä ei voi yhdistää yhdeksi haaraksi`);
        r.merges.push({ card: c.id, title: c.title, branch: b.branch });
      }
    }
    const forecast = {};
    for (const [repo, r] of Object.entries(plan)) forecast[repo] = await foresee(repo, r);
    return { cards: ordered.map((c) => ({ id: c.id, title: c.title })), repos: plan, forecast, priority: ordered.map((c) => c.priority).sort((a, b) => PRIORITY_RANK[a] - PRIORITY_RANK[b])[0] ?? 'normal' };
  }

  /**
   * Makes the integration card. `start`: straight to Ready (the dispatcher starts it as usual), since the merge plan
   * is the plan; otherwise it waits in the Inbox and can be refined like any card. `note`: the person's own words for
   * the agent (what to test, what to watch), added to the brief.
   */
  async function create({ cards: ids, title = '', note = '', start = false } = {}) {
    const plan = await preview(ids);
    const name = String(title ?? '').trim() || `Integraatio: ${plan.cards.map((c) => c.title).join(' + ')}`.slice(0, 200);
    const card = await store.create({
      title: name,
      brief: integrationBrief(plan, String(note ?? '').trim()),
      repos: Object.keys(plan.repos),
      priority: plan.priority,
      kind: 'task',
      integration: {
        cards: plan.cards,
        repos: Object.fromEntries(Object.entries(plan.repos).map(([repo, r]) => [repo, { base: normalizeBranch(r.base), merges: r.merges }])),
      },
    });
    const conflicts = Object.values(plan.forecast).flatMap((f) => f.steps).filter((s) => s.conflicts.length).length;
    log('card', `Integraatiokortti: ${card.title} (${plan.cards.length} korttia${conflicts ? `, ennuste: ${conflicts} ristiriitaista yhdistämistä` : ', ennuste: yhdistyvät siististi'})`, { card: card.id });
    if (!start) return { card, plan };
    return { card: await store.update(card.id, { status: 'ready' }), plan };
  }

  return { candidates, preview, create };
}

/** The integration card's brief, for the person and the refiner: what is merged in which order, and the forecast. */
export function integrationBrief(plan, note = '') {
  const lines = ['Yhdistää alla olevien korttien valmiit työt yhdeksi haaraksi kuhunkin repoon ja testaa ne yhdessä. Korttien omiin haaroihin ei kosketa.', '', '## Yhdistettävät haarat (tässä järjestyksessä)'];
  for (const [repo, r] of Object.entries(plan.repos)) {
    lines.push('', `${repo} (pohja ${r.base}):`);
    r.merges.forEach((m, i) => {
      const step = plan.forecast?.[repo]?.steps?.find((s) => s.card === m.card);
      lines.push(`${i + 1}. ${m.branch}: ${m.title} (kortti ${m.card}${step ? `, ${step.files} tiedostoa` : ''})`);
    });
  }
  const conflicts = Object.entries(plan.forecast ?? {}).flatMap(([repo, f]) => f.steps.filter((s) => s.conflicts.length).map((s) => ({ repo, ...s })));
  const overlaps = Object.entries(plan.forecast ?? {}).flatMap(([repo, f]) => f.overlaps.map((o) => ({ repo, ...o })));
  lines.push('', '## Ennuste (git merge-tree, ennen kuin mitään yhdistetään)');
  if (!conflicts.length) lines.push('- Kaikki haarat yhdistyvät ilman ristiriitoja.');
  for (const c of conflicts) lines.push(`- ${c.repo}: "${c.title}" menee ristiriitaan tiedostoissa ${c.conflicts.join(', ')}${c.approximate ? ' (arvio: aiempi yhdistäminen oli jo ristiriidassa)' : ''}`);
  if (overlaps.length) {
    lines.push('- Samoja tiedostoja muuttaa useampi kortti. Tarkista nämä yhdessä, vaikka git yhdistäisi ne siististi:');
    for (const o of overlaps.slice(0, 30)) lines.push(`  - ${o.repo}: ${o.file} (${o.cards.join(', ')})`);
    if (overlaps.length > 30) lines.push(`  - … ja ${overlaps.length - 30} muuta`);
  }
  if (note) lines.push('', '## Lisäohjeet', note);
  lines.push('', 'AgentControl tekee yhdistämiset, kun agentti käynnistyy. Agentti ratkaisee konfliktit niin, että kummankin kortin tarkoitus säilyy, yhdistää loput haarat, ajaa kaikkien reposien buildit ja testit ja kirjaa raporttiin jokaisen konfliktin ja sen ratkaisun.');
  return lines.join('\n');
}
