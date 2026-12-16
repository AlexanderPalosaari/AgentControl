import { existsSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfirmationError, MergeConflictError, ValidationError } from './cards.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { checkFork, git } from './git.js';
import { createRepos } from './repos.js';
import { parseRemote } from './azdo.js';

const MAX_DESCRIPTION = 3900; // Azure DevOps limits PR descriptions to 4000 characters
const OPEN_THREAD = new Set(['active', 'pending']); // a reviewer still waits on these
const MAX_COMMENT = 4000;
const MAX_REPLY = 3000;
/** The file the agent writes its answers to the reviewers' threads in (see prCommentsRequest). */
export const PR_REPLIES = 'pr-replies.json';

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const lastComment = (t) => t.comments.at(-1)?.id ?? null;

/**
 * The message that hands the reviewers' open threads to the card's agent: fix what is right, explain what is not,
 * and write one answer per thread for the person to post.
 */
export function prCommentsRequest(open) {
  const threads = open.map(({ repo, pr, thread: t }) => [
    `### ${repo} pull request #${pr}, thread ${t.id}${t.file ? ` — ${t.file}${t.line ? `:${t.line}` : ''}` : ' — the whole pull request'}`,
    ...t.comments.map((c) => `**${c.author || 'reviewer'}**${c.at ? ` (${c.at.slice(0, 16).replace('T', ' ')})` : ''}:\n${c.content}`),
  ].join('\n\n'));
  return [
    'People reviewed your pull request and left these open comment threads:',
    '',
    threads.join('\n\n'),
    '',
    'Address every thread. Where a comment is right, change the code; where you disagree, or it needs a decision you cannot make, do not change the code for it but explain why in your answer (or, for a real decision, ask in question.md and stop). Build and run the tests that cover what you changed, and commit on the same branch. Never push: the person does.',
    `Then write \`${PR_REPLIES}\` in the card folder: a JSON array with one object per thread, {"repo": "<repo>", "pr": <number>, "thread": <number>, "reply": "<the answer the reviewer reads: what you changed, or why not; in the language of the thread>", "fixed": <true when you changed the code for it>}.`,
    'Update commit-message.txt if it no longer describes the work, and write report.md last (keep its Verification section).',
  ].join('\n');
}

const defaultResolveRemote = async (worktreePath) => {
  const url = await git(['remote', 'get-url', 'origin'], worktreePath);
  const remote = parseRemote(url);
  if (!remote) throw new ValidationError(`origin is not an Azure DevOps repository: ${url.replace(/\/\/[^@/]+@/, '//')}`);
  return remote;
};

/**
 * Turns a finished card into pull requests (one per repo) and follows them until they are merged.
 * Pushing is the one outward-facing step, so it only ever happens when the person asks for it.
 */
export function createPublisher({ store, azdo, reposRoot, repos = createRepos({ reposRoot }), resolveRemote = defaultResolveRemote, pollMs = 30_000, log = () => {} }) {
  const locks = new Set();
  let lastPoll = 0;
  let timer = null;

  const prsFile = (id) => join(store.dir(id), 'prs.json');
  const load = (id) => readJson(prsFile(id), []);
  const target = (base) => base.replace(/^origin\//, '');

  async function describe(card, id) {
    const read = (name) => readFile(join(store.dir(id), name), 'utf8').catch(() => '');
    const [message, report] = await Promise.all([read('commit-message.txt'), read('report.md')]);
    const lines = message.trim().split('\n');
    const title = (lines[0] || card.title).slice(0, 200);
    const body = [lines.slice(1).join('\n').trim(), card.workItem && `Work item: #${card.workItem.id}`, report.trim() && `## Agent report\n\n${report.trim()}`, `_Created by AgentControl from card ${card.id}._`]
      .filter(Boolean).join('\n\n');
    return { title, description: body.length > MAX_DESCRIPTION ? `${body.slice(0, MAX_DESCRIPTION)}\n\n_(truncated)_` : body };
  }

  /** Whether the worktree's branch has commits its base lacks; one that cannot be read counts as work, so it is not dropped silently. */
  const hasWork = (wt, base = wt.base) => git(['rev-list', '--count', `${base}..HEAD`], wt.path).then((n) => Number(n) > 0, () => true);

  /**
   * Refuses, until the person confirms (`confirmed`), work whose branch may carry more than the card's own commits
   * (see checkFork), before anything leaves this machine or goes into a branch. `baseOf` is the branch the work goes
   * into; `fetch` first brings origin's side up to date.
   */
  async function confirmFork(worktrees, { confirmed = false, fetch = true, baseOf = (wt) => wt.base } = {}) {
    const problems = [];
    for (const wt of worktrees) {
      if (fetch) await git(['fetch', 'origin', '--quiet'], wt.path).catch(() => {}); // offline or no origin: as of the last fetch
      const found = await checkFork({ path: wt.path, base: baseOf(wt), forkSha: wt.forkSha });
      problems.push(...found.problems.map((p) => `${wt.repo}: ${p}`));
    }
    if (problems.length && !confirmed) {
      throw new ConfirmationError(`${problems.join('\n')}\n\nThe branch may carry other work than this card's. Go on anyway?`, { problems });
    }
  }

  /**
   * What publishing or accepting the card would do, per worktree: its branch, the branch the work goes into
   * (`target`), how many commits the target lacks (`commits`), how many are not on origin yet once a pull request
   * exists (`toPush`) and `problems` (see checkFork). Local refs only, so it is cheap enough for the card view.
   * Null unless the card is in review with worktrees.
   */
  async function preview(id) {
    const card = await store.get(id);
    if (card.status !== 'review') return null;
    const run = await readJson(join(store.dir(id), 'run.json'), null);
    if (!run?.worktrees?.length) return null;
    const prs = await load(id);
    return Promise.all(run.worktrees.map(async (wt) => {
      const where = { repo: wt.repo, branch: wt.branch, target: target(wt.base) };
      if (!existsSync(wt.path)) return { ...where, gone: true };
      const { commits, problems } = await checkFork(wt);
      const toPush = prs.some((p) => p.repo === wt.repo) ? await git(['rev-list', '--count', `origin/${wt.branch}..HEAD`], wt.path).then(Number, () => null) : null;
      return { ...where, commits, problems, toPush };
    }));
  }

  /**
   * Pushes each repo's branch and opens a pull request for it. Safe to repeat: finished repos are skipped.
   * A branch that may carry other work than the card's is published only once `confirmed`.
   */
  async function publish(id, { confirmed = false } = {}) {
    if (locks.has(id)) throw new ValidationError('A publish is already in progress for this card');
    locks.add(id);
    try {
      const card = await store.get(id);
      if (card.status !== 'review') throw new ValidationError(`Only cards in review can be published (this one is ${card.status})`);
      const run = await readJson(join(store.dir(id), 'run.json'), null);
      if (!run?.worktrees?.length) throw new ValidationError('This card has no worktrees to publish');
      const { title, description } = await describe(card, id);
      const prs = await load(id);
      const pending = [];
      for (const wt of run.worktrees.filter((w) => !prs.some((p) => p.repo === w.repo))) {
        if (await hasWork(wt)) pending.push(wt); // a repository the agent did not change gets no (empty) pull request
      }
      if (!pending.length && !prs.length) throw new ValidationError('The agent committed nothing in any repository: there is nothing to publish');
      await confirmFork(pending, { confirmed });
      for (const wt of pending) {
        const remote = await resolveRemote(wt.path);
        await git(['push', '--set-upstream', 'origin', wt.branch], wt.path, { timeoutMs: 180_000 });
        const refs = { source: wt.branch, target: target(wt.base) };
        // A card taken from Azure Boards links its work item, so the team sees the pull request on the ticket.
        const workItems = card.workItem && card.workItem.org.toLowerCase() === remote.baseUrl.toLowerCase() ? [card.workItem.id] : [];
        const pr = await azdo.findActivePr(remote, refs) ?? await azdo.createPr(remote, { ...refs, title, description, workItems });
        prs.push({ repo: wt.repo, branch: wt.branch, target: refs.target, remote, ...pr, createdAt: new Date().toISOString(), completedAt: null });
        await writeJsonAtomic(prsFile(id), prs); // after each repo, so a failure on the second one keeps the first
        log('pr', `Pull request luotu: ${card.title} (${wt.repo} #${pr.id})`, { card: id });
      }
      return prs;
    } finally {
      locks.delete(id);
    }
  }

  /**
   * Pushes what the card's branches gained since their pull requests were opened (review fixes, a resolved
   * conflict). Never forced: a branch that was rewritten, or that has new commits on origin, is refused and stays.
   */
  async function update(id, { confirmed = false } = {}) {
    if (locks.has(id)) throw new ValidationError('A merge or publish is already in progress for this card');
    locks.add(id);
    try {
      const card = await store.get(id);
      if (card.status !== 'review') throw new ValidationError(`Only cards in review can update their pull requests (this one is ${card.status})`);
      const run = await readJson(join(store.dir(id), 'run.json'), null);
      const prs = await load(id);
      const open = (run?.worktrees ?? []).filter((wt) => prs.some((p) => p.repo === wt.repo && p.state === 'active') && existsSync(wt.path));
      if (!open.length) throw new ValidationError('This card has no open pull request to update');
      await confirmFork(open, { confirmed });
      const pushed = [];
      for (const wt of open) {
        const ahead = await git(['rev-list', '--count', `origin/${wt.branch}..HEAD`], wt.path).then(Number, () => null);
        if (ahead === 0) continue;
        try {
          await git(['push', 'origin', wt.branch], wt.path, { timeoutMs: 180_000 });
        } catch (e) {
          if (!/rejected|non-fast-forward|fetch first/i.test(e.message)) throw e;
          throw new ValidationError(`${wt.repo}: origin refused the push: ${wt.branch} on origin has commits that are not here, or the branch here was rewritten. Nothing was pushed for it.`);
        }
        pushed.push({ repo: wt.repo, branch: wt.branch, commits: ahead });
        log('pr', `Pull request päivitetty: ${card.title} (${wt.repo}, ${ahead ?? 'uusi'} committia)`, { card: id });
      }
      return { pushed };
    } finally {
      locks.delete(id);
    }
  }

  const mergeFile = (id) => join(store.dir(id), 'merge.json');
  const isAzdoRepo = (path) => resolveRemote(path).then(() => true, () => false);

  /**
   * Whether the card's work can be accepted into its repository(ies) right here: it is in review, nothing was
   * published as a pull request, the worktrees still exist, and no repo is on Azure DevOps (those go through a PR).
   */
  async function canMergeLocal(id) {
    const card = await store.get(id);
    if (card.status !== 'review') return false;
    const run = await readJson(join(store.dir(id), 'run.json'), null);
    if (!run?.worktrees?.length || (await load(id)).length) return false;
    for (const wt of run.worktrees) {
      if (!existsSync(wt.path) || await isAzdoRepo(wt.path)) return false;
    }
    return true;
  }

  /**
   * Accepts the agent's work into the repository's base branch as ONE squash commit (message from commit-message.txt),
   * then marks the card done and removes its worktree and branch. Nothing is pushed. A repo must be on the base branch
   * with a clean working tree, so the person's own work is never mixed in; the old tip is kept as
   * refs/agentcontrol/premerge/<card> for an undo.
   */
  async function mergeLocal(id, { confirmed = false } = {}) {
    if (locks.has(id)) throw new ValidationError('A merge or publish is already in progress for this card');
    locks.add(id);
    try {
      const card = await store.get(id);
      if (!(await canMergeLocal(id))) throw new ValidationError('This card cannot be merged here (it must be in review, with its worktrees, and not on Azure DevOps)');
      const run = await readJson(join(store.dir(id), 'run.json'), null);
      // The agent's proposed squash message, as written (the PR description would add the report, which a commit should not carry).
      const message = (await readFile(join(store.dir(id), 'commit-message.txt'), 'utf8').catch(() => '')).trim() || card.title;
      const merged = await readJson(mergeFile(id), []);
      // Into the local branch, which may hold accepted work not pushed yet: that is the one to check against.
      // A repository the agent did not change is left alone (it need not even be on that branch).
      const pending = [];
      for (const wt of run.worktrees.filter((w) => !merged.some((m) => m.repo === w.repo))) { // done earlier: a failure on a later repo keeps it
        if (await hasWork(wt, target(wt.base))) pending.push(wt);
      }
      await confirmFork(pending, { confirmed, fetch: false, baseOf: (wt) => target(wt.base) });
      for (const wt of pending) {
        const repoPath = repos.path(wt.repo);
        const baseBranch = target(wt.base);
        const head = await git(['symbolic-ref', '--short', 'HEAD'], repoPath).catch(() => null);
        if (head !== baseBranch) throw new ValidationError(`${wt.repo} is on ${head ? `branch ${head}` : 'no branch'}, but the work is merged into ${baseBranch}. Switch it to ${baseBranch} first.`);
        if (await git(['status', '--porcelain'], repoPath)) throw new ValidationError(`${wt.repo} has changes that are not committed. Commit or stash them first, so they are not mixed into the merge.`);
        const before = await git(['rev-parse', 'HEAD'], repoPath);
        await git(['update-ref', `refs/agentcontrol/premerge/${id}`, before], repoPath);
        let commit = before;
        try {
          await git(['merge', '--squash', wt.branch], repoPath);
          if (await git(['status', '--porcelain'], repoPath)) {
            await git(['commit', '-q', '-m', message], repoPath);
            commit = await git(['rev-parse', 'HEAD'], repoPath);
          }
        } catch (e) {
          const files = (await git(['diff', '--name-only', '--diff-filter=U'], repoPath).catch(() => '')).split('\n').filter(Boolean);
          await git(['reset', '--hard', before], repoPath).catch((err) => log('merge', `${wt.repo}: reset --hard epäonnistui, tarkista repon tila (vanha kärki: ${before.slice(0, 7)}): ${err.message}`, { card: id, level: 'warn' })); // the tree was clean, so this only drops the failed merge
          if (files.length) {
            throw new MergeConflictError(`The work conflicts with changes already in ${baseBranch}, in: ${files.join(', ')}. Nothing was changed.`, files);
          }
          throw Object.assign(new ValidationError(`The merge into ${baseBranch} of ${wt.repo} did not go through (${e.message.split('\n')[0]}). Nothing was changed.`), { expose: true });
        }
        merged.push({ repo: wt.repo, branch: wt.branch, target: baseBranch, commit, before, at: new Date().toISOString() });
        await writeJsonAtomic(mergeFile(id), merged);
      }
      await cleanup(id, run);
      await store.update(id, { status: 'done' });
      log('merge', `Työ yhdistetty projektiin: ${card.title} (${merged.map((m) => `${m.repo}@${m.target} ${m.commit.slice(0, 7)}`).join(', ')})`, { card: id });
      return merged;
    } finally {
      locks.delete(id);
    }
  }

  async function cleanup(id, run) {
    for (const wt of run?.worktrees ?? []) {
      const repoPath = repos.path(wt.repo);
      await git(['worktree', 'remove', '--force', wt.path], repoPath).catch((e) => log('merge', `Worktreen poisto epäonnistui (${wt.path}): ${e.message}`, { card: id, level: 'warn' }));
      await git(['branch', '-D', wt.branch], repoPath).catch((e) => log('merge', `Haaran ${wt.branch} poisto epäonnistui: ${e.message}`, { card: id, level: 'warn' })); // squash merges leave it "unmerged" to git, so -D
    }
  }

  /** Refreshes active pull requests; a card whose PRs are all completed becomes done and its worktrees are removed. */
  async function poll({ force = false } = {}) {
    if (!force && Date.now() - lastPoll < pollMs) return;
    lastPoll = Date.now();
    for (const card of await store.list()) {
      if (card.status !== 'review' || locks.has(card.id)) continue;
      const prs = await load(card.id).catch(() => []);
      if (!prs.some((p) => p.state === 'active')) continue;
      let changed = false;
      for (const pr of prs.filter((p) => p.state === 'active')) {
        try {
          const fresh = await azdo.getPr(pr.remote, pr.id);
          if (fresh.mergeStatus !== pr.mergeStatus) { // e.g. conflicts: the card view offers to let the agent resolve them
            pr.mergeStatus = fresh.mergeStatus;
            changed = true;
          }
          if (fresh.state !== pr.state) {
            Object.assign(pr, { state: fresh.state, mergeStatus: fresh.mergeStatus, completedAt: fresh.state === 'completed' ? new Date().toISOString() : pr.completedAt });
            changed = true;
            log('pr', `Pull request ${fresh.state === 'completed' ? 'yhdistetty' : fresh.state === 'abandoned' ? 'hylätty' : fresh.state}: ${card.title} (${pr.repo} #${pr.id})`, { card: card.id });
          }
          if (fresh.state === 'active' && azdo.prThreads && await refreshThreads(card, pr)) changed = true;
        } catch (e) {
          console.error(`poll PR ${pr.id} of ${card.id}:`, e.message);
        }
      }
      if (!changed) continue;
      await writeJsonAtomic(prsFile(card.id), prs);
      if (prs.every((p) => p.state === 'completed')) {
        await cleanup(card.id, await readJson(join(store.dir(card.id), 'run.json'), null));
        await store.update(card.id, { status: 'done' });
      }
    }
  }

  // ---------- reviewers' comments ----------

  /**
   * Reads the pull request's open comment threads into `pr.threads` (and how many are resolved); true when they
   * changed. New comments are logged, so the person hears of them.
   */
  async function refreshThreads(card, pr) {
    const all = await azdo.prThreads(pr.remote, pr.id);
    const open = all.filter((t) => OPEN_THREAD.has(t.status)).map((t) => ({
      ...t, comments: t.comments.slice(-20).map((c) => ({ ...c, content: clip(c.content, MAX_COMMENT) })),
    }));
    const resolved = all.length - open.length;
    const before = new Map((pr.threads ?? []).map((t) => [t.id, lastComment(t)]));
    if (open.length === before.size && open.every((t) => before.get(t.id) === lastComment(t)) && resolved === (pr.resolvedThreads ?? 0)) return false;
    const own = (t) => pr.sentThreads?.[t.id] === lastComment(t); // e.g. our own answer, posted from here
    const fresh = open.filter((t) => before.get(t.id) !== lastComment(t) && !own(t));
    Object.assign(pr, { threads: open, resolvedThreads: resolved });
    if (fresh.length) log('pr', `Pull requestiin tuli kommentteja: ${card.title} (${pr.repo} #${pr.id}, ${fresh.length} ${fresh.length === 1 ? 'ketju' : 'ketjua'})`, { card: card.id, level: 'warn' });
    return true;
  }

  /**
   * The open comment threads of the card's active pull requests: [{ repo, pr, url, thread, sent }], `sent` when the
   * agent already got the thread as it is now (no comment since).
   */
  async function openThreads(id) {
    const prs = await load(id);
    return prs.filter((p) => p.state === 'active').flatMap((p) => (p.threads ?? []).map((t) => ({
      repo: p.repo, pr: p.id, url: p.url, thread: t, sent: p.sentThreads?.[t.id] != null && p.sentThreads[t.id] === lastComment(t),
    })));
  }

  /** Remembers that the agent got these threads (each up to its last comment), so only new comments count as new. */
  async function markSent(id, list) {
    if (locks.has(id)) throw new ValidationError('A merge or publish is already in progress for this card');
    locks.add(id);
    try {
      const prs = await load(id);
      for (const { repo, pr, thread } of list) {
        const p = prs.find((x) => x.repo === repo && x.id === pr);
        if (p) p.sentThreads = { ...p.sentThreads, [thread.id]: lastComment(thread) };
      }
      await writeJsonAtomic(prsFile(id), prs);
    } finally {
      locks.delete(id);
    }
  }

  /**
   * The answers the agent wrote for the reviewers (pr-replies.json), matched to the open threads they answer, for
   * the person to read before they are posted. [] when there are none.
   */
  async function pendingReplies(id) {
    const raw = await readJson(join(store.dir(id), PR_REPLIES), null).catch(() => null);
    if (!Array.isArray(raw)) return [];
    const open = await openThreads(id);
    return raw
      .filter((r) => r && typeof r === 'object' && typeof r.reply === 'string' && r.reply.trim())
      .map((r) => {
        const match = open.find((o) => o.repo === String(r.repo ?? '') && o.pr === Number(r.pr) && o.thread.id === Number(r.thread))
          ?? (open.length && !r.repo ? open.find((o) => o.thread.id === Number(r.thread)) : null);
        return { repo: match?.repo ?? String(r.repo ?? ''), pr: match?.pr ?? Number(r.pr), thread: Number(r.thread), reply: clip(r.reply.trim(), MAX_REPLY), fixed: r.fixed === true, open: Boolean(match) };
      });
  }

  /**
   * Posts the agent's answers (pr-replies.json) to their threads as the signed-in person, and marks the threads the
   * agent fixed as "fixed". Refused while the fixes are not pushed yet, so a reviewer never reads "fixed" about code
   * they cannot see. Answers to threads no longer open are left out. The file is kept as pr-replies.posted-<time>.json.
   */
  async function postReplies(id) {
    if (locks.has(id)) throw new ValidationError('A merge or publish is already in progress for this card');
    locks.add(id);
    try {
      const card = await store.get(id);
      if (card.status !== 'review') throw new ValidationError(`Only cards in review can answer their pull requests (this one is ${card.status})`);
      const replies = (await pendingReplies(id)).filter((r) => r.open);
      if (!replies.length) throw new ValidationError('The agent wrote no answers to open comment threads');
      const run = await readJson(join(store.dir(id), 'run.json'), null);
      for (const repo of new Set(replies.map((r) => r.repo))) {
        const wt = run?.worktrees?.find((w) => w.repo === repo);
        const ahead = wt && existsSync(wt.path) ? await git(['rev-list', '--count', `origin/${wt.branch}..HEAD`], wt.path).then(Number, () => 0) : 0;
        if (ahead > 0) throw new ValidationError(`${repo}: push the new commits first (Update pull request), so the reviewers see the fixes the answers talk about`);
      }
      const prs = await load(id);
      const posted = [];
      const failed = [];
      for (const r of replies) {
        const p = prs.find((x) => x.repo === r.repo && x.id === r.pr);
        try {
          const comment = await azdo.replyToThread(p.remote, p.id, r.thread, r.reply);
          // Our own answer is now the thread's last comment: it is not news for the agent or the person. The thread
          // here is brought up to date at once, so it does not look new until the next poll.
          const t = p.threads?.find((x) => x.id === r.thread);
          if (comment?.id != null) {
            p.sentThreads = { ...p.sentThreads, [r.thread]: comment.id };
            t?.comments.push({ id: comment.id, author: String(comment.author?.displayName ?? ''), content: clip(r.reply, MAX_COMMENT), at: new Date().toISOString() });
          }
          if (r.fixed) {
            await azdo.setThreadStatus(p.remote, p.id, r.thread, 'fixed');
            p.threads = (p.threads ?? []).filter((x) => x.id !== r.thread);
            p.resolvedThreads = (p.resolvedThreads ?? 0) + 1;
          }
          p.repliedThreads = { ...p.repliedThreads, [r.thread]: new Date().toISOString() };
          posted.push({ repo: r.repo, pr: r.pr, thread: r.thread, fixed: r.fixed });
        } catch (e) {
          failed.push({ repo: r.repo, pr: r.pr, thread: r.thread, error: e.message });
        }
      }
      await writeJsonAtomic(prsFile(id), prs);
      // Keep what was sent; leave only the answers that failed for another try, so none is posted twice.
      await rename(join(store.dir(id), PR_REPLIES), join(store.dir(id), `pr-replies.posted-${Date.now()}.json`)).catch(() => {});
      if (failed.length) await writeJsonAtomic(join(store.dir(id), PR_REPLIES), replies.filter((r) => failed.some((x) => x.repo === r.repo && x.pr === r.pr && x.thread === r.thread)).map(({ open, ...r }) => r));
      log('pr', `Vastaukset PR-kommentteihin lähetetty: ${card.title} (${posted.length}${failed.length ? `, ${failed.length} epäonnistui` : ''})`, { card: id, ...(failed.length ? { level: 'warn' } : {}) });
      return { posted, failed };
    } finally {
      locks.delete(id);
    }
  }

  return {
    publish, update, preview, poll, mergeLocal, canMergeLocal, openThreads, markSent, pendingReplies, postReplies,
    busy: () => [...locks], // card ids being published or merged
    get: async (id) => { await store.get(id); return load(id); },
    start: () => { if (!timer) timer = setInterval(() => poll().catch((e) => console.error('PR poll:', e.message)), Math.min(pollMs, 10_000)); },
    shutdown: () => { clearInterval(timer); timer = null; },
  };
}
