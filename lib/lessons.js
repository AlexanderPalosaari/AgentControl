import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotFoundError, ValidationError } from './cards.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { usageFromResult } from './usage.js';

export const LESSONS_SCHEMA = {
  type: 'object',
  properties: {
    lessons: {
      type: 'array',
      description: 'At most 5, the most valuable first. Empty when nothing recurs.',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The instruction for future agents of this project: Finnish, imperative, 1-3 sentences, concrete (files, commands, conventions)' },
          why: { type: 'string', description: 'Finnish, one or two sentences: what in the evidence shows it' },
          cards: { type: 'array', items: { type: 'string' }, description: 'Ids of the cards whose evidence supports it' },
        },
        required: ['text', 'why', 'cards'],
      },
    },
  },
  required: ['lessons'],
};

const SYSTEM_PROMPT = [
  'You help the coding agents of one software project learn from their own history. You get evidence from the project\'s recent cards (tasks an agent implemented): what the automatic code review found in the agent\'s work, what the person corrected or decided by hand, and what human reviewers commented on the pull requests.',
  'Find what RECURS: mistakes or omissions that show up in more than one card, or a correction the person made that a future agent should know before it starts. Turn each into one short, concrete instruction for future agents of this project.',
  'Rules:',
  '- At most 5 lessons, the most valuable first. Fewer is fine, and none is right when nothing recurs.',
  '- Only what the evidence supports. One card is enough only for an explicit correction by the person; otherwise the pattern must show in two or more cards.',
  '- No generic advice any developer knows ("write tests", "handle errors"), unless the evidence shows a form of it specific to this project (which tests, which command, which file).',
  '- Do not repeat what the owner\'s notes or the accepted lessons already say, and never propose a rejected lesson again, reworded or not.',
  '- A finding the agent checked and rejected as a false positive (see the review outcome) is not a lesson.',
  '- Never put a password, token, key or other secret in a lesson, even when the evidence contains one.',
  '- Write the text and the reason in Finnish, as the owner\'s notes are.',
  'Your final reply must be the structured output and nothing else.',
].join('\n');

const MAX_CARDS = 30;       // newest cards with evidence in one pass
const MAX_PROMPT = 60_000;  // characters of evidence
const clip = (s, n) => { const t = String(s ?? '').replace(/\r\n/g, '\n').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Who wrote a reply the card's agent got (replies/N.md): the person, a pull request's reviewers, or AgentControl itself. */
export function replySource(text) {
  const t = String(text ?? '').trimStart();
  if (t.startsWith('An automatic code review')) return 'review';
  if (t.startsWith('Other work was merged')) return 'conflict';
  if (t.startsWith('People reviewed your pull request')) return 'pr';
  if (t.startsWith('You were waiting for a permission')) return 'mode';
  if (!t || /^Continue where you left off\.?$/.test(t.trim())) return 'empty';
  return 'person';
}

/** The findings of a review's fix request (replies/N.md written by the runner): "1. [medium] repo: file:line: summary". */
export function fixRequestFindings(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.match(/^\d+\. \[(\w+)\] (.+)$/)).filter(Boolean)
    .filter((m) => m[1] !== 'low').map((m) => `[${m[1]}] ${clip(m[2], 240)}`);
}

/** The part of a report that says which review findings the agent fixed and which it rejected, if it has one. */
function reviewOutcome(report) {
  const lines = String(report ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,3}\s.*(review|katselm|finding|löydö)/i.test(l));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return clip((end < 0 ? rest : rest.slice(0, end)).join('\n'), 1500);
}

/**
 * The project's learning loop. Every card's review findings, the person's corrections (replies to the agent,
 * free-text messages and answers against the recommendation while refining) and pull request comments are evidence;
 * a small tool-less Claude call turns what recurs into proposed lessons, which the person accepts or rejects in the
 * project window. Accepted lessons go to every agent of the project with the owner's notes (`contextFor`). It runs
 * on its own after `threshold` new cards with evidence (`auto`), or when the person asks.
 * State: data/lessons/<project>.json.
 */
export function createLessons({ dataDir, store, projects, runner, refiner = null, claude, model = 'sonnet', effort = null, ledger = null, log = () => {}, threshold = 5, auto = true }) {
  const file = (name) => join(dataDir, 'lessons', `${name}.json`);
  const running = new Set();
  const inFlight = new Set();

  async function load(name) {
    const s = await readJson(file(name), null);
    // A project first seen now: its history is learned from only when the person asks, never by itself in one go.
    return { since: new Date().toISOString(), learnedUntil: null, lastRunAt: null, error: null, lessons: [], ...s };
  }
  const save = (name, s) => writeJsonAtomic(file(name), s);

  async function project(name) {
    const p = (await projects.list()).find((x) => x.name === name);
    if (!p) throw new NotFoundError(`Project ${name} not found`);
    return p;
  }
  const reposOf = (p) => (p.workspace ? p.workspaceRepos.map((r) => r.name) : [p.name]);

  /** The project a card's agents belong to, as projectContext decides it: the one of its first repository. */
  function projectOfRepo(repo, list) {
    return list.find((p) => p.name === repo && !p.workspace) ?? list.find((p) => p.workspace && p.workspaceRepos.some((r) => r.name === repo)) ?? list.find((p) => p.name === repo) ?? null;
  }

  async function cardsOf(p) {
    const list = await projects.list();
    return (await store.list()).filter((c) => !c.project && c.repos.length && projectOfRepo(c.repos[0], list)?.name === p.name);
  }

  /** When a card's work last produced evidence (its agent's last turn), or null when it never ran. */
  const evidenceAt = (run) => (run ? run.finishedAt ?? run.updatedAt ?? null : null);
  const hasEvidence = (run) => Boolean(run?.finishedAt && ((run.review?.findings ?? []).some((f) => f.severity !== 'low') || (run.replies ?? 0) > 0));

  /** One card's evidence, or null when there is none. */
  async function evidenceOf(c) {
    const run = await runner.run(c.id).catch(() => null);
    if (!run) return null;
    const dir = store.dir(c.id);
    const latest = (run.review?.findings ?? []).filter((f) => f.severity !== 'low').slice(0, 12)
      .map((f) => `[${f.severity ?? 'unrated'}] ${f.repo ? `${f.repo}: ` : ''}${f.file}${f.line ? `:${f.line}` : ''}: ${clip(f.summary, 240)}`);
    let findings = [];   // what the first review found in the agent's work (sent back to it in a fix request)
    let remained = [];   // what the review after the fix round still found
    const corrections = [];
    const reviewers = [];
    for (let n = 1; n <= (run.replies ?? 0); n++) {
      const text = await readFile(join(dir, 'replies', `${n}.md`), 'utf8').catch(() => null);
      const source = replySource(text);
      if (source === 'review') findings = fixRequestFindings(text).slice(0, 12);
      else if (source === 'person') corrections.push(`Vastaus agentille: ${clip(text, 1200)}`);
      else if (source === 'pr') reviewers.push(clip(String(text).replace(/^People reviewed[^\n]*\n/, '').split(/\nAddress every thread\./)[0], 1500));
    }
    const refine = refiner ? await refiner.get(c.id).catch(() => null) : null;
    for (const h of refine?.history ?? []) {
      if (h.message) corrections.push(`Viesti tarkentajalle: ${clip(h.message, 800)}`);
      for (const [q, a] of Object.entries(h.answers ?? {})) {
        const question = h.questions?.find((x) => x.id === q);
        if (question?.recommended && a && a !== question.recommended) corrections.push(`Tarkentaja kysyi "${clip(question.text, 200)}", suositteli "${clip(question.recommended, 120)}", ihminen valitsi "${clip(a, 200)}"`);
      }
    }
    if (findings.length) remained = latest; else findings = latest;
    if (!findings.length && !corrections.length && !reviewers.length) return null;
    const outcome = run.review?.round ? reviewOutcome(await readFile(join(dir, 'report.md'), 'utf8').catch(() => '')) : '';
    return { id: c.id, title: c.title, at: evidenceAt(run), findings, outcome, remained, corrections, reviewers };
  }

  function evidenceText(e) {
    return [
      `### ${e.title} (${e.id})`,
      ...(e.findings.length ? ['Automaattisen katselmoinnin löydökset:', ...e.findings.map((f) => `- ${f}`)] : []),
      ...(e.outcome ? [`Agentin korjauskierroksen tulos:\n${e.outcome}`] : []),
      ...(e.remained.length ? ['Korjauskierroksen jälkeen katselmointi löysi vielä:', ...e.remained.map((f) => `- ${f}`)] : []),
      ...(e.corrections.length ? ['Ihmisen korjaukset ja päätökset:', ...e.corrections.map((x) => `- ${x}`)] : []),
      ...(e.reviewers.length ? ['PR-katselmoijien kommentit:', ...e.reviewers] : []),
    ].join('\n');
  }

  /** How many cards have produced evidence since the last pass (and since the project was first seen). */
  async function pendingCount(p, s) {
    const cutoff = [s.since, s.learnedUntil].filter(Boolean).sort().at(-1);
    let n = 0;
    for (const c of await cardsOf(p)) {
      const run = await runner.run(c.id).catch(() => null);
      const at = evidenceAt(run);
      if (hasEvidence(run) && at && (!cutoff || at > cutoff)) n++;
    }
    return n;
  }

  async function get(name) {
    const p = await project(name);
    const s = await load(name);
    return { project: name, state: running.has(name) ? 'running' : 'idle', error: s.error, lastRunAt: s.lastRunAt, pending: await pendingCount(p, s), threshold, auto, lessons: s.lessons };
  }

  /** Starts a pass in the background; the state says when it is done. */
  async function start(name, { reason = 'manual' } = {}) {
    const p = await project(name);
    if (running.has(name)) throw new ValidationError('Opitaan jo: odota, että edellinen kierros valmistuu');
    running.add(name);
    const task = learn(p, reason).catch((e) => console.error(`lessons ${name}:`, e.message)).finally(() => running.delete(name));
    inFlight.add(task);
    task.finally(() => inFlight.delete(task));
    return get(name);
  }

  async function learn(p, reason) {
    const name = p.name;
    let s = await load(name);
    try {
      const evidence = [];
      for (const c of (await cardsOf(p)).reverse()) { // newest first
        if (evidence.length >= MAX_CARDS) break;
        const e = await evidenceOf(c);
        if (e) evidence.push(e);
      }
      if (!evidence.length) throw new ValidationError('Projektin korteista ei ole vielä mitään opittavaa: katselmointilöydöksiä, korjauksiasi tai PR-kommentteja ei löytynyt.');
      let body = '';
      for (const e of evidence) {
        const t = evidenceText(e);
        if (body.length + t.length > MAX_PROMPT) break;
        body += `${t}\n\n`;
      }
      const env = await projects.envFor(reposOf(p)[0]).catch(() => null);
      const list = (state) => s.lessons.filter((l) => l.state === state).map((l) => `- ${l.text}`).join('\n') || '(ei yhtään)';
      const prompt = [
        `# Projekti ${name}`,
        `## Omistajan muistiinpanot agenteille\n${env?.notes || '(ei muistiinpanoja)'}`,
        `## Hyväksytyt opit (annetaan jo agenteille)\n${list('accepted')}`,
        `## Hylätyt ehdotukset (älä ehdota uudelleen)\n${[list('rejected'), list('retired')].filter((x) => x !== '(ei yhtään)').join('\n') || '(ei yhtään)'}`,
        `## Näyttö korteista (uusin ensin)\n\n${body}`,
      ].join('\n\n');
      const args = [
        '-p', '--output-format', 'stream-json', '--verbose',
        '--json-schema', JSON.stringify(LESSONS_SCHEMA),
        '--tools', '', '--no-session-persistence',
        '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands',
        '--system-prompt', SYSTEM_PROMPT,
      ];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      const result = await claude.run({ args, cwd: tmpdir(), prompt });
      ledger?.record('lessons', usageFromResult(result), { project: name });
      const out = result.structured_output;
      if (result.is_error || !Array.isArray(out?.lessons)) throw new Error(result.result || `claude returned no structured output (${result.subtype ?? 'unknown'})`);
      s = await load(name); // decisions made while it ran stay
      const known = new Set(s.lessons.map((l) => norm(l.text)));
      const ids = new Set(evidence.map((e) => e.id));
      const fresh = out.lessons.slice(0, 5).filter((l) => clip(l.text, 600) && !known.has(norm(l.text))).map((l) => ({
        id: `l-${Date.now().toString(36)}${randomBytes(3).toString('hex')}`,
        text: clip(l.text, 600), why: clip(l.why, 600),
        cards: (Array.isArray(l.cards) ? l.cards : []).filter((id) => ids.has(id)),
        state: 'proposed', proposedAt: new Date().toISOString(), decidedAt: null,
      }));
      s.lessons.push(...fresh);
      s.learnedUntil = evidence.map((e) => e.at).filter(Boolean).sort().at(-1) ?? s.learnedUntil;
      s.lastRunAt = new Date().toISOString();
      s.error = null;
      await save(name, s);
      log('project', fresh.length ? `${name}: ${fresh.length} uutta opittua käytäntöä ehdotettu ${evidence.length} kortin perusteella` : `${name}: korteista ei löytynyt uutta opittavaa (${evidence.length} korttia luettu)`, { project: name, ...(fresh.length ? { level: 'warn' } : {}) });
    } catch (e) {
      s = await load(name);
      s.error = e.message;
      s.lastRunAt = new Date().toISOString();
      if (reason === 'auto') s.learnedUntil = new Date().toISOString(); // an automatic pass that failed waits for new cards
      await save(name, s);
      log('project', `${name}: oppiminen epäonnistui: ${e.message}`, { project: name, level: e instanceof ValidationError ? undefined : 'error' });
    }
  }

  /** The person's decision on a lesson: accept (optionally with their own wording), reject, or retire an accepted one. */
  async function decide(name, { id, decision, text } = {}) {
    await project(name);
    if (!['accept', 'reject', 'retire'].includes(decision)) throw new ValidationError('decision must be accept, reject or retire');
    const s = await load(name);
    const l = s.lessons.find((x) => x.id === id);
    if (!l) throw new NotFoundError(`Lesson ${id} not found`);
    if (decision === 'retire' && l.state !== 'accepted') throw new ValidationError('Only an accepted lesson can be retired');
    if (decision === 'accept' && typeof text === 'string') {
      const t = clip(text, 600);
      if (!t) throw new ValidationError('The lesson cannot be empty');
      l.text = t;
    }
    l.state = decision === 'accept' ? 'accepted' : decision === 'reject' ? 'rejected' : 'retired';
    l.decidedAt = new Date().toISOString();
    await save(name, s);
    log('project', `${name}: opittu käytäntö ${decision === 'accept' ? 'hyväksytty' : decision === 'reject' ? 'hylätty' : 'poistettu käytöstä'}: ${clip(l.text, 120)}`, { project: name });
    return get(name);
  }

  /** The accepted lessons of the project whose repository is `repo`, as a section of an agent's task, or null. */
  async function contextFor(repo) {
    const p = projectOfRepo(repo, await projects.list());
    if (!p) return null;
    const accepted = (await load(p.name)).lessons.filter((l) => l.state === 'accepted');
    if (!accepted.length) return null;
    return `## Lessons learned in this project\n\nThe project's owner accepted these from earlier cards' reviews and corrections. Follow them.\n\n${accepted.map((l) => `- ${l.text}`).join('\n')}`;
  }

  /** Proposals waiting for the person, per project: [{ project, count, first }]. */
  async function proposals() {
    const out = [];
    for (const p of await projects.list()) {
      const s = await readJson(file(p.name), null);
      const waiting = (s?.lessons ?? []).filter((l) => l.state === 'proposed');
      if (waiting.length) out.push({ project: p.name, count: waiting.length, first: waiting[0].text });
    }
    return out;
  }

  /** Starts a pass for every project with `threshold` new cards of evidence since its last one. */
  async function tick() {
    if (!auto) return;
    for (const p of await projects.list()) {
      if (running.has(p.name)) continue;
      const s = await load(p.name);
      if (!(await readJson(file(p.name), null))) await save(p.name, s); // remember when the project was first seen
      if (await pendingCount(p, s) >= threshold) await start(p.name, { reason: 'auto' }).catch(() => {});
    }
  }

  return { get, start, decide, contextFor, proposals, tick, settled: async () => { while (inFlight.size) await Promise.all([...inFlight]); } };
}
