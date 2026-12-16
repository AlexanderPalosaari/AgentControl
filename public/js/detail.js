'use strict';
// card detail: dispatcher, agent run, diff and refinement.
// Part of the page: these files are plain scripts that share one scope and load in the order listed in index.html.

// ---- dispatcher ----
let dispatcher = null;
async function loadDispatcher() {
  try {
    dispatcher = await api('/api/dispatcher');
    document.getElementById('disp').textContent = `${dispatcher.night ? 'Yöraja' : 'Päiväraja'} ${dispatcher.limit}. Ajossa ${dispatcher.running}.`;
    document.getElementById('disp-count').innerHTML = `<b>${dispatcher.running}</b> / ${dispatcher.limit}`;
    document.getElementById('disp-bars').replaceChildren(...Array.from({ length: dispatcher.limit }, (_, i) => el('span', { className: i < dispatcher.running ? 'on' : '' })));
    document.getElementById('disp-toggle').textContent = dispatcher.enabled ? 'Tauota' : 'Jatka ajoa';
  } catch (e) { toast(e.message); }
}
document.getElementById('disp-toggle').addEventListener('click', async () => {
  const next = !dispatcher.enabled;
  dispatcher.enabled = next; // optimistic, so a second voice command right after sees the new state
  await api('/api/dispatcher', { method: 'POST', body: { enabled: next } });
  loadDispatcher();
});

// ---- card detail: agent run ----
let runJson = '';
const RUN_LABEL = { starting: 'käynnistyy', running: 'työskentelee', reviewing: 'katselmoidaan', needs_input: 'odottaa sinua', finished: 'valmis', failed: 'epäonnistui', stopped: 'pysäytetty' };

async function loadRun() {
  if (!openId) return;
  try {
    const d = await api(`/api/cards/${openId}/run`);
    const json = JSON.stringify(d);
    if (json === runJson) return;
    runJson = json;
    renderRun(d);
  } catch (e) { toast(e.message); }
}

async function runAct(path, body) {
  let ok = false;
  try { await api(`/api/cards/${openId}/run/${path}`, { method: 'POST', body: body ?? {} }); ok = true; }
  catch (e) { toast(e.message); }
  // Answering and retrying move the card on; stopping keeps the dialog open so the stopped state can be read.
  if (ok && path !== 'stop') return advanced(path === 'answer' ? 'Vastaus lähetetty agentille' : 'Agentti jatkaa');
  await refresh(true);
  runJson = '';
  await loadRun();
}

const targetOf = (w) => w.base.replace(/^origin\//, ''); // the branch a worktree's work goes into
const targetsOf = (run) => [...new Set(run.worktrees.map(targetOf))].join(', ');
const commitCount = (n) => `${n} commit${n === 1 ? '' : 'tia'}`;
/** The worktrees still to publish: no pull request yet, and commits to show (a repository the agent left alone gets none). */
const unpublished = (run, prs, preview) => run.worktrees.filter((w) => !prs.some((p) => p.repo === w.repo) && (preview.find((p) => p.repo === w.repo)?.commits ?? 1) > 0);

/**
 * POSTs `path`. When the server asks to confirm first (409: the branch may carry other work than the card's),
 * shows why and sends it again confirmed. Resolves to the answer, or null when the person cancelled.
 */
async function postConfirmed(path, title) {
  try {
    return await api(path, { method: 'POST', body: {} });
  } catch (e) {
    if (e.status !== 409 || !e.data?.confirm) throw e;
    const text = `${(e.data.problems ?? [e.message]).join('\n')}\n\nHaarassa voi olla muutakin kuin tämän kortin työtä. Tarkista muutokset ennen kuin jatkat.`;
    if (!(await confirmBox({ title, text, ok: 'Jatka silti', danger: true }))) return null;
    return api(path, { method: 'POST', body: { confirmed: true } });
  }
}

/** Asks the agent to merge the target branch into its work and resolve the conflicts. */
async function resolveConflicts(c, files, target) {
  const go = await confirmBox({
    title: `Työ on ristiriidassa haaran ${target} kanssa`,
    text: `Haaraan ${target} on jo yhdistetty muuta työtä, joka muuttaa samoja kohtia${files?.length ? ` tiedostoissa:\n${files.join('\n')}` : '.'}\n\nAgentti voi ratkaista konfliktit itse: se yhdistää haaran ${target} työhönsä, korjaa ristiriidat ja ajaa testit. Sen jälkeen työ katselmoidaan uudelleen ja voit hyväksyä sen (tai päivittää pull requestin) tavalliseen tapaan.`,
    ok: 'Anna agentin ratkaista',
  });
  if (!go) return false;
  try {
    await api(`/api/cards/${c.id}/resolve-conflicts`, { method: 'POST', body: {} });
    reply(`Agentti ratkaisee konfliktit: ${c.title}. Työ palaa katselmointiin, kun se on valmis.`);
  } catch (err) {
    await confirmBox({ title: 'Konfliktien ratkaisu ei onnistunut', text: err.message, ok: 'Selvä' });
  }
  return false; // not merged: the card goes back to the agent, the view just refreshes
}

/** Squash-merges a reviewed card into its target branch. true = merged, false = failed (told to the person), null = cancelled. */
async function mergeLocal(c, run, commitMessage, button) {
  const first = String(commitMessage ?? c.title).split('\n')[0];
  const repos = run.worktrees.map((w) => w.repo).join(', ');
  const targets = targetsOf(run);
  if (!(await confirmBox({
    title: 'Hyväksy työ projektiin',
    text: `Agentin työ yhdistetään projektin (${repos}) haaraan ${targets} yhdeksi commitiksi:\n"${first}"\n\nKortti siirtyy Doneen ja agentin työkansio poistetaan. Mitään ei työnnetä minnekään.\n\nProjektin kansion pitää olla haarassa ${targets} ja ilman tallentamattomia muutoksia.`,
    ok: 'Hyväksy ja yhdistä',
  }))) return null;
  button.disabled = true;
  try {
    if (await postConfirmed(`/api/cards/${c.id}/merge`, 'Hyväksytäänkö työ silti?') === null) { button.disabled = false; return null; }
    return true;
  } catch (e) {
    button.disabled = false;
    if (e.data?.conflict) return resolveConflicts(c, e.data.files, targets); // other cards went in first and touched the same lines
    await confirmBox({ title: 'Yhdistäminen ei onnistunut', text: e.message, ok: 'Selvä' });
    return false;
  }
}

/** Pushes the card's branches to Azure DevOps and opens the pull requests. Same return values as mergeLocal. */
async function openPullRequest(c, run, button, preview) {
  const lines = (preview ?? []).filter((p) => !p.gone).map((p) => `${p.repo}: ${p.branch} → ${p.target}${p.commits != null ? ` (${commitCount(p.commits)})` : ''}`);
  const text = `Tämä lähettää haaran Azure DevOpsiin ja luo pull requestin:\n${lines.length ? lines.join('\n') : run.worktrees.map((w) => `${w.branch} → ${targetOf(w)}`).join('\n')}`;
  if (!(await confirmBox({ title: 'Luo pull request', text, ok: 'Lähetä ja luo PR' }))) return null;
  button.disabled = true;
  try {
    if (await postConfirmed(`/api/cards/${c.id}/pr`, 'Luodaanko pull request silti?') === null) { button.disabled = false; return null; }
    return true;
  } catch (e) { button.disabled = false; toast(e.message); return false; }
}

/** Pushes the commits the card's branches gained after their pull requests were opened. Same return values as mergeLocal. */
async function updatePullRequest(c, waiting, button) {
  const text = `Tämä lähettää uudet commitit Azure DevOpsiin, jolloin avoin pull request päivittyy:\n${waiting.map((p) => `${p.repo}: ${p.branch} (${commitCount(p.toPush)})`).join('\n')}`;
  if (!(await confirmBox({ title: 'Päivitä pull request', text, ok: 'Lähetä' }))) return null;
  button.disabled = true;
  try {
    if (await postConfirmed(`/api/cards/${c.id}/pr/update`, 'Päivitetäänkö pull request silti?') === null) { button.disabled = false; return null; }
    return true;
  } catch (e) { button.disabled = false; toast(e.message); return false; }
}

function renderRun(d) {
  const box = document.getElementById('d-run');
  const run = d.run;
  paintDiffButton(run);
  paintCompareButton(run);
  if (!run) return box.replaceChildren();
  if (run.kind === 'research') return renderResearchRun(box, d);
  const parts = [el('h3', { textContent: 'Toteutus' })];
  parts.push(el('div', {}, el('strong', { textContent: RUN_LABEL[run.state] ?? run.state }),
    el('span', { className: 'muted', textContent: run.model ? ` · ${run.model}${run.effort ? ' / ' + run.effort : ''}` : '' })));
  for (const w of run.worktrees) parts.push(el('div', { className: 'muted', textContent: `${w.repo}: ${w.branch}, kohde ${targetOf(w)} (${w.path})` }));
  if (run.agentId) parts.push(el('div', { className: 'muted', textContent: `agentti ${run.agentId} · avaa terminaalissa: claude attach ${run.agentId}` }));
  if (d.env) parts.push(envDetails(d.env));
  if (run.review) {
    const rv = run.review;
    const head = rv.state === 'failed'
      ? `Automaattinen katselmointi epäonnistui: ${rv.error}`
      : `Automaattinen katselmointi: ${rv.findings.length} löydöstä${rv.round ? ', agentti sai yhden korjauskierroksen' : ''}`;
    parts.push(el('div', { className: rv.state === 'failed' ? 'err' : 'muted', textContent: head }));
    if (rv.error && rv.state !== 'failed') parts.push(el('div', { className: 'err', textContent: rv.error }));
    for (const f of rv.findings ?? []) {
      parts.push(el('div', { className: 'pre', style: 'margin-top:4px', textContent: `[${f.severity ?? '–'}] ${f.file}${f.line ? ':' + f.line : ''}: ${f.summary}\n${f.failure_scenario}` }));
    }
  }
  if (run.error) parts.push(el('div', { className: 'err pre', textContent: run.error }));
  if (run.waitingFor) {
    const open = el('button', { type: 'button', className: 'primary', textContent: 'Avaa lupakysely', style: 'margin-top:6px' });
    open.addEventListener('click', () => openPermissionPrompt(openId));
    parts.push(el('div', { className: 'pre' },
      el('div', { textContent: `Agentti odottaa lupaa (${run.waitingFor}). Paina "Avaa lupakysely": kysely aukeaa terminaali-ikkunaan, jossa näet komennon ja vastaat numerolla (1 = kyllä, 3 = kyllä ja auto-tila, jolloin agentti ei kysy tavallisista komennoista enää).` }),
      open));
  }

  if (d.question) {
    const reply = el('textarea', { placeholder: 'Vastauksesi agentille', style: 'min-height:70px;width:100%' });
    const send = el('button', { className: 'primary', textContent: 'Lähetä vastaus' });
    send.addEventListener('click', () => runAct('answer', { message: reply.value }));
    parts.push(el('h3', { textContent: 'Agentin kysymys', style: 'margin-top:10px' }), el('div', { className: 'pre', textContent: d.question }), reply, el('div', { className: 'actions' }, micButton(reply), send));
  }
  const buttons = el('div', { className: 'row', style: 'margin-top:8px' });
  if (run.state === 'running' || run.state === 'needs_input') {
    const b = el('button', { textContent: 'Pysäytä' });
    b.addEventListener('click', async () => (await confirmBox({ title: 'Pysäytä agentti', text: 'Pysäytetäänkö agentti? Sen kesken oleva työ jää työkansioon.', ok: 'Pysäytä', danger: true })) && runAct('stop'));
    buttons.append(b);
  }
  if (run.state === 'failed' || run.state === 'stopped') {
    const b = el('button', { className: 'primary', textContent: 'Yritä uudelleen / jatka' });
    b.addEventListener('click', () => runAct('retry'));
    buttons.append(b);
  }
  if (buttons.children.length) parts.push(buttons);
  const card = allCards.find((x) => x.id === openId);
  const prs = d.prs ?? [];
  const preview = d.publish ?? [];
  // After a review or a refresh: what the server would refuse until confirmed, shown before anyone presses a button.
  const problems = preview.flatMap((p) => (p.problems ?? []).map((x) => `${p.repo}: ${x}`));
  if (card?.status === 'review' && problems.length) {
    parts.push(el('div', { className: 'err pre', style: 'margin-top:8px', textContent: `Haarassa voi olla muutakin kuin tämän kortin työtä:\n${problems.join('\n')}` }));
  }
  const conflicted = prs.filter((p) => p.state === 'active' && p.mergeStatus === 'conflicts');
  if (prs.length) {
    parts.push(el('h3', { textContent: 'Pull requestit', style: 'margin-top:10px' }));
    const PR_LABEL = { active: 'avoin', completed: 'yhdistetty', abandoned: 'hylätty' };
    for (const p of prs) {
      const row = el('div', { className: 'row' });
      row.append(/^https?:\/\//.test(p.url) ? el('a', { href: p.url, target: '_blank', rel: 'noopener', textContent: `${p.repo} #${p.id}` }) : el('span', { textContent: `${p.repo} #${p.id}` }),
        el('span', { className: conflicted.includes(p) ? 'err' : 'muted', textContent: `${PR_LABEL[p.state] ?? p.state} · ${p.branch} → ${p.target}${conflicted.includes(p) ? ' · ristiriidassa kohdehaaran kanssa' : ''}` }));
      parts.push(row);
    }
    const waiting = preview.filter((x) => x.toPush > 0 && prs.some((p) => p.repo === x.repo && p.state === 'active'));
    if (card?.status === 'review' && waiting.length) {
      const n = waiting.reduce((sum, x) => sum + x.toPush, 0);
      const b = el('button', { className: 'primary', textContent: `Päivitä pull request (${n === 1 ? '1 uusi commit' : `${n} uutta committia`})`, style: 'margin-top:8px' });
      b.addEventListener('click', async () => {
        const done = await updatePullRequest(card, waiting, b);
        if (done === null) return;
        if (done) toast('Pull request päivitetty');
        runJson = '';
        await loadRun();
      });
      parts.push(b);
    }
    if (card?.status === 'review' && conflicted.length && run.state === 'finished' && run.agentId) {
      const b = el('button', { textContent: 'Anna agentin ratkaista konfliktit', style: 'margin-top:8px' });
      b.addEventListener('click', async () => {
        await resolveConflicts(card, null, [...new Set(conflicted.map((p) => p.target))].join(', '));
        await refresh(true);
        runJson = '';
        await loadRun();
      });
      parts.push(b);
    }
    parts.push(...prThreadsBox(card, run, prs, d.prReplies ?? [], waiting));
  }
  if (card?.status === 'review' && d.localMerge) {
    const b = el('button', { className: 'primary', textContent: `Hyväksy työ haaraan ${targetsOf(run)}`, style: 'margin-top:8px' });
    b.addEventListener('click', async () => {
      const done = await mergeLocal(card, run, d.commitMessage, b);
      if (done === null) return;
      if (done) return advanced('Työ yhdistetty projektiin, kortti on Done');
      await refresh(true);
      loadNext();
      runJson = '';
      await loadRun();
    });
    parts.push(el('div', { className: 'muted', style: 'margin-top:8px', textContent: 'Tämä projekti ei ole Azure DevOpsissa, joten pull requestia ei voi luoda. Kun olet lukenut raportin ja muutokset, hyväksy työ tästä.' }), b);
  } else if (card?.status === 'review' && unpublished(run, prs, preview).length) {
    const open = unpublished(run, prs, preview);
    const b = el('button', { className: 'primary', textContent: `Luo pull request → ${[...new Set(open.map(targetOf))].join(', ')}`, style: 'margin-top:8px' });
    b.addEventListener('click', async () => {
      const done = await openPullRequest(card, run, b, preview.filter((p) => open.some((w) => w.repo === p.repo)));
      if (done === null) return;
      if (done) return advanced('Pull request luotu');
      await refresh(true);
      runJson = '';
      await loadRun();
    });
    parts.push(b);
  }
  if (d.report) parts.push(el('h3', { textContent: 'Raportti', style: 'margin-top:10px' }), el('div', { className: 'pre', textContent: d.report }));
  if (d.commitMessage) parts.push(el('h3', { textContent: 'Ehdotettu commit-viesti', style: 'margin-top:10px' }), el('div', { className: 'pre', textContent: d.commitMessage }));
  parts.push(...followupList(d.followups, card));
  box.replaceChildren(...parts);
}

/**
 * The reviewers' open comment threads on the card's pull requests, a button that hands them to the card's agent,
 * and the answers it wrote, which are posted only when the person says so (after the fixes are pushed).
 */
function prThreadsBox(card, run, prs, replies, waiting) {
  const open = prs.filter((p) => p.state === 'active').flatMap((p) => (p.threads ?? []).map((t) => ({
    p, t, sent: p.sentThreads?.[t.id] != null && p.sentThreads[t.id] === t.comments.at(-1)?.id,
  })));
  const answers = replies.filter((r) => r.open);
  if (!open.length && !answers.length) return [];
  const parts = [];
  const resolved = prs.reduce((n, p) => n + (p.state === 'active' ? p.resolvedThreads ?? 0 : 0), 0);
  if (open.length) {
    const fresh = open.filter((x) => !x.sent);
    parts.push(el('h4', { textContent: `Avoimet kommentit (${open.length}${fresh.length ? `, ${fresh.length} uutta` : ''})${resolved ? ` · ${resolved} ratkaistu` : ''}`, style: 'margin:10px 0 4px' }));
    for (const { p, t, sent } of open) {
      const last = t.comments.at(-1);
      const where = t.file ? `${t.file}${t.line ? ':' + t.line : ''}` : 'koko pull request';
      parts.push(el('details', { className: 'pr-thread' },
        el('summary', { className: sent ? 'muted' : '', textContent: `${prs.length > 1 ? `${p.repo} #${p.id} · ` : ''}${where} · ${last?.author || 'katselmoija'}: ${String(last?.content ?? '').split('\n')[0].slice(0, 140)}${sent ? ' (agentti sai jo)' : ''}` }),
        ...t.comments.map((c) => el('div', { className: 'pre', style: 'margin-top:4px', textContent: `${c.author || 'katselmoija'}${c.at ? ` · ${c.at.slice(0, 16).replace('T', ' ')}` : ''}\n${c.content}` }))));
    }
    if (card?.status === 'review' && run.state === 'finished' && run.agentId) {
      const all = !fresh.length;
      const n = all ? open.length : fresh.length;
      const b = el('button', { className: fresh.length ? 'primary' : '', textContent: all ? 'Anna agentille kommentit uudelleen' : `Anna agentin korjata kommentit (${n})`, style: 'margin-top:8px' });
      b.addEventListener('click', async () => {
        if (!(await confirmBox({
          title: 'Anna agentin korjata kommentit',
          text: `Agentti saa ${n === 1 ? 'yhden kommenttiketjun' : `${n} kommenttiketjua`}. Se korjaa koodin siltä osin kuin kommentti on oikeassa, ajaa testit, committaa samaan haaraan ja kirjoittaa vastauksen jokaiseen ketjuun.\n\nMitään ei lähetetä Azure DevOpsiin: näet korjaukset ja vastaukset ensin, ja päätät itse, milloin pull request päivitetään ja vastaukset lähetetään.`,
          ok: 'Anna agentille',
        }))) return;
        b.disabled = true;
        try {
          await api(`/api/cards/${card.id}/pr/comments`, { method: 'POST', body: { all } });
          reply(`Agentti käsittelee PR-kommentit: ${card.title}. Työ palaa katselmointiin, kun se on valmis.`);
          await refresh(true);
          runJson = '';
          await loadRun();
        } catch (e) { b.disabled = false; toast(e.message); }
      });
      parts.push(b);
    }
  }
  if (answers.length) {
    parts.push(el('h4', { textContent: `Agentin vastaukset kommentteihin (${answers.length})`, style: 'margin:10px 0 4px' }));
    for (const r of answers) {
      parts.push(el('div', { className: 'pre', textContent: `${prs.length > 1 ? `${r.repo} #${r.pr} · ` : ''}ketju ${r.thread}${r.fixed ? ' · korjattu' : ''}\n${r.reply}` }));
    }
    if (card?.status === 'review') {
      const b = el('button', { className: waiting.length ? '' : 'primary', textContent: 'Lähetä vastaukset kommentteihin', style: 'margin-top:8px', disabled: waiting.length > 0 });
      b.addEventListener('click', async () => {
        const fixed = answers.filter((r) => r.fixed).length;
        if (!(await confirmBox({
          title: 'Lähetä vastaukset',
          text: `${answers.length === 1 ? 'Vastaus lähetetään' : `${answers.length} vastausta lähetetään`} pull requestiin sinun nimissäsi${fixed ? `, ja ${fixed === 1 ? 'korjatuksi merkitty ketju merkitään' : `${fixed} korjatuksi merkittyä ketjua merkitään`} tilaan Fixed` : ''}.`,
          ok: 'Lähetä',
        }))) return;
        b.disabled = true;
        try {
          const out = await api(`/api/cards/${card.id}/pr/replies`, { method: 'POST', body: {} });
          if (out.failed?.length) await confirmBox({ title: 'Osa vastauksista ei mennyt perille', text: out.failed.map((f) => `ketju ${f.thread}: ${f.error}`).join('\n'), ok: 'Selvä' });
          else toast(`Vastaukset lähetetty (${out.posted.length})`);
          runJson = '';
          await loadRun();
        } catch (e) { b.disabled = false; toast(e.message); }
      });
      parts.push(b);
      if (waiting.length) parts.push(el('div', { className: 'muted', textContent: 'Päivitä pull request ensin, jotta katselmoijat näkevät korjaukset, joista vastaukset kertovat.' }));
    }
  }
  return parts;
}

const ENV_LABEL = { 'setting-up': 'alustetaan', ready: 'valmis', failed: 'alustus epäonnistui', 'tearing-down': 'puretaan', 'torn-down': 'purettu' };

/** The card's own development environment (from its project's recipe): state, ports, variables and the setup log. */
function envDetails(env) {
  const ports = Object.entries(env.ports ?? {});
  const vars = Object.entries(env.vars ?? {});
  const bad = env.state === 'failed' || env.teardownError;
  return el('details', { style: 'margin-top:4px', open: env.state === 'failed' },
    el('summary', { className: bad ? 'err' : 'muted', textContent: `Kehitysympäristö: ${ENV_LABEL[env.state] ?? env.state}${ports.length ? ` · portit ${ports.map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}` }),
    env.error ? el('div', { className: 'err pre', textContent: env.error }) : '',
    env.teardownError ? el('div', { className: 'err pre', textContent: `Purku: ${env.teardownError}` }) : '',
    vars.length ? el('div', { className: 'pre mono', style: 'margin-top:4px', textContent: vars.map(([k, v]) => `${k}=${v}`).join('\n') }) : '',
    env.log ? el('div', { className: 'pre mono', style: 'margin-top:4px;max-height:220px;overflow:auto;font-size:12px', textContent: env.log }) : '');
}

/** The agent's follow-up suggestions, each with a button that makes it an Inbox card (same repositories, waiting for nothing). */
function followupList(followups, card) {
  if (!Array.isArray(followups) || !followups.length) return [];
  return [el('h3', { textContent: 'Jatkotoimenpide-ehdotukset', style: 'margin-top:10px' }), ...followups.map((f) => {
    const make = el('button', { type: 'button', textContent: 'Luo kortti' });
    make.addEventListener('click', async () => {
      make.disabled = true;
      try {
        await api('/api/cards', { method: 'POST', body: { title: String(f.title ?? '').slice(0, 200) || 'Jatkotoimenpide', brief: `${f.brief ?? ''}${card ? `\n\n(Ehdotus kortilta "${card.title}")` : ''}`, repos: card?.repos ?? [] } });
        make.textContent = 'Kortti luotu Inboxiin';
        await refresh(true);
      } catch (e) { toast(e.message); make.disabled = false; }
    });
    return el('div', { className: 'followup' }, el('div', { className: 'pre', textContent: `${f.title ?? ''}${f.brief ? '\n' + f.brief : ''}` }), make);
  })];
}

/** A research card's run: what it is doing, its question, and its report (the result) with the follow-ups it suggests. */
function renderResearchRun(box, d) {
  const run = d.run;
  const card = allCards.find((x) => x.id === openId);
  const parts = [el('h3', { textContent: run.compare ? 'UI-vertailu' : 'Selvitys' }), el('div', {}, el('strong', { textContent: RUN_LABEL[run.state] ?? run.state }),
    el('span', { className: 'muted', textContent: run.model ? ` · ${run.model}${run.effort ? ' / ' + run.effort : ''}` : '' }))];
  for (const w of run.worktrees) parts.push(el('div', { className: 'muted', textContent: run.compare ? `${w.repo}: uusi versio, haara ${targetOf(w)} (${w.path})` : `${w.repo}: luetaan haaraa ${targetOf(w)} (${w.path})` }));
  for (const w of run.oldWorktrees ?? []) parts.push(el('div', { className: 'muted', textContent: `${w.repo}: vanha versio ${w.ref}${w.sha && !w.sha.startsWith(w.ref) ? ` (${w.sha.slice(0, 7)})` : ''} (${w.path})` }));
  if (run.agentId) parts.push(el('div', { className: 'muted', textContent: `agentti ${run.agentId} · seuraa Konsoli-näkymässä tai terminaalissa: claude attach ${run.agentId}` }));
  if (run.error) parts.push(el('div', { className: 'err pre', textContent: run.error }));
  if (run.waitingFor) {
    const open = el('button', { type: 'button', className: 'primary', textContent: 'Avaa lupakysely', style: 'margin-top:6px' });
    open.addEventListener('click', () => openPermissionPrompt(openId));
    parts.push(el('div', { className: 'pre' }, el('div', { textContent: `Agentti odottaa lupaa (${run.waitingFor}).` }), open));
  }
  if (d.question) {
    const reply = el('textarea', { placeholder: 'Vastauksesi agentille', style: 'min-height:70px;width:100%' });
    const send = el('button', { className: 'primary', textContent: 'Lähetä vastaus' });
    send.addEventListener('click', () => runAct('answer', { message: reply.value }));
    parts.push(el('h3', { textContent: 'Agentin kysymys', style: 'margin-top:10px' }), el('div', { className: 'pre', textContent: d.question }), reply, el('div', { className: 'actions' }, micButton(reply), send));
  }
  const buttons = el('div', { className: 'row', style: 'margin-top:8px' });
  if (run.state === 'running' || run.state === 'needs_input') {
    const b = el('button', { textContent: 'Pysäytä' });
    b.addEventListener('click', async () => (await confirmBox({ title: 'Pysäytä selvitys', text: 'Pysäytetäänkö selvitysagentti?', ok: 'Pysäytä', danger: true })) && runAct('stop'));
    buttons.append(b);
  }
  if (run.state === 'failed' || run.state === 'stopped') {
    const b = el('button', { className: 'primary', textContent: 'Yritä uudelleen / jatka' });
    b.addEventListener('click', () => runAct('retry'));
    buttons.append(b);
  }
  if (card?.status === 'review' && run.state === 'finished') {
    // Further questions go to the same session, which still knows what it found.
    const more = el('textarea', { placeholder: 'Jatkokysymys samalle agentille (valinnainen)', style: 'min-height:60px;width:100%' });
    const ask = el('button', { textContent: 'Kysy lisää' });
    ask.addEventListener('click', () => (more.value.trim() ? runAct('answer', { message: more.value }) : toast('Kirjoita jatkokysymys')));
    const done = el('button', { className: 'primary', textContent: 'Merkitse valmiiksi' });
    done.addEventListener('click', async () => {
      try { await api(`/api/cards/${openId}`, { method: 'PATCH', body: { status: 'done' } }); advanced('Selvitys valmis'); } catch (e) { toast(e.message); }
    });
    buttons.append(done);
    parts.push(el('div', { className: 'muted', style: 'margin-top:8px', textContent: 'Lue raportti. Voit luoda ehdotuksista kortteja tai kysyä lisää; "Merkitse valmiiksi" siirtää kortin Doneen ja siivoaa agentin työkansion (raportti säilyy).' }), more, el('div', { className: 'row' }, ask));
  }
  if (buttons.children.length) parts.push(buttons);
  if (d.report) parts.push(el('h3', { textContent: 'Raportti', style: 'margin-top:10px' }), el('div', { className: 'pre report', textContent: d.report }));
  parts.push(...followupList(d.followups, card));
  box.replaceChildren(...parts);
}

// ---- card detail: a UI comparison's list of differences and its screenshots ----
const FINDING_CATEGORY = { regression: 'Rikki', unintended: 'Tahaton muutos', intended: 'Tarkoituksellinen', data: 'Datan ero' };
const FINDING_SEVERITY = { high: 'Korkea', medium: 'Keskitaso', low: 'Matala' };
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
const CATEGORY_RANK = Object.fromEntries(Object.keys(FINDING_CATEGORY).map((k, i) => [k, i])); // regression first, data last
/** The most severe first; of the same severity, what is broken before what only differs. */
const byFindingRank = (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category];
const compareImageUrl = (id, path) => `/api/cards/${id}/compare/image?path=${encodeURIComponent(path)}`;

function paintCompareButton(run) {
  const box = document.getElementById('d-compare');
  if (!run?.compare) return box.replaceChildren();
  if (box.dataset.shown) return; // keep an opened list while the run data keeps polling
  const b = el('button', { type: 'button', textContent: 'Näytä erolista ja kuvat' });
  b.addEventListener('click', () => loadCompare());
  box.replaceChildren(el('h3', { textContent: 'Erolista' }), b);
}

/** Old, new and diff side by side; a click opens the full image. */
function comparePairSide(id, p) {
  const shot = (path, label) => (path
    ? el('figure', {}, el('a', { href: compareImageUrl(id, path), target: '_blank', rel: 'noopener' }, el('img', { src: compareImageUrl(id, path), alt: `${label}: ${p.id}`, loading: 'lazy' })), el('figcaption', { textContent: label }))
    : el('figure', {}, el('div', { className: 'muted', textContent: '(ei kuvaa)' }), el('figcaption', { textContent: label })));
  return el('div', { className: 'cmp-pair' }, shot(p.old, 'Vanha'), shot(p.new, 'Uusi'), shot(p.diff, 'Ero'));
}

/**
 * The old and the new screenshot on top of each other with a divider between them: the old one left of it, the
 * new one right of it. Dragging moves the divider. `fit` sizes it for the card ('inline') or the presentation
 * ('show'); with `keys` the divider also moves with the arrow keys (the presentation uses them for its slides).
 * Both images are drawn on the larger of the two sizes, so a size change shows as an empty edge.
 */
function compareSlider(id, p, { fit = 'inline', keys = true } = {}) {
  const w = Math.max(p.sizeOld?.[0] ?? 0, p.sizeNew?.[0] ?? 0) || 1;
  const h = Math.max(p.sizeOld?.[1] ?? 0, p.sizeNew?.[1] ?? 0) || 1;
  const box = (size) => `width:${((size?.[0] ?? w) / w) * 100}%;height:${((size?.[1] ?? h) / h) * 100}%`;
  const img = (path, size, label) => el('img', { src: compareImageUrl(id, path), alt: `${label}: ${p.id}`, draggable: false, loading: fit === 'inline' ? 'lazy' : 'eager', style: box(size) });
  const handle = el('div', { className: 'cmp-handle', tabIndex: keys ? 0 : -1 });
  handle.setAttribute('role', 'slider');
  handle.setAttribute('aria-label', 'Raja: vasemmalla vanha, oikealla uusi');
  const slider = el('div', { className: 'cmp-slider' },
    img(p.new, p.sizeNew, 'Uusi'),
    el('div', { className: 'cmp-oldclip' }, img(p.old, p.sizeOld, 'Vanha')),
    el('canvas', { className: 'cmp-marks' }), // drawn when the marks are first shown
    el('span', { className: 'cmp-tag old', textContent: 'Vanha' }),
    el('span', { className: 'cmp-tag new', textContent: 'Uusi' }),
    handle);
  slider.dataset.diff = p.diff ? compareImageUrl(id, p.diff) : '';
  slider.style.aspectRatio = `${w} / ${h}`;
  // A phone screen fits the height it is given; a web page fills the width and, when it is a long one, scrolls.
  const tall = fit === 'show' ? 'calc(100vh - 190px)' : '560px';
  const phone = p.id.startsWith('android/') || w < 900;
  slider.style.width = phone ? `min(100%, calc(${tall} * ${w / h}))` : fit === 'show' ? `min(100%, max(min(100%, 960px), calc(${tall} * ${w / h})))` : '100%';
  setSliderPos(slider, 50);
  const move = (ev) => {
    const r = slider.getBoundingClientRect();
    setSliderPos(slider, ((ev.clientX - r.left) / r.width) * 100);
  };
  slider.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    slider.classList.remove('sweep');
    slider.setPointerCapture(ev.pointerId);
    move(ev);
    slider.addEventListener('pointermove', move);
  });
  slider.addEventListener('lostpointercapture', () => slider.removeEventListener('pointermove', move));
  slider.addEventListener('animationend', (ev) => { if (ev.animationName === 'cmp-sweep') slider.classList.remove('sweep'); });
  if (keys) {
    handle.addEventListener('keydown', (ev) => {
      const now = Number(slider.dataset.pos);
      const step = ev.shiftKey ? 1 : 5;
      const to = { ArrowLeft: now - step, ArrowRight: now + step, Home: 0, End: 100 }[ev.key];
      if (to === undefined) return;
      ev.preventDefault();
      slider.classList.remove('sweep');
      setSliderPos(slider, to);
    });
  }
  return slider;
}

function setSliderPos(slider, pos) {
  const v = Math.round(Math.min(100, Math.max(0, pos)) * 10) / 10;
  slider.dataset.pos = v;
  slider.style.setProperty('--pos', `${v}%`);
  slider.querySelector('.cmp-handle').setAttribute('aria-valuenow', Math.round(v));
}

/** The demo effect: the divider wipes from all old to all new and settles in the middle (CSS animation cmp-sweep). */
function sweepSlider(slider) {
  if (!slider.isConnected) return;
  setSliderPos(slider, 50);
  slider.classList.remove('sweep');
  void slider.offsetWidth; // restart the animation
  slider.classList.add('sweep');
}

/** Shows or hides the changed pixels as a pulsing red layer over both screenshots. */
function setSliderMarks(slider, on) {
  const marks = slider.querySelector('.cmp-marks');
  if (on && !marks.dataset.drawn && slider.dataset.diff) {
    marks.dataset.drawn = '1';
    drawMarks(marks, slider.dataset.diff);
  }
  slider.classList.toggle('marks', on && !!slider.dataset.diff);
  return slider.classList.contains('marks');
}

/**
 * Paints the changed pixels of a diff image (pixelmatch's pure red) onto `canvas` and leaves the rest transparent,
 * so the marks show on a light and a dark page alike (blending the diff image itself hides them on a dark one).
 */
async function drawMarks(canvas, url) {
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { return; }
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = frame.data;
  for (let i = 0; i < px.length; i += 4) {
    const changed = px[i] > 200 && px[i + 1] < 80 && px[i + 2] < 80;
    px[i] = 255; px[i + 1] = 45; px[i + 2] = 85; px[i + 3] = changed ? 220 : 0;
  }
  ctx.putImageData(frame, 0, 0);
}

/** Resolves when both screenshots are ready to draw (or failed), so the sweep shows them and not a blank box. */
const sliderLoaded = (slider) => Promise.all([...slider.querySelectorAll('img')].map((i) => i.decode().catch(() => {})));

/** A checkpoint only one version has (`m` from diff.json's `missing`): its one screenshot, labelled as such. */
function compareSingle(id, m, { fit = 'inline' } = {}) {
  const label = m.has === 'old' ? 'Vain vanhassa' : 'Vain uudessa';
  const box = el('div', { className: `cmp-single ${fit}` },
    el('img', { src: compareImageUrl(id, `${m.id}.${m.has}.png`), alt: `${label}: ${m.id}`, draggable: false, loading: fit === 'inline' ? 'lazy' : 'eager' }),
    el('span', { className: `cmp-tag ${m.has}`, textContent: label }));
  box.addEventListener('animationend', (ev) => { if (ev.animationName === 'cmp-reveal') box.classList.remove('reveal'); });
  return box;
}

/** The demo effect of a lone screenshot: it is drawn in from the left (CSS animation cmp-reveal). */
function revealSingle(box) {
  if (!box.isConnected) return;
  box.classList.remove('reveal');
  void box.offsetWidth;
  box.classList.add('reveal');
}

/** Plays the effect that fits: the sweep of a slider, the reveal of a lone screenshot. */
const playCompare = (box) => (box.classList.contains('cmp-single') ? revealSingle(box) : sweepSlider(box));

/** A picture in the card plays its effect once, the first time it comes into view, unless the system asks for less motion. */
const sweepWhenSeen = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    sweepWhenSeen.unobserve(e.target);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) sliderLoaded(e.target).then(() => playCompare(e.target));
  }
}, { threshold: 0.35 });

/** A lone screenshot in the card, with the replay and the presentation buttons like a pair has. */
function compareSingleView(id, m, onShow) {
  const single = compareSingle(id, m);
  const replay = el('button', { type: 'button', textContent: '↻ Toista', title: 'Piirrä näkymä uudelleen esiin' });
  replay.addEventListener('click', () => revealSingle(single));
  const bar = el('div', { className: 'cmp-bar' }, el('span', { className: 'muted', textContent: m.has === 'old' ? 'Tämä näkymä on vain vanhassa versiossa.' : 'Tämä näkymä on vain uudessa versiossa.' }), replay);
  if (onShow) {
    const b = el('button', { type: 'button', textContent: '▶ Esitä', title: 'Avaa tämä ero esitystilaan' });
    b.addEventListener('click', onShow);
    bar.append(b);
  }
  sweepWhenSeen.observe(single);
  return el('div', { className: 'cmp-view' }, bar, single);
}

/** A pair in the card: the slider, or old, new and diff side by side. `onShow` opens it in the presentation. */
function comparePairView(id, p, onShow) {
  if (!p.old || !p.new) return comparePairSide(id, p);
  const slider = compareSlider(id, p);
  let side = null;
  const body = el('div', {}, slider);
  const btn = (text, title) => el('button', { type: 'button', textContent: text, title });
  const slideBtn = btn('Liukusäädin', 'Vedä rajaa: vasemmalla vanha, oikealla uusi');
  const sideBtn = btn('Rinnakkain', 'Vanha, uusi ja ero vierekkäin');
  const marksBtn = btn('Korosta erot', 'Muuttuneet pikselit punaisella');
  const replay = btn('↻ Toista', 'Pyyhkäise vanhasta uuteen');
  marksBtn.setAttribute('aria-pressed', 'false');
  const mode = (m) => {
    slideBtn.classList.toggle('on', m === 'slider');
    sideBtn.classList.toggle('on', m === 'side');
    marksBtn.hidden = replay.hidden = m !== 'slider';
    body.replaceChildren(m === 'slider' ? slider : (side ??= comparePairSide(id, p)));
  };
  slideBtn.addEventListener('click', () => mode('slider'));
  sideBtn.addEventListener('click', () => mode('side'));
  marksBtn.addEventListener('click', () => {
    const on = setSliderMarks(slider, !slider.classList.contains('marks'));
    marksBtn.classList.toggle('on', on);
    marksBtn.setAttribute('aria-pressed', String(on));
  });
  replay.addEventListener('click', () => sweepSlider(slider));
  if (!p.diff) marksBtn.disabled = true;
  const bar = el('div', { className: 'cmp-bar' }, el('div', { className: 'chips' }, slideBtn, sideBtn), marksBtn, replay);
  if (onShow) {
    const b = btn('▶ Esitä', 'Avaa tämä ero esitystilaan');
    b.addEventListener('click', onShow);
    bar.append(b);
  }
  mode('slider');
  sweepWhenSeen.observe(slider);
  return el('div', { className: 'cmp-view' }, bar, body);
}

// ---- the presentation: the differences one at a time on the full screen, each one sweeping from old to new ----
const cmpShow = document.getElementById('cmpshow');
let pres = null; // { id, card, data, findings, pairs, i (-1 = the summary slide), marks }

function openCompareShow(id, data, start = -1) {
  const findings = [...data.findings].sort(byFindingRank);
  pres = { id, card: allCards.find((x) => x.id === id), data, findings, pairs: new Map(data.pairs.map((p) => [p.id, p])), missing: new Map(data.missing.map((m) => [m.id, m])), i: Math.min(start, findings.length - 1), marks: false };
  setShowMarks(false);
  paintShowSlide(0);
  cmpShow.showModal();
  document.getElementById(pres.i < pres.findings.length - 1 ? 'cs-next' : 'cs-close').focus();
}

function setShowMarks(on) {
  pres.marks = on;
  const b = document.getElementById('cs-marks');
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  const slider = document.querySelector('#cs-stage .cmp-slider');
  if (slider) setSliderMarks(slider, on);
}

function goShow(i) {
  if (!pres) return;
  const to = Math.max(-1, Math.min(pres.findings.length - 1, i));
  if (to === pres.i) return;
  const dir = Math.sign(to - pres.i);
  pres.i = to;
  paintShowSlide(dir);
}

/** The opening slide: what was compared and how many differences of each kind were found. */
function showSummary() {
  const { card, data, findings } = pres;
  const olds = Object.entries(card?.compareWith ?? {}).map(([repo, ref]) => `${repo} @ ${/^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref}`).join(', ');
  const changed = data.pairs.filter((p) => p.diffPixels > 0).length;
  const counts = Object.keys(FINDING_CATEGORY).map((k) => [k, findings.filter((f) => f.category === k).length]).filter(([, n]) => n);
  const tiles = counts.map(([k, n], i) => el('div', { className: `cs-count c-${k}`, style: `--i:${i}` }, el('b', { textContent: n }), el('span', { textContent: FINDING_CATEGORY[k] })));
  return el('div', { className: 'cs-intro' },
    el('div', { className: 'kicker', textContent: 'UI-vertailu' }),
    el('h1', { textContent: card?.title ?? 'UI-vertailu' }),
    el('div', { className: 'cs-versions' },
      el('span', { className: 'cs-ver old', textContent: `Vanha${olds ? ': ' + olds : ''}` }),
      el('span', { className: 'cs-arrow', textContent: '→' }),
      el('span', { className: 'cs-ver new', textContent: `Uusi: ${card?.baseBranch ?? 'kohdehaara'}` })),
    el('div', { className: 'cs-counts' }, el('div', { className: 'cs-count total', style: '--i:0' }, el('b', { textContent: findings.length }), el('span', { textContent: findings.length === 1 ? 'ero' : 'eroa' })), ...tiles.map((t, i) => { t.style.setProperty('--i', i + 1); return t; })),
    el('div', { className: 'muted', textContent: `${data.pairs.length} kuvaparia, joista ${changed} eroaa pikseleiltään${data.missing.length ? `, ${data.missing.length} vain toisessa versiossa` : ''}` }),
    findings.length ? el('div', { className: 'cs-hint', textContent: 'Paina → aloittaaksesi' }) : el('div', { className: 'cs-hint', textContent: 'Eroja ei ole vielä kirjattu.' }));
}

function paintShowSlide(dir) {
  const s = pres;
  const f = s.i >= 0 ? s.findings[s.i] : null;
  const stage = document.getElementById('cs-stage');
  const text = document.getElementById('cs-text');
  cmpShow.classList.toggle('intro', !f);
  document.getElementById('cs-count').textContent = f ? `${s.i + 1} / ${s.findings.length}` : '';
  document.getElementById('cs-title').textContent = f ? `${f.id} ${f.title}` : 'Yhteenveto';
  document.getElementById('cs-tags').replaceChildren(...(f ? [
    el('span', { className: `cmp-cat c-${f.category}`, textContent: FINDING_CATEGORY[f.category] }),
    el('span', { className: `cmp-sev s-${f.severity}`, textContent: FINDING_SEVERITY[f.severity] }),
  ] : []));
  document.getElementById('cs-prev').disabled = s.i < 0;
  document.getElementById('cs-next').disabled = s.i >= s.findings.length - 1;
  const pair = f?.pair ? s.pairs.get(f.pair) : null;
  const canSlide = !!(pair?.old && pair?.new);
  const only = !pair && f?.pair ? s.missing.get(f.pair) : null; // a view only one version has
  document.getElementById('cs-replay').disabled = !canSlide && !only;
  document.getElementById('cs-marks').disabled = !canSlide || !pair.diff;
  let picture = null;
  if (!f) stage.replaceChildren(showSummary());
  else if (canSlide) {
    picture = compareSlider(s.id, pair, { fit: 'show', keys: false });
    setSliderMarks(picture, s.marks);
    stage.replaceChildren(picture);
  } else if (only) {
    picture = compareSingle(s.id, only, { fit: 'show' });
    stage.replaceChildren(picture);
  } else stage.replaceChildren(el('div', { className: 'cs-noimage muted', textContent: 'Tähän eroon ei liity kuvaparia.' }));
  text.replaceChildren(...(f ? [
    el('div', { className: 'muted', textContent: [f.platform, f.screen].filter(Boolean).join(' · ') }),
    el('p', { className: 'cs-desc', textContent: f.description }),
    f.cause ? el('p', {}, el('strong', { textContent: 'Syy: ' }), document.createTextNode(f.cause)) : '',
    pair ? el('div', { className: 'muted', textContent: `${pair.id} · muuttuneita pikseleitä ${(pair.diffRatio * 100).toFixed(2)} %` }) : '',
    only ? el('div', { className: 'muted', textContent: `${only.id} · vain ${only.has === 'old' ? 'vanhassa' : 'uudessa'} versiossa` }) : '',
  ] : []));
  stage.style.setProperty('--dir', `${dir < 0 ? -48 : dir > 0 ? 48 : 0}px`);
  for (const box of [stage, text]) {
    box.scrollTop = 0;
    box.classList.remove('cs-enter');
    void box.offsetWidth;
    box.classList.add('cs-enter');
  }
  document.getElementById('cs-dots').replaceChildren(...[null, ...s.findings].map((x, k) => {
    const d = el('button', { type: 'button', className: `${x ? 'c-' + x.category : 'start'}${k - 1 === s.i ? ' on' : ''}`, title: x ? `${x.id} ${x.title}` : 'Yhteenveto', ariaLabel: x ? x.id : 'Yhteenveto' });
    d.addEventListener('click', () => goShow(k - 1));
    return d;
  }));
  if (picture) sliderLoaded(picture).then(() => playCompare(picture));
  // The next slide's screenshots start loading now, so stepping through stays quick.
  const nextId = s.findings[s.i + 1]?.pair;
  const next = s.pairs.get(nextId);
  const nextOnly = s.missing.get(nextId);
  for (const path of [next?.old, next?.new, nextOnly && `${nextOnly.id}.${nextOnly.has}.png`]) if (path) new Image().src = compareImageUrl(s.id, path);
}

document.getElementById('cs-prev').addEventListener('click', () => goShow(pres.i - 1));
document.getElementById('cs-next').addEventListener('click', () => goShow(pres.i + 1));
document.getElementById('cs-close').addEventListener('click', () => cmpShow.close());
document.getElementById('cs-marks').addEventListener('click', () => setShowMarks(!pres.marks));
document.getElementById('cs-replay').addEventListener('click', () => { const p = document.querySelector('#cs-stage .cmp-slider, #cs-stage .cmp-single'); if (p) playCompare(p); });
const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
document.getElementById('cs-full').addEventListener('click', toggleFullscreen);
// On the document: a click on the picture leaves the focus on the page body, outside the dialog.
document.addEventListener('keydown', (ev) => {
  if (!cmpShow.open || !pres || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const act = {
    ArrowRight: () => goShow(pres.i + 1), PageDown: () => goShow(pres.i + 1),
    ArrowLeft: () => goShow(pres.i - 1), PageUp: () => goShow(pres.i - 1),
    Home: () => goShow(-1), End: () => goShow(pres.findings.length - 1),
    ' ': () => document.getElementById('cs-replay').click(),
    e: () => !document.getElementById('cs-marks').disabled && setShowMarks(!pres.marks),
    f: toggleFullscreen,
  }[ev.key.length === 1 ? ev.key.toLowerCase() : ev.key];
  if (!act) return;
  ev.preventDefault();
  act();
});
cmpShow.addEventListener('close', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  document.getElementById('cs-stage').replaceChildren();
  pres = null;
});

async function loadCompare() {
  const box = document.getElementById('d-compare');
  const id = openId;
  box.dataset.shown = '1';
  box.replaceChildren(el('h3', { textContent: 'Erolista' }), el('div', { className: 'muted', textContent: 'Haetaan…' }));
  let d;
  try { d = await api(`/api/cards/${id}/compare`); }
  catch (e) { delete box.dataset.shown; toast(e.message); return paintCompareButton({ compare: true }); }
  if (id !== openId) return;
  const again = el('button', { type: 'button', textContent: 'Päivitä' });
  again.addEventListener('click', () => loadCompare());
  const present = el('button', { type: 'button', className: 'primary', textContent: '▶ Esitys', title: 'Erot yksi kerrallaan koko näytöllä' });
  present.addEventListener('click', () => openCompareShow(id, d));
  const parts = [el('h3', { textContent: 'Erolista' }), el('div', { className: 'row', style: 'margin-bottom:6px' }, again, d.findings.length ? present : '')];
  const pairs = new Map(d.pairs.map((p) => [p.id, p]));
  const missing = new Map(d.missing.map((m) => [m.id, m]));
  if (!d.findings.length && !d.pairs.length) parts.push(el('div', { className: 'muted', textContent: 'Ei vielä tuloksia. Agentti kirjoittaa kuvat ja erolistan vertailun edetessä.' }));
  const counts = Object.keys(FINDING_CATEGORY).map((k) => [k, d.findings.filter((f) => f.category === k).length]).filter(([, n]) => n);
  if (counts.length) parts.push(el('div', { className: 'muted', textContent: counts.map(([k, n]) => `${FINDING_CATEGORY[k]}: ${n}`).join(' · ') }));
  for (const [i, f] of [...d.findings].sort(byFindingRank).entries()) {
    const head = el('div', { className: 'cmp-head' },
      el('span', { className: `cmp-cat c-${f.category}`, textContent: FINDING_CATEGORY[f.category] }),
      el('span', { className: `cmp-sev s-${f.severity}`, textContent: FINDING_SEVERITY[f.severity] }),
      el('strong', { textContent: `${f.id} ${f.title}` }),
      el('span', { className: 'muted', textContent: [f.platform, f.screen].filter(Boolean).join(' · ') }));
    const item = el('div', { className: 'cmp-finding' }, head, el('div', { className: 'pre', textContent: `${f.description}${f.cause ? `\nSyy: ${f.cause}` : ''}` }));
    if (f.pair && pairs.has(f.pair)) item.append(comparePairView(id, pairs.get(f.pair), () => openCompareShow(id, d, i)));
    else if (f.pair && missing.has(f.pair)) item.append(compareSingleView(id, missing.get(f.pair), () => openCompareShow(id, d, i)));
    parts.push(item);
  }
  const changed = d.pairs.filter((p) => p.diffPixels > 0).sort((a, b) => b.diffRatio - a.diffRatio);
  if (d.pairs.length) {
    const all = el('details', {}, el('summary', { textContent: `Kaikki kuvaparit: ${d.pairs.length}, joista ${changed.length} eroaa${d.missing.length ? `, ${d.missing.length} vain toisessa versiossa` : ''}` }));
    for (const p of [...changed, ...d.pairs.filter((x) => !x.diffPixels)]) {
      const pair = el('details', {}, el('summary', { textContent: `${(p.diffRatio * 100).toFixed(2)} %  ${p.id}` }));
      pair.addEventListener('toggle', () => { if (pair.open && pair.children.length === 1) pair.append(comparePairView(id, p)); }); // images load when opened
      all.append(pair);
    }
    for (const m of d.missing) all.append(el('div', { className: 'muted', textContent: `Vain ${m.has === 'old' ? 'vanhassa' : 'uudessa'}: ${m.id}` }));
    parts.push(all);
  }
  box.replaceChildren(...parts);
}

// ---- card detail: what the agent changed ----
function diffLineClass(line) {
  if (line.startsWith('diff --git')) return 'file';
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'del';
  return '';
}

function paintDiffButton(run) {
  const box = document.getElementById('d-diff');
  if (!run?.worktrees?.length || run.kind === 'research') return box.replaceChildren(); // research changes no code
  if (box.dataset.shown) return; // keep an opened diff while the run data keeps polling
  const b = el('button', { type: 'button', textContent: 'Näytä muutokset' });
  b.addEventListener('click', () => loadDiff());
  box.replaceChildren(el('h3', { textContent: 'Muutokset' }), b);
}

async function loadDiff() {
  const box = document.getElementById('d-diff');
  const id = openId;
  box.dataset.shown = '1';
  box.replaceChildren(el('h3', { textContent: 'Muutokset' }), el('div', { className: 'muted', textContent: 'Haetaan…' }));
  let d;
  try { d = await api(`/api/cards/${id}/diff`); }
  catch (e) { delete box.dataset.shown; toast(e.message); return paintDiffButton({ worktrees: [1] }); }
  if (id !== openId) return;
  const parts = [el('h3', { textContent: 'Muutokset' })];
  const refresh_ = el('button', { type: 'button', textContent: 'Päivitä', style: 'margin-bottom:6px' });
  refresh_.addEventListener('click', () => loadDiff());
  parts.push(refresh_);
  for (const r of d.repos) {
    parts.push(el('div', { className: 'muted', textContent: `${r.repo}: ${r.branch}${r.base ? ` (vs. ${r.base})` : ''}` }));
    if (r.gone) { parts.push(el('div', { className: 'muted', textContent: 'Työkansio on siivottu pois (kortti on valmis).' })); continue; }
    if (r.error) { parts.push(el('div', { className: 'err pre', textContent: r.error })); continue; }
    if (!r.patch) { parts.push(el('div', { className: 'muted', textContent: 'Ei muutoksia.' })); continue; }
    parts.push(el('div', { className: 'pre', textContent: r.stat, style: 'margin-top:4px' }));
    parts.push(el('div', { className: 'diff' }, ...r.patch.split('\n').map((line) => el('div', { className: diffLineClass(line), textContent: line || ' ' }))));
    if (r.truncated) parts.push(el('div', { className: 'muted', textContent: 'Diff on lyhennetty. Katso loput terminaalista.' }));
  }
  box.replaceChildren(...parts);
}

// ---- card detail: refinement ----
const detail = document.getElementById('detail');
let openId = null, refineJson = '', es = null, pollTimer = null;

function setDetailMeta(c) {
  paintDeps(c);
  const meta = document.getElementById('d-meta');
  meta.textContent = `${kindLabel(c) ? `${kindLabel(c)} · ` : ''}${LABELS[c.status]}${phaseInfo.cards[c.id] ? ` (${phaseInfo.cards[c.id].label})` : ''} · ${PRIO[c.priority]}${c.repos.length ? ' · ' + c.repos.join(', ') : ''}${c.baseBranch ? ` → ${c.baseBranch}` : ''}${cardTokens(c.id)}`;
  if (/^https:\/\//.test(c.workItem?.url ?? '')) { // taken from Azure Boards: the ticket the team sees
    meta.append(' · ', el('a', { href: c.workItem.url, target: '_blank', rel: 'noopener', textContent: `Boards: ${c.workItem.type || 'tiketti'} #${c.workItem.id}` }));
  }
  paintWorkItem(c);
  paintBase(c);
  paintIntegration(c);
}

// ---- the card's Azure Boards work item: its state there, and giving it back or marking it done ----

/** Read from Boards once per card and column, so the page's polling does not ask Azure DevOps every few seconds. */
async function paintWorkItem(c, { force = false } = {}) {
  const box = document.getElementById('d-workitem');
  if (!c.workItem) { box.dataset.key = ''; return box.replaceChildren(); }
  const key = `${c.id}|${c.status}`;
  if (box.dataset.key === key && !force) return;
  box.dataset.key = key;
  box.replaceChildren(el('div', { className: 'muted', textContent: 'Boards: haetaan tilaa…' }));
  let w;
  try { w = await api(`/api/cards/${c.id}/workitem`); } catch (e) {
    if (box.dataset.key === key) box.replaceChildren(el('div', { className: 'muted', textContent: `Boards: tilaa ei saatu (${e.message})` }));
    return;
  }
  if (box.dataset.key !== key) return; // another card or column by now
  const parts = [el('div', { className: 'muted', textContent: `Boards: ${w.state}${w.assignedTo ? ` · ${w.mine ? 'sinulla' : w.assignedTo}` : ' · ei kenelläkään'}` })];
  const row = el('div', { className: 'row', style: 'margin-top:4px' });
  if (w.complete) {
    const b = el('button', { type: 'button', className: 'primary', textContent: `Merkitse Boardsissa: ${w.state} → ${w.complete}` });
    b.addEventListener('click', async () => {
      if (!(await confirmBox({ title: 'Merkitse tiketti valmiiksi', text: `${w.type} #${w.id} "${w.title}" siirretään Boardsissa tilaan ${w.complete}. Tiimi näkee muutoksen.`, ok: `Siirrä tilaan ${w.complete}` }))) return;
      b.disabled = true;
      try { await api(`/api/cards/${c.id}/workitem/complete`, { method: 'POST', body: {} }); toast(`#${w.id} on nyt ${w.complete}`); } catch (e) { toast(e.message); }
      paintWorkItem(c, { force: true });
    });
    row.append(b);
  }
  if (w.release) {
    const b = el('button', { type: 'button', className: c.status === 'archive' ? 'primary' : '', textContent: 'Vapauta tiketti Boardsissa' });
    b.addEventListener('click', async () => {
      if (!(await releaseWorkItem(c, w))) return;
      paintWorkItem(c, { force: true });
    });
    row.append(b);
  }
  if (row.children.length) parts.push(row);
  box.replaceChildren(...parts);
}

/** What releasing does, in words: who loses it and which state it goes back to. */
const releaseText = (w) => [w.release.unassign ? 'poistetaan sinulta' : '', w.release.state ? `siirretään takaisin tilaan ${w.release.state}` : ''].filter(Boolean).join(' ja ');

/** Gives a card's work item back to the team in Boards, once the person agrees. true when it was released. */
async function releaseWorkItem(c, w) {
  if (!(await confirmBox({
    title: 'Vapauta tiketti',
    text: `${w.type} #${w.id} "${w.title}" ${releaseText(w)} Boardsissa, jotta tiimi näkee sen olevan vapaa. Kortti itse ei muutu.`,
    ok: 'Vapauta',
  }))) return false;
  try {
    await api(`/api/cards/${c.id}/workitem/release`, { method: 'POST', body: {} });
    toast(`#${w.id} vapautettu Boardsissa`);
    return true;
  } catch (e) { toast(e.message); return false; }
}

/** After a card taken from Boards is archived undone: offers to give its work item back, when there is anything to undo. */
async function offerRelease(c) {
  if (!c.workItem || c.status === 'done') return;
  const w = await api(`/api/cards/${c.id}/workitem`).catch(() => null);
  if (w?.release) await releaseWorkItem(c, w);
}

// Where a card's base branch can still change: the work forks from it when it starts (the server says the same).
const BASE_EDITABLE = ['inbox', 'refining', 'ready', 'needs_input'];

/**
 * The cards this card waits for: editable until its work starts (a later change would decide nothing), else listed.
 * Redrawn only when the card's dependencies or column change, so a half-made edit is kept while the page polls.
 */
function paintDeps(c) {
  const box = document.getElementById('d-deps');
  const deps = cardDeps(c);
  const key = `${c.id}|${c.status}|${JSON.stringify(deps)}`;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (c.project) return box.replaceChildren();
  if (!BASE_EDITABLE.includes(c.status) && c.status !== 'archive') {
    return box.replaceChildren(...(deps.length ? [el('h3', { textContent: 'Riippuvuudet' }), ...deps.map((d) => el('div', { textContent: dependencyText(d) }))] : []));
  }
  const save = el('button', { type: 'button', textContent: 'Tallenna riippuvuudet', disabled: true });
  const editor = depsEditor({ value: deps, exclude: c.id, onChange: () => { save.disabled = JSON.stringify(editor.get()) === JSON.stringify(deps); } });
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const updated = await api(`/api/cards/${c.id}`, { method: 'PATCH', body: { deps: editor.get() } });
      Object.assign(c, updated);
      toast(updated.deps.length ? `Riippuvuuksia: ${updated.deps.length}` : 'Riippuvuudet poistettu');
      await refresh(true);
    } catch (e) {
      toast(e.message);
      save.disabled = false;
    }
  });
  box.replaceChildren(el('h3', { textContent: 'Riippuvuudet' }), editor.el, el('div', { className: 'row', style: 'margin-top:6px' }, save),
    el('div', { className: 'hint', textContent: 'Kortti odottaa kaikkia näitä kortteja. "Toteutus valmis" = kortti on Done; "suunnitelma hyväksytty" = sen suunnitelma on hyväksytty, joten tämän voi suunnitella rinnakkain.' }));
}

/** The card's base branch, editable until its work starts; redrawn only when that changes, so typing is kept. */
function paintBase(c) {
  const box = document.getElementById('d-base');
  const key = `${c.id}|${c.status}|${c.baseBranch ?? ''}`;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  // Started: the run shows where the work goes. An integration forks from the base its merged cards forked from.
  if (!c.repos.length || !BASE_EDITABLE.includes(c.status) || c.integration) return box.replaceChildren();
  const input = el('input', { value: c.baseBranch ?? '', placeholder: 'projektin kohdehaara tai repon oletushaara', autocomplete: 'off', style: 'max-width:320px' });
  const save = el('button', { type: 'button', textContent: 'Tallenna', disabled: true });
  input.addEventListener('input', () => { save.disabled = input.value.trim() === (c.baseBranch ?? ''); });
  save.addEventListener('click', async () => {
    save.disabled = true;
    save.textContent = 'Tarkistetaan…';
    try {
      const updated = await api(`/api/cards/${c.id}`, { method: 'PATCH', body: { baseBranch: input.value.trim() || null } });
      Object.assign(c, updated);
      setDetailMeta(c);
      toast(updated.baseBranch ? `Kohdehaara: ${updated.baseBranch}` : 'Kohdehaara: projektin tai repon oletus');
    } catch (e) {
      toast(e.message);
      save.disabled = false;
      save.textContent = 'Tallenna';
    }
  });
  box.replaceChildren(el('h3', { textContent: 'Kohdehaara' }), el('div', { className: 'row', style: 'gap:6px' }, input, save),
    el('div', { className: 'hint', textContent: 'Haara, josta agentin työhaara tehdään ja johon pull request tai hyväksytty työ menee. Tyhjä = projektin kohdehaara, muuten repon oletushaara. Voi vaihtaa, kunnes toteutus alkaa.' }));
}

function openDetail(id) {
  const project = allCards.find((x) => x.id === id)?.project;
  if (project) return openProjectDialog(project); // a planning card: its plan and tasks live in the project dialog
  openId = id;
  refineJson = '';
  runJson = '';
  document.getElementById('d-run').replaceChildren();
  delete document.getElementById('d-base').dataset.key; // drawn again for this card by setDetailMeta
  delete document.getElementById('d-deps').dataset.key;
  delete document.getElementById('d-integration').dataset.key;
  const diffBox = document.getElementById('d-diff');
  diffBox.replaceChildren();
  delete diffBox.dataset.shown;
  const compareBox = document.getElementById('d-compare');
  compareBox.replaceChildren();
  delete compareBox.dataset.shown;
  const c = allCards.find((x) => x.id === id);
  document.getElementById('d-title').textContent = c.title;
  setDetailMeta(c);
  document.getElementById('d-brief-sec').style.display = c.brief ? '' : 'none';
  document.getElementById('d-brief').textContent = c.brief;
  document.getElementById('live').replaceChildren();
  document.getElementById('d-refine').replaceChildren();
  document.getElementById('d-images').replaceChildren();
  detail.showModal();
  loadImages();
  es = new EventSource(`/api/cards/${id}/live`);
  es.onmessage = (ev) => { addLive(JSON.parse(ev.data)); };
  loadRefine();
  loadRun();
  pollTimer = setInterval(() => { loadRefine(); loadRun(); }, 2000);
}

detail.addEventListener('close', () => {
  es?.close(); es = null;
  clearInterval(pollTimer);
  openId = null;
  refresh(true);
});
document.getElementById('d-close').addEventListener('click', () => detail.close());

async function loadImages() {
  const id = openId;
  if (!id) return;
  try {
    const list = await api(`/api/cards/${id}/attachments`);
    if (id !== openId) return;
    document.getElementById('d-images').replaceChildren(...list.map((a) =>
      el('a', { href: a.url, target: '_blank', rel: 'noopener', title: a.name }, el('img', { src: a.url, alt: a.name }))));
  } catch (e) { toast(e.message); }
}
detail.addEventListener('paste', async (ev) => {
  const images = takeImages(ev);
  if (!images.length || !openId) return;
  const id = openId;
  for (const blob of images) await uploadImage(id, blob).catch((e) => toast(`Kuvaa ei tallennettu: ${e.message}`));
  loadImages();
});

// Click on the backdrop (outside the dialog box) closes the dialog. Both press and release must
// land on the backdrop, so selecting text and letting go outside does not close it.
for (const d of [dlg, detail, pdlg]) {
  let pressedOnBackdrop = false;
  d.addEventListener('mousedown', (ev) => { pressedOnBackdrop = ev.target === d; });
  d.addEventListener('click', (ev) => { if (ev.target === d && pressedOnBackdrop) d.close(); });
}

function addLive(e) {
  const box = document.getElementById('live');
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
  let text = '';
  if (e.kind === 'turn') text = `— vuoro ${e.turn} —`;
  else if (e.kind === 'tool') text = `${e.name}: ${e.summary}`;
  else if (e.kind === 'text') text = e.text;
  else if (e.kind === 'result') text = 'valmis';
  else if (e.kind === 'error') text = `virhe: ${e.message}`;
  else if (e.kind === 'thinking') text = `(miettii) ${e.text}`;
  else if (e.kind === 'user') text = `› ${e.text}`;
  else if (e.kind === 'output') return; // a tool's output: the Konsoli view shows it, here it would drown the rest
  else return;
  box.append(el('div', { textContent: e.agent && e.kind === 'tool' ? `▸ ${text}` : text, className: e.kind === 'error' ? 'err' : e.kind === 'thinking' ? 'muted' : '' }));
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function loadRefine() {
  if (!openId) return;
  try {
    const r = await api(`/api/cards/${openId}/refine`);
    const c = allCards.find((x) => x.id === openId);
    const json = JSON.stringify([r, c?.status]);
    if (json === refineJson) return; // keep typed answers while nothing changed
    refineJson = json;
    if (c) setDetailMeta(c);
    renderRefine(r, c);
  } catch (e) { toast(e.message); }
}

/** The popup for a 409 "confirm first" answer (see ConfirmationError): refining before the dependency is ready. */
function confirmDependency(data, cardId) {
  const c = allCards.find((x) => x.id === cardId);
  const until = (k) => (k === 'planned' ? 'suunnitelma on hyväksytty' : 'toteutus on valmis (Done)');
  const blockers = data.blockers ?? [{ ...data.blockedBy, kind: data.afterKind }];
  const list = blockers.map((b) => `• "${b.title}" (nyt ${LABELS[b.status] ?? b.status}): odottaa, kunnes ${until(b.kind)}`).join('\n');
  return confirmBox({
    title: blockers.length > 1 ? 'Riippuvuudet eivät ole vielä valmiita' : 'Riippuvuus ei ole vielä valmis',
    text: `"${c?.title ?? 'Kortti'}" riippuu korteista, jotka eivät ole valmiita:\n${list}\n\nAloitetaanko tarkennus silti?`,
    ok: 'Aloita tarkennus',
  });
}

/** A step forward: the dialog closes so the board shows where the card went; what happened is told in the command log. */
function advanced(message) {
  const title = allCards.find((c) => c.id === openId)?.title ?? '';
  detail.close(); // the close handler refreshes the board
  reply(`${message}${title ? `: ${title}` : ''}`);
  loadNext();
}

const ACT_DONE = { 'refine/start': 'Tarkennus aloitettu', 'refine/answer': 'Vastaus lähetetty tarkentajalle', 'refine/approve': 'Suunnitelma hyväksytty, työ jonossa (Ready)', 'refine/retry': 'Tarkennus käynnistetty uudelleen', 'research/start': 'Selvitys jonossa, agentti aloittaa kun paikka vapautuu' };

async function act(path, body) {
  let ok = false;
  try { await api(`/api/cards/${openId}/${path}`, { method: 'POST', body: body ?? {} }); ok = true; }
  catch (e) {
    if (e.status === 409 && e.data?.confirm && await confirmDependency(e.data, openId)) return act(path, { ...body, confirmed: true });
    if (e.status !== 409) toast(e.message);
  }
  if (ok) return advanced(ACT_DONE[path] ?? 'Tehty');
  await refresh(true);
  refineJson = '';
  await loadRefine();
}

function renderRefine(r, c) {
  const box = document.getElementById('d-refine');
  const parts = [];
  const canRefine = c && (c.status === 'inbox' || c.status === 'refining');

  if (r.state === 'running') {
    parts.push(el('section', {}, el('h3', { textContent: 'Tarkennus' }), el('div', { className: 'muted', textContent: `Käynnissä, vuoro ${r.turn}…` })));
  } else if (r.turn === 0 && canRefine && isCompareCard(c)) {
    // A comparison changes nothing either: its agent starts from the brief and the old versions.
    const b = el('button', { className: 'primary', textContent: 'Aloita vertailu' });
    b.addEventListener('click', () => act('research/start'));
    const olds = Object.entries(c.compareWith).map(([repo, ref]) => `${repo} @ ${ref}`).join(', ');
    const where = { web: 'selaimessa', android: 'Android-emulaattoreilla' };
    const on = (c.comparePlatforms ?? ['web', 'android']).map((p) => where[p]).join(' ja ');
    parts.push(el('section', {}, el('h3', { textContent: kindLabel(c) }),
      el('div', { className: 'muted', textContent: `Agentti ajaa vanhan version (${olds}) ja uuden version (${c.baseBranch ?? 'kohdehaara'}) rinnakkain ${on}, vertaa näkymät ja toiminnan ja kirjoittaa erolistan. Kerro kuvauksessa tarvittaessa, mitä näkymiä, rooleja tai polkuja vertaillaan. Android-vertailuja ajetaan yksi kerrallaan, web-vertailu voi edetä niiden rinnalla.` }), b));
  } else if (r.turn === 0 && canRefine && c.kind === 'research') {
    // A research card changes nothing, so it needs no plan: its agent starts from the brief.
    const b = el('button', { className: 'primary', textContent: 'Aloita selvitys' });
    b.addEventListener('click', () => act('research/start'));
    // Runtime testing: the agent also gets the project's development environment and may build, run and call the apps.
    const runtime = el('input', { type: 'checkbox', checked: Boolean(c.runtime) });
    runtime.addEventListener('change', async () => {
      runtime.disabled = true;
      try {
        await api(`/api/cards/${c.id}`, { method: 'PATCH', body: { runtime: runtime.checked } });
        toast(runtime.checked ? 'Ajonaikainen testaus päällä' : 'Ajonaikainen testaus pois');
        await refresh(true);
      } catch (e) { runtime.checked = !runtime.checked; toast(e.message); } finally { runtime.disabled = false; }
    });
    parts.push(el('section', {}, el('h3', { textContent: kindLabel(c) }),
      el('div', { className: 'muted', textContent: 'Agentti tutkii kuvauksen kysymyksen (koodi, historia, dokumentit, verkko) ja kirjoittaa raportin. Se ei muuta koodia, joten tarkennusta ja suunnitelmaa ei tarvita. Kirjoita kuvaukseen, mitä haluat tietää.' }),
      el('label', { style: 'display:block;margin:8px 0' }, runtime, ' Ajonaikainen testaus: kehitysympäristö (omat kannat ja portit), sovellusten build, ajo ja kutsut localhostissa'),
      b));
  } else if (r.turn === 0 && canRefine) {
    const b = el('button', { className: 'primary', textContent: 'Aloita tarkennus' });
    b.addEventListener('click', () => act('refine/start'));
    parts.push(el('section', {}, el('h3', { textContent: 'Tarkennus' }), b));
  }

  if (r.state === 'error') {
    const b = el('button', { textContent: 'Yritä uudelleen' });
    b.addEventListener('click', () => act('refine/retry'));
    parts.push(el('section', {}, el('div', { className: 'err pre', textContent: r.error }), b));
  }

  if (r.summary) parts.push(el('section', {}, el('h3', { textContent: 'Yhteenveto' }), el('div', { textContent: r.summary })));

  if (r.state !== 'running' && r.questions.length) {
    const inputs = {};
    const sec = el('section', {}, el('h3', { textContent: 'Kysymykset' }));
    for (const q of r.questions) {
      const box_ = el('div', { className: 'q' }, el('div', { className: 'qt', textContent: q.text }));
      const custom = el('input', { type: 'text', placeholder: 'Oma vastaus (ylikirjoittaa valinnan)' });
      const radios = q.options.map((o) => {
        const rb = el('input', { type: 'radio', name: `q-${q.id}`, value: o.label, checked: o.label === q.recommended });
        const text = el('span', {}, o.label);
        if (o.label === q.recommended) text.append(el('span', { className: 'rec', textContent: ' (suositus)' }));
        if (o.description) text.append(el('small', { textContent: o.description }));
        box_.append(el('label', {}, rb, text));
        return rb;
      });
      box_.append(custom, micButton(custom));
      inputs[q.id] = () => custom.value.trim() || radios.find((x) => x.checked)?.value || '';
      sec.append(box_);
    }
    const send = el('button', { className: 'primary', textContent: 'Lähetä vastaukset' });
    send.addEventListener('click', () => act('refine/answer', { answers: Object.fromEntries(Object.entries(inputs).map(([k, f]) => [k, f()])) }));
    sec.append(send);
    parts.push(sec);
  }

  if (r.plan) parts.push(el('section', {}, el('h3', { textContent: 'Suunnitelma' }), el('div', { className: 'pre', textContent: r.plan })));

  if (r.state === 'idle' && r.turn > 0 && !r.questions.length) {
    const msg = el('textarea', { placeholder: 'Lisäviesti tarkentajalle (valinnainen)', style: 'min-height:60px;width:100%' });
    const more = el('button', { textContent: 'Lähetä viesti' });
    more.addEventListener('click', () => msg.value.trim() ? act('refine/answer', { message: msg.value }) : toast('Kirjoita viesti ensin'));
    parts.push(el('section', {}, msg, el('div', { className: 'actions' }, micButton(msg), more)));
  }

  if (r.plan && c?.status === 'refining' && r.state !== 'running') {
    const go = el('button', { className: 'primary', textContent: r.ready ? 'Start work' : 'Start work (pakota)' });
    go.addEventListener('click', async () => {
      if (!r.ready && !(await confirmBox({ title: 'Suunnitelma ei ole valmis', text: 'Tarkentajalla on vielä kysymyksiä auki. Aloitetaanko työ silti?', ok: 'Aloita työ' }))) return;
      act('refine/approve', { force: !r.ready });
    });
    parts.push(el('section', {}, el('div', { className: 'row' }, go)));
  }

  box.replaceChildren(...parts);
}
