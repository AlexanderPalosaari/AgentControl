'use strict';
// Integration cards: the finished work of several cards in review merged into one branch per repository and tested
// together (see lib/integration.js). The dialog lists the cards that can be combined and shows what git foresees
// (which merge conflicts, which files several cards change) before the card is made.

const intDlg = document.getElementById('intdlg');
let intState = null; // { candidates, picked: Set<id>, preview, seq, error }

function setIntError(msg) { document.getElementById('int-error').textContent = msg ?? ''; }

/** Opens the dialog with these cards ticked (e.g. the card whose detail it was opened from). */
async function openIntegrationDialog(preselect = []) {
  if (detail.open) detail.close();
  intState = { candidates: null, picked: new Set(preselect), preview: null, seq: 0 };
  document.getElementById('int-name').value = '';
  document.getElementById('int-note').value = '';
  setIntError('');
  paintIntList();
  paintIntPreview();
  if (!intDlg.open) intDlg.showModal();
  try {
    intState.candidates = await api('/api/integrations/candidates');
    for (const id of [...intState.picked]) if (!intState.candidates.some((c) => c.id === id)) intState.picked.delete(id);
  } catch (e) {
    intState.candidates = [];
    setIntError(e.message);
  }
  paintIntList();
  previewIntegration();
}

const sharesRepo = (c, picked) => picked.some((p) => p.repos.some((r) => c.repos.some((x) => x.repo === r.repo)));

function paintIntList() {
  const box = document.getElementById('int-list');
  const list = intState?.candidates;
  if (!list) return box.replaceChildren(el('div', { className: 'muted', textContent: 'Haetaan kortteja…' }));
  if (list.length < 2) {
    return box.replaceChildren(el('div', { className: 'muted', textContent: 'Yhdistettäväksi tarvitaan vähintään kaksi valmista korttia Review-sarakkeessa (toteutuskortteja, joiden haarassa on omia committeja).' }));
  }
  // The cards that share a repository with the ticked ones first: those are the ones worth testing together.
  const picked = list.filter((c) => intState.picked.has(c.id));
  const shown = [...list].sort((a, b) => Number(sharesRepo(b, picked)) - Number(sharesRepo(a, picked)));
  box.replaceChildren(el('h3', { textContent: 'Kortit' }), ...shown.map((c) => {
    const cb = el('input', { type: 'checkbox', checked: intState.picked.has(c.id) });
    cb.addEventListener('change', () => {
      if (cb.checked) intState.picked.add(c.id); else intState.picked.delete(c.id);
      previewIntegration();
    });
    const where = c.repos.map((r) => `${r.repo}: ${r.commits} ${r.commits === 1 ? 'commit' : 'committia'}`).join(' · ');
    return el('label', { className: 'task' }, cb, el('div', { style: 'flex:1;min-width:0' },
      el('div', { textContent: c.title }),
      el('div', { className: 'muted', style: 'font-size:12.5px', textContent: `${c.integration ? 'integraatio · ' : ''}${where} · ${c.repos[0].branch}` })));
  }));
}

/** Asks the server what combining the ticked cards would do; a later answer wins over an earlier one. */
async function previewIntegration() {
  const seq = ++intState.seq;
  intState.preview = null;
  setIntError('');
  if (intState.picked.size < 2) return paintIntPreview();
  paintIntPreview('Lasketaan ennustetta…');
  try {
    const preview = await api('/api/integrations/preview', { method: 'POST', body: { cards: [...intState.picked] } });
    if (seq !== intState.seq) return;
    intState.preview = preview;
    paintIntPreview();
  } catch (e) {
    if (seq !== intState.seq) return;
    paintIntPreview();
    setIntError(e.message);
  }
}

function paintIntPreview(busy = null) {
  const box = document.getElementById('int-preview');
  const p = intState?.preview;
  const ready = Boolean(p) && !busy;
  for (const id of ['int-create', 'int-start']) document.getElementById(id).disabled = !ready;
  if (busy) return box.replaceChildren(el('div', { className: 'muted', textContent: busy }));
  if (!p) return box.replaceChildren(el('div', { className: 'muted', textContent: intState?.candidates?.length >= 2 ? 'Valitse vähintään kaksi korttia.' : '' }));
  const parts = [el('h3', { textContent: 'Yhdistämisjärjestys ja ennuste' })];
  for (const [repo, r] of Object.entries(p.repos)) {
    const f = p.forecast[repo];
    parts.push(el('div', { style: 'font-weight:600;margin-top:6px', textContent: `${repo} (pohja ${r.base})` }));
    for (const [i, s] of f.steps.entries()) {
      const bad = s.conflicts.length > 0;
      parts.push(el('div', { className: bad ? 'err' : '', textContent: `${i + 1}. ${s.title}${bad ? ` · ristiriita: ${s.conflicts.join(', ')}${s.approximate ? ' (arvio)' : ''}` : ' · yhdistyy siististi'}` }));
    }
    if (f.overlaps.length) {
      parts.push(el('details', { style: 'margin-top:4px' },
        el('summary', { className: 'muted', textContent: `${f.overlaps.length} tiedostoa, joita useampi kortti muuttaa (agentti tarkistaa ne yhdessä)` }),
        ...f.overlaps.map((o) => el('div', { className: 'muted mono', style: 'font-size:12.5px', textContent: `${o.file} · ${o.cards.join(', ')}` }))));
    }
  }
  const conflicts = Object.values(p.forecast).flatMap((f) => f.steps).filter((s) => s.conflicts.length).length;
  parts.push(el('div', { className: conflicts ? 'muted' : '', style: 'margin-top:6px', textContent: conflicts
    ? `AgentControl yhdistää haarat järjestyksessä ensimmäiseen ristiriitaan asti; agentti ratkaisee ristiriidat ja yhdistää loput.`
    : 'Kaikki haarat yhdistyvät ilman ristiriitoja. Agentti testaa kokonaisuuden.' }));
  box.replaceChildren(...parts);
}

async function createIntegration(start, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Luodaan…';
  setIntError('');
  try {
    const { card } = await api('/api/integrations', { method: 'POST', body: {
      cards: [...intState.picked], start,
      title: document.getElementById('int-name').value.trim(),
      note: document.getElementById('int-note').value.trim(),
    } });
    intDlg.close();
    toast(start ? 'Integraatiokortti on Readyssä: agentti aloittaa, kun paikka vapautuu' : 'Integraatiokortti on Inboxissa');
    await refresh(true);
    openDetail(card.id);
  } catch (e) {
    setIntError(e.message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

document.getElementById('int-close').addEventListener('click', () => intDlg.close());
document.getElementById('int-form').addEventListener('submit', (e) => e.preventDefault()); // Enter in a field must not close the dialog
document.getElementById('int-create').addEventListener('click', (e) => createIntegration(false, e.currentTarget));
document.getElementById('int-start').addEventListener('click', (e) => createIntegration(true, e.currentTarget));
intDlg.addEventListener('close', () => { intState = null; });

/** In a card's detail: what the integration combines, the integrations the card is in, and a way to start one. */
function paintIntegration(c) {
  const box = document.getElementById('d-integration');
  const inIt = allCards.filter((x) => x.integration?.cards?.some((k) => k.id === c.id));
  const canStart = c.status === 'review' && c.kind !== 'research';
  const key = `${c.id}|${c.status}|${inIt.map((x) => `${x.id}:${x.status}`).join(',')}`;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const link = (k) => {
    const card = allCards.find((x) => x.id === k.id);
    const a = el('a', { href: '#', textContent: card?.title ?? k.title });
    a.addEventListener('click', (e) => { e.preventDefault(); if (card) openDetail(card.id); });
    return el('div', {}, a, el('span', { className: 'muted', textContent: card ? ` · ${LABELS[card.status]}` : ' · poistettu' }));
  };
  const parts = [];
  if (c.integration) parts.push(el('h3', { textContent: 'Integraatio yhdistää' }), ...c.integration.cards.map(link));
  if (inIt.length) parts.push(el('h3', { textContent: 'Mukana integraatiossa' }), ...inIt.map(link));
  if (canStart) {
    const b = el('button', { type: 'button', textContent: 'Testaa yhdessä muiden korttien kanssa…', title: 'Yhdistää tämän ja valitsemiesi korttien työt yhdeksi haaraksi ja testaa ne yhdessä. Korttien omiin haaroihin ei kosketa.' });
    b.addEventListener('click', () => openIntegrationDialog([c.id]));
    parts.push(el('div', { className: 'row', style: 'margin-top:8px' }, b));
  }
  box.replaceChildren(...parts);
}
