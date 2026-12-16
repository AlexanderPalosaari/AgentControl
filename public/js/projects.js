'use strict';
// projects: new repository, source control, plan and task cards.
// Part of the page: these files are plain scripts that share one scope and load in the order listed in index.html.

// ---- projects: a new repository, where its source control lives, then a plan and task cards ----
const pdlg = document.getElementById('pdlg');
let projects = [], projectsJson = '', openProject = null, openProjectData = null, projectJson = '', projectTimer = null;
let projectBranches = null; // { name, repos }: where the open project's repositories stand, read when it opens and on "Päivitä"
const STEP_HINT = { remote: 'GitHub kesken', existing: '', describe: 'kuvaus puuttuu', planning: 'suunnitellaan…', review: 'suunnitelma valmis', done: '' };
const scLabel = (p) => p.sourceControl.kind === 'local' ? 'paikallinen repo' : p.sourceControl.kind === 'remote' ? (/dev\.azure\.com|visualstudio\.com/i.test(p.sourceControl.url) ? 'Azure DevOps' : 'etärepo') : p.sourceControl.pushed ? `GitHub ${p.sourceControl.fullName}` : 'GitHub (kesken)';
const modelLabel = (p) => [p.model, p.effort].filter(Boolean).join(' / ');
const setPError = (msg) => { document.getElementById('p-error').textContent = msg; };

async function loadProjects() {
  try {
    const next = await api('/api/projects');
    const json = JSON.stringify(next);
    if (json === projectsJson) return;
    projectsJson = json;
    projects = next;
    renderSettings();
    document.getElementById('projects-box').style.display = projects.length ? '' : 'none';
    const listed = [...projects].sort((a, b) => Number(a.hidden) - Number(b.hidden)); // the hidden ones last, so they never push a shown one out
    document.getElementById('projects').replaceChildren(...listed.slice(0, 8).map((p) => {
      const b = el('button', { type: 'button', className: `proj${p.hidden ? ' hid' : ''}`, title: `Lähdekoodi: ${p.path}\n${[scLabel(p), modelLabel(p), STEP_HINT[p.step]].filter(Boolean).join(' · ')}${p.activeAgents > 0 ? `\n${p.activeAgents} agenttia työstää projektia juuri nyt` : ''}${p.hidden ? '\nPiilotettu: kortit eivät näy muualla. Palauta näkyviin projektin asetuksista.' : ''}` },
        el('span', { className: `dot${p.activeAgents > 0 ? ' on' : ''}` }), el('span', { className: 'nm', textContent: p.name }),
        ...(p.hidden ? [el('span', { className: 'hd', textContent: 'piilotettu' })] : []),
        el('span', { className: 'ct', textContent: p.activeAgents > 0 ? String(p.activeAgents) : '' }));
      b.addEventListener('click', () => openProjectDialog(p.name));
      return b;
    }));
  } catch (e) { toast(e.message); }
}

function githubFields() {
  let saved = '';
  try { saved = localStorage.getItem('ac_gh_owner') ?? ''; } catch { /* storage unavailable: start empty */ }
  const owner = el('input', { type: 'text', placeholder: 'oma tili', maxLength: 39, value: saved, autocomplete: 'off' });
  const priv = el('input', { type: 'checkbox', checked: true });
  const node = el('div', {}, el('label', { className: 'f', textContent: 'GitHub-omistaja (käyttäjä tai organisaatio)' }), owner,
    el('label', { className: 'inline' }, priv, 'Yksityinen repo'));
  const value = () => {
    try { localStorage.setItem('ac_gh_owner', owner.value.trim()); } catch { /* not remembered: fine */ }
    return { kind: 'github', owner: owner.value.trim(), private: priv.checked };
  };
  return { node, owner, priv, value };
}

/**
 * Which language model and effort level the project's agents use (planner, refiners, implementation agents).
 * Empty = the default; a card's own choice still wins. The model is free text with the aliases as suggestions,
 * since a full model name works too.
 */
function modelFields({ model = null, effort = null } = {}, { disabled = false } = {}) {
  const modelInput = el('input', { type: 'text', placeholder: 'oletus', maxLength: 110, value: model ?? '', autocomplete: 'off', disabled });
  modelInput.setAttribute('list', 'p-models'); // `list` is read-only as a property
  const effortSelect = el('select', { disabled }, el('option', { value: '', textContent: 'oletus' }), ...meta.efforts.map((x) => el('option', { value: x, textContent: x })));
  effortSelect.value = effort ?? '';
  const node = el('div', {},
    el('datalist', { id: 'p-models' }, ...meta.models.map((m) => el('option', { value: m }))),
    el('div', { className: 'pair' },
      el('div', {}, el('label', { className: 'f', textContent: 'Kielimalli' }), modelInput),
      el('div', {}, el('label', { className: 'f', textContent: 'Effort' }), effortSelect)),
    el('div', { className: 'hint', textContent: 'Tyhjä = Claude Coden oletus. Koskee projektin suunnittelijaa, tarkentajia ja toteutusagentteja. Kortin oma valinta ohittaa tämän; automaattinen katselmointi käyttää omaa asetustaan.' }));
  return { node, value: () => ({ model: modelInput.value.trim(), effort: effortSelect.value }) };
}

/** The project's model, effort and branch prefix, changeable at every step. */
function settingsBox(p) {
  const planning = p.step === 'planning';
  const mf = modelFields(p, { disabled: planning });
  const prefix = el('input', { type: 'text', placeholder: 'ac/', maxLength: 50, value: p.branchPrefix ?? '', autocomplete: 'off', disabled: planning, style: 'max-width:200px' });
  const save = el('button', { type: 'button', textContent: 'Tallenna', disabled: planning, title: planning ? 'Odota, että suunnittelu valmistuu' : '' });
  save.addEventListener('click', async () => {
    if (!(await projectAct('settings', { ...mf.value(), branchPrefix: prefix.value.trim() }, save, 'Tallennetaan…'))) return;
    const note = document.getElementById('p-saved'); // the dialog was redrawn: say it worked on the new one
    if (note) { note.textContent = '✓ Tallennettu'; setTimeout(() => { note.textContent = ''; }, 2500); }
  });
  const hide = el('input', { type: 'checkbox', checked: p.hidden, disabled: planning });
  hide.addEventListener('change', async () => {
    hide.disabled = true;
    setPError('');
    try {
      await api(`/api/projects/${encodeURIComponent(p.name)}/hidden`, { method: 'POST', body: { hidden: hide.checked } });
      projectJson = '';
      loadProject();
      await Promise.all([loadProjects(), refresh(true), loadNext()]);
      paintLog(); // its lines of the project come and go with it
    } catch (e) { setPError(e.message); hide.checked = !hide.checked; hide.disabled = false; }
  });
  return el('div', {}, el('h3', { textContent: 'Malli ja effort' }), mf.node,
    el('h3', { textContent: 'Haarat' }), el('label', { className: 'f', textContent: 'Haaran etuliite' }), prefix,
    el('div', { className: 'hint', textContent: `Korttien haarat nimetään etuliite + kortin tunnus + otsikko, esim. ${p.branchPrefix ?? 'feature/'}c-abc123-lisaa-kirjautuminen. Tyhjä = ac/. Jo aloitetut kortit pysyvät haarassaan.` }),
    el('div', { className: 'actions' }, el('span', { id: 'p-saved', className: 'muted' }), save),
    el('label', { className: 'inline', style: 'margin-top:10px' }, hide, 'Piilota projekti'),
    el('div', { className: 'hint', textContent: 'Piilotetun projektin kortit eivät näy taululla, agenteissa, muutoksissa, riippuvuuksissa, "Sinun vuorosi" -listassa, tapahtumalokissa eikä Ohjaajalle. Projekti näkyy edelleen projektilistassa. Agentit ja tarkastukset jatkavat kuten ennenkin.' }));
}

const commits = (n) => `${n} commit${n === 1 ? '' : 'tia'}`;

/** A recipe's steps as the editor shows them: one command per line, "[Repo] command" for a repository's own. */
const stepsText = (steps) => (steps ?? []).map((s) => (s.repo ? `[${s.repo}] ${s.run}` : s.run)).join('\n');

/**
 * The project's development environment recipe: notes for its agents, and what makes each card an environment of its
 * own (ports, variables, setup and teardown commands). Saved as a whole; empty fields remove the recipe.
 */
function envBox(p) {
  const e = p.env ?? {};
  const busy = p.step === 'planning';
  const area = (value, rows, placeholder) => el('textarea', { value: value ?? '', rows, placeholder, spellcheck: false, style: 'width:100%;box-sizing:border-box;font: 12.5px/1.5 var(--mono)' });
  const notes = el('textarea', { value: e.notes ?? '', rows: 5, placeholder: 'Esim. "Aja dotnet build ja dotnet run aina lipulla -p:UseAppHost=false." Kaikki, mitä jokaisen agentin pitää tietää tästä koneesta ja projektista.', style: 'width:100%;box-sizing:border-box' });
  const ports = el('input', { type: 'text', value: (e.ports ?? []).join(', '), placeholder: 'api, web', autocomplete: 'off', spellcheck: false, style: 'width:100%;box-sizing:border-box' });
  const vars = area((e.vars ?? []).map((v) => `${v.name}=${v.value}`).join('\n'), 4, 'DBCredentials__ConnectionString=Host=localhost;Database=app_{key};Username=dev;Password=dev\nASPNETCORE_URLS=http://localhost:{port:api}');
  const setup = area(stepsText(e.setup), 4, '& "C:\\Program Files\\PostgreSQL\\17\\bin\\createdb.exe" -T app_template app_{key}\n[Backend] Copy-Item C:\\dev\\app.key {worktree}\\bin\\app.key');
  const teardown = area(stepsText(e.teardown), 2, '& "C:\\Program Files\\PostgreSQL\\17\\bin\\dropdb.exe" --if-exists app_{key}');
  const save = el('button', { type: 'button', textContent: 'Tallenna', disabled: busy });
  save.addEventListener('click', async () => {
    const body = { notes: notes.value, ports: ports.value, vars: vars.value, setup: setup.value, teardown: teardown.value };
    if (!(await projectAct('env', body, save, 'Tallennetaan…'))) return;
    const note = document.getElementById('env-saved');
    if (note) { note.textContent = '✓ Tallennettu'; setTimeout(() => { note.textContent = ''; }, 2500); }
  });
  const summary = e.setup || e.vars || e.ports
    ? `${e.setup?.length ?? 0} alustusvaihetta, ${e.vars?.length ?? 0} muuttujaa, ${e.ports?.length ?? 0} porttia${e.notes ? ', ohjeet' : ''}`
    : e.notes ? 'ohjeet agenteille' : 'ei määritelty';
  const box = el('details', { open: envOpen },
    el('summary', {}, el('h3', { textContent: 'Kehitysympäristö', style: 'display:inline' }), el('span', { className: 'muted', textContent: ` · ${summary}` })),
    el('div', { className: 'hint', textContent: 'Agentit työskentelevät rinnakkain samalla koneella, joten jokaisella kortilla pitää olla omat kannat, portit ja tiedostot. Resepti kertoo kerran, miten ne tehdään. Alustus ajetaan ennen kuin agentti aloittaa (toteutus ja UI-vertailu), purku kun kortti on Done tai arkistoitu. Komennot ajetaan tällä koneella (Windowsissa PowerShell) kortin työkansiossa.' }),
    el('label', { className: 'f', textContent: 'Ohjeet agenteille' }), notes,
    el('div', { className: 'hint', textContent: 'Menee jokaisen tämän projektin agentin ohjeisiin (myös tarkentajat), ennen koodikarttaa.' }),
    el('label', { className: 'f', textContent: 'Portit (nimet)' }), ports,
    el('label', { className: 'f', textContent: 'Ympäristömuuttujat (NIMI=arvo, yksi per rivi)' }), vars,
    el('label', { className: 'f', textContent: 'Alustus (yksi komento per rivi)' }), setup,
    el('label', { className: 'f', textContent: 'Purku' }), teardown,
    el('div', { className: 'hint', textContent: 'Paikkamerkit: {key} kortin eristysavain (esim. ac_k123), {card}, {cardDir}, {port:nimi}, {worktree} (vaiheen repon tai kortin ensimmäinen työkansio), {worktree:Repo}. "[Repo] komento" ajetaan sen repon työkansiossa ja vain, jos kortti muuttaa sitä repoa. Älä laita tähän tuotannon tunnuksia: muuttujat näkyvät agentille ja kortin tiedoissa.' }),
    el('div', { className: 'actions' }, el('span', { id: 'env-saved', className: 'muted' }), save));
  box.addEventListener('toggle', () => { envOpen = box.open; }); // the view is redrawn after saving: stay open
  return box;
}
let envOpen = false;

/** One repository's branch in words: the branch, how it relates to the base branch and to its upstream, uncommitted files. */
function branchText(r) {
  const parts = [r.branch ? `haara ${r.branch}` : r.head ? `ei haaraa (irrallinen HEAD ${r.head})` : 'ei committeja'];
  if (r.base && r.ahead != null && !(r.upstream === r.base)) {
    parts.push(r.ahead === 0 && r.behind === 0 ? `sama kuin ${r.base}`
      : r.ahead === 0 ? `kaikki jo ${r.base}:ssa, joka on ${commits(r.behind)} edellä`
      : `${commits(r.ahead)}, joita ${r.base} ei sisällä${r.behind ? `; ${r.base} on ${commits(r.behind)} edellä` : ''}`);
  }
  if (r.branch && !r.upstream) parts.push('ei etähaaraa');
  else if (r.upstream) parts.push(r.toPush || r.toPull ? [r.toPush ? `${commits(r.toPush)} pushaamatta` : '', r.toPull ? `${commits(r.toPull)} hakematta (${r.upstream})` : ''].filter(Boolean).join(', ') : `ajan tasalla: ${r.upstream}`);
  if (r.changed) parts.push(`${r.changed} tiedosto${r.changed === 1 ? '' : 'a'} commitoimatta`);
  return parts.join(' · ');
}

/** Where each repository of the project stands, with a button that fetches the remote and reads it again. */
function branchesBox(p) {
  if (projectBranches?.name !== p.name) { // first drawn: read them once (a new or just-added project gets here too)
    projectBranches = { name: p.name, repos: null };
    loadBranches(p.name);
  }
  const repos = projectBranches.repos;
  const box = el('div', { style: 'margin-top:6px' });
  if (!repos) return box.append(el('div', { className: 'muted', textContent: 'Luetaan haaroja…' })), box;
  for (const r of repos) {
    if (p.workspace) box.append(el('div', { className: 'mono', style: 'margin-top:8px;font-weight:600', textContent: r.repo }));
    box.append(targetPicker(p, r),
      el('div', { className: 'muted', textContent: 'Kansio tällä koneella (ei vaikuta siihen, mihin kortit menevät):' }),
      el('div', {}, branchText(r)), branchSwitch(p, r));
  }
  const again = el('button', { type: 'button', textContent: 'Päivitä', title: 'Hakee etärepon tilan (git fetch) ja lukee haarat uudelleen. Mitään ei muuteta.', style: 'margin-top:6px' });
  again.addEventListener('click', () => loadBranches(p.name, { fetch: true, button: again }));
  box.append(again);
  return box;
}

/** A repository's branch picker: switches its folder to another branch (and pulls it when that is a fast-forward). */
function branchSwitch(p, r) {
  const pick = el('select', { style: 'max-width:280px' }, ...(r.switchable ?? []).map((b) => el('option', { value: b, textContent: b, selected: b === r.branch })));
  if (!r.branch) pick.prepend(el('option', { value: '', textContent: '(ei haaraa)', selected: true }));
  const go = el('button', { type: 'button', textContent: 'Vaihda haara', disabled: true, title: r.changed ? 'Repossa on commitoimattomia muutoksia: commitoi tai stashaa ne ensin' : 'Vaihtaa repon kansion valittuun haaraan ja hakee sen etärepon uudet commitit' });
  pick.addEventListener('change', () => { go.disabled = !pick.value || pick.value === r.branch || r.changed > 0; });
  go.addEventListener('click', async () => {
    go.disabled = pick.disabled = true;
    go.textContent = 'Vaihdetaan…';
    setPError('');
    try {
      const repos = await api(`/api/projects/${encodeURIComponent(p.name)}/branches`, { method: 'POST', body: { repo: r.repo, branch: pick.value } });
      if (openProject !== p.name) return;
      projectBranches = { name: p.name, repos };
      projectJson = '';
      loadProject();
    } catch (e) {
      setPError(e.message);
      go.disabled = pick.disabled = false;
      go.textContent = 'Vaihda haara';
    }
  });
  return el('div', { className: 'row', style: 'gap:6px;margin:2px 0 6px' }, pick, go);
}

/**
 * The branch the repository's new cards fork from and whose pull requests go into (a card's own choice wins).
 * Empty = the repository's default branch. The server checks that the branch exists.
 */
function targetPicker(p, r) {
  const listId = `p-targets-${r.repo}`;
  const input = el('input', { type: 'text', value: r.target ?? '', placeholder: `oletushaara${r.base && !r.target ? ` (${r.base})` : ''}`, autocomplete: 'off', maxLength: 200, style: 'max-width:280px' });
  input.setAttribute('list', listId); // `list` is read-only as a property
  const save = el('button', { type: 'button', textContent: 'Aseta', disabled: true, title: 'Uudet kortit tehdään tästä haarasta ja niiden pull requestit menevät siihen. Jo aloitetut kortit pysyvät haarassaan.' });
  input.addEventListener('input', () => { save.disabled = input.value.trim() === (r.target ?? ''); });
  save.addEventListener('click', async () => {
    save.disabled = input.disabled = true;
    save.textContent = 'Tarkistetaan…';
    setPError('');
    try {
      const repos = await api(`/api/projects/${encodeURIComponent(p.name)}/base`, { method: 'POST', body: { repo: r.repo, branch: input.value.trim() } });
      if (openProject !== p.name) return;
      projectBranches = { name: p.name, repos };
      projectJson = '';
      loadProject();
    } catch (e) {
      setPError(e.message);
      save.disabled = input.disabled = false;
      save.textContent = 'Aseta';
    }
  });
  const options = [...new Set([r.target, r.branch, ...(r.switchable ?? [])].filter(Boolean))];
  const box = el('div', { style: 'margin:2px 0 8px' },
    el('div', { className: 'muted', textContent: 'Korttien kohdehaara: kortit tehdään tästä haarasta ja niiden pull requestit menevät siihen' }),
    el('datalist', { id: listId }, ...options.map((b) => el('option', { value: b }))),
    el('div', { className: 'row', style: 'gap:6px' }, input, save));
  // The folder is on a branch the cards do not go to: easy to mistake the one for the other, so offer it.
  const goesTo = r.target ?? r.base?.replace(/^origin\//, '');
  if (r.branch && goesTo && r.branch !== goesTo) {
    const use = el('button', { type: 'button', textContent: `Käytä haaraa ${r.branch}` });
    use.addEventListener('click', () => { input.value = r.branch; save.disabled = false; save.click(); });
    box.append(el('div', { className: 'hint', style: 'margin-top:4px' },
      `Kansio on haarassa ${r.branch}, mutta kortit menevät haaraan ${goesTo}. `, use));
  }
  return box;
}

async function loadBranches(name, { fetch = false, button = null } = {}) {
  if (button) { button.disabled = true; button.textContent = 'Haetaan…'; }
  try {
    const repos = await api(`/api/projects/${encodeURIComponent(name)}/branches${fetch ? '?fetch=1' : ''}`);
    if (openProject !== name) return;
    projectBranches = { name, repos };
    projectJson = ''; // redraw with them
    loadProject();
  } catch (e) {
    setPError(e.message);
    if (button) { button.disabled = false; button.textContent = 'Päivitä'; }
    else if (projectBranches?.name === name) { projectBranches.repos = []; projectJson = ''; loadProject(); } // leave the button to try again
  }
}

/** The answer to "where is this project's code?", shown at the top of every project step. */
function sourceControlBox(p) {
  const sc = p.sourceControl;
  const box = el('div', { className: 'where' }, p.workspace
    ? el('div', {}, el('b', { textContent: 'Reposet: ' }), ...p.workspaceRepos.map((r) => el('div', { className: 'mono', textContent: `${r.name} — ${r.path}` })))
    : el('div', {}, el('b', { textContent: 'Lähdekoodi: ' }), el('span', { textContent: `git-repo ${p.path}` })));
  if (p.step !== 'remote') box.append(branchesBox(p)); // before the first push a new GitHub project has nothing to compare
  if (p.workspace) {
    if (sc.kind === 'remote') box.append(el('div', {}, el('b', { textContent: 'Etärepo: ' }), sc.url)); // cloned from an Azure DevOps organization
    return box;
  }
  if (sc.kind === 'local') {
    box.append(el('div', { className: 'muted', textContent: 'Ei etärepoa: koodi on vain tällä koneella.' }));
    if (p.step !== 'planning' && !p.imported) { // an added repository's branch is not necessarily main, which is what gets pushed
      const move = el('button', { type: 'button', textContent: 'Vie GitHubiin…', style: 'margin-top:6px' });
      move.addEventListener('click', () => {
        const gf = githubFields();
        const go = el('button', { type: 'button', className: 'primary', textContent: 'Luo GitHub-repo ja pushaa' });
        go.addEventListener('click', () => projectAct('source-control', { sourceControl: gf.value() }, go, 'Luodaan ja pushataan…'));
        move.replaceWith(el('div', {}, gf.node, el('div', { className: 'actions' }, go)));
      });
      box.append(move);
    }
  } else if (sc.kind === 'remote') {
    box.append(el('div', {}, el('b', { textContent: 'Etärepo: ' }), sc.url));
  } else if (sc.pushed) {
    const link =/^https:\/\//.test(sc.url ?? '') ? el('a', { href: sc.url, target: '_blank', rel: 'noopener', textContent: sc.fullName }) : el('span', { textContent: sc.fullName });
    box.append(el('div', {}, el('b', { textContent: 'Etärepo: ' }), 'GitHub ', link, el('span', { className: 'muted', textContent: sc.private == null ? '' : sc.private ? ' (yksityinen)' : ' (julkinen)' })));
  } else {
    box.append(el('div', {}, el('b', { textContent: 'Etärepo: ' }), `GitHub ${sc.fullName ?? `${sc.owner || 'oma tili'}/${p.name}`}, ei vielä valmis`));
  }
  return box;
}

function openProjectDialog(name = null, { existing = false } = {}) {
  for (const d of [dlg, detail]) if (d.open) d.close(); // a command can open a project from another dialog
  openProject = name;
  openProjectData = null;
  projectJson = '';
  projectBranches = null;
  setPError('');
  if (name) loadProject(); else if (existing) renderAddExisting(); else renderNewProject();
  if (!pdlg.open) pdlg.showModal();
  clearInterval(projectTimer);
  projectTimer = setInterval(loadProject, 2000);
}
pdlg.addEventListener('close', () => { clearInterval(projectTimer); openProject = null; openProjectData = null; loadProjects(); refresh(true); });
document.getElementById('p-close').addEventListener('click', () => pdlg.close());
document.getElementById('new-project').addEventListener('click', () => openProjectDialog(null));
document.getElementById('add-project').addEventListener('click', () => openProjectDialog(null, { existing: true }));

async function loadProject() {
  if (!openProject) return;
  try {
    const name = encodeURIComponent(openProject);
    const p = await api(`/api/projects/${name}`);
    if (p.imported) p.map = await api(`/api/projects/${name}/map`).catch(() => null); // the code map of an existing project
    if (hasCode(p)) p.auditState = await api(`/api/projects/${name}/audit`).catch(() => null);
    if (hasCode(p)) p.lessonsState = await api(`/api/projects/${name}/lessons`).catch(() => null);
    showProject(p);
  } catch (e) { setPError(e.message); }
}

/** The code map of an existing project: explored once, remembered, and given to every agent of the project. */
function exploreBox(p) {
  const m = p.map;
  const box = el('div', {}, el('h3', { textContent: 'Koodikartta' }));
  if (!m) return box;
  const start = (full, button, busy) => async () => {
    button.disabled = true;
    button.textContent = busy;
    setPError('');
    try { await api(`/api/projects/${encodeURIComponent(p.name)}/explore`, { method: 'POST', body: { full } }); projectJson = ''; loadProject(); loadProjects(); }
    catch (e) { setPError(e.message); button.disabled = false; }
  };
  const age = (r) => (r.behind == null ? 'ei tutkittu' : r.behind === 0 ? 'ajan tasalla' : `${r.behind} committia uudempi`);
  if (m.state === 'running') {
    box.append(el('div', { textContent: 'Tutkija lukee koodia. Se kestää muutaman minuutin, ja työ jatkuu taustalla, vaikka sulkisit ikkunan.' }));
    if (m.activity) box.append(el('div', { className: 'muted', style: 'font: 12.5px/1.5 var(--mono); margin-top:6px', textContent: m.activity }));
    return box;
  }
  if (m.error) box.append(el('div', { className: 'err pre', textContent: m.error }));
  if (m.state === 'none' || m.state === 'error') {
    const go = el('button', { type: 'button', className: 'primary', textContent: 'Tutki projekti' });
    go.addEventListener('click', start(false, go, 'Käynnistetään…'));
    box.append(el('div', { textContent: 'Projektia ei ole vielä tutkittu. Tutkija lukee koodin (vain luku) ja kirjoittaa kartan: rakenteen, komennot, käytännöt' + (p.workspace ? ' ja sen, miten reposet puhuvat keskenään' : '') + '. Kartta annetaan jokaiselle projektin agentille (tarkentaja, toteutus' + (p.workspace ? ', suunnittelija' : '') + '), joten ne eivät tutki samoja asioita joka kortilla uudelleen.' }),
      el('div', { className: 'actions' }, go));
    return box;
  }
  box.append(el('div', { textContent: `Tutkittu ${stamp(m.exploredAt)}. Kartta annetaan jokaiselle projektin agentille.` }),
    el('div', { className: 'muted', textContent: m.repos.map((r) => `${r.name}: ${age(r)}`).join(' · ') }));
  const row = el('div', { className: 'actions' });
  const all = el('button', { type: 'button', textContent: 'Tutki kaikki uudelleen', title: 'Lukee kaikki repot alusta' });
  all.addEventListener('click', start(true, all, 'Käynnistetään…'));
  const upd = el('button', { type: 'button', className: m.stale ? 'primary' : '', textContent: m.stale ? 'Päivitä kartta' : 'Tarkista muutokset', title: 'Lukee vain ne repot, joihin on tullut uusia committeja, ja vain muuttuneet kohdat' });
  upd.addEventListener('click', start(false, upd, 'Käynnistetään…'));
  row.append(all, upd);
  box.append(row, el('details', { style: 'margin-top:8px' }, el('summary', { textContent: 'Näytä kartta' }), el('div', { className: 'pre', style: 'margin-top:4px;max-height:320px;overflow:auto', textContent: m.text })));
  return box;
}

/** Whether the project has code to audit: an added folder, or a new project whose tasks have been made. */
const hasCode = (p) => p.imported || p.step === 'done';

const SEVERITY_LABEL = { critical: 'kriittinen', high: 'korkea', medium: 'keskitaso', low: 'matala' };
const SEVERITY_COLOR = { critical: 'var(--high)', high: 'var(--high)', medium: 'var(--muted)', low: 'var(--muted)' };
const CHECK_LABEL = { ran: '✓ ajettu', unavailable: '✗ ei asennettu', failed: '✗ ei tulosta', skipped: '– ohitettu' };

/**
 * The project's vulnerability audit: on/off and the interval in minutes (the project is then audited by itself),
 * a button to audit now, and the latest findings. A read-only agent does the audit; nothing is changed in the code.
 */
function auditBox(p) {
  const a = p.auditState;
  const box = el('div', {}, el('h3', { textContent: 'Haavoittuvuustarkastus' }));
  if (!a) return box;
  const busy = a.state === 'running';
  const on = el('input', { type: 'checkbox', checked: a.enabled });
  const every = el('input', { type: 'number', min: 5, max: 525600, step: 1, value: a.everyMin, style: 'width:110px' });
  const save = el('button', { type: 'button', textContent: 'Tallenna', disabled: p.step === 'planning' });
  save.addEventListener('click', async () => {
    if (!(await projectAct('audit', { enabled: on.checked, everyMin: Number(every.value) }, save, 'Tallennetaan…'))) return;
    const note = document.getElementById('a-saved');
    if (note) { note.textContent = '✓ Tallennettu'; setTimeout(() => { note.textContent = ''; }, 2500); }
  });
  const now = el('button', { type: 'button', textContent: busy ? 'Tarkastetaan…' : 'Tarkasta nyt', disabled: busy, title: 'Käynnistää tarkastuksen heti, vaikka ajastus olisi pois päältä' });
  now.addEventListener('click', () => projectAct('audit/run', {}, now, 'Käynnistetään…'));
  box.append(
    el('label', { className: 'inline' }, on, 'Tarkasta projektin haavoittuvuudet automaattisesti'),
    el('label', { className: 'f', textContent: 'Aikaväli (minuuttia)' }), every,
    el('div', { className: 'hint', textContent: 'Lukuagentti käy läpi koodin ja riippuvuudet (vain luku) ja kirjaa löydökset tähän. Pienin aikaväli on 5 min; 60 = tunti, 1440 = vuorokausi. Jokainen tarkastus kuluttaa tokeneita.' }),
    el('div', { className: 'actions' }, el('span', { id: 'a-saved', className: 'muted' }), now, save));
  if (busy) {
    box.append(el('div', { textContent: 'Tarkastaja lukee koodia. Työ jatkuu taustalla, vaikka sulkisit ikkunan.' }));
    if (a.activity) box.append(el('div', { className: 'muted', style: 'font: 12.5px/1.5 var(--mono); margin-top:6px', textContent: a.activity }));
    return box;
  }
  if (a.error) box.append(el('div', { className: 'err pre', textContent: a.error }));
  if (a.enabled && a.nextAt) box.append(el('div', { className: 'muted', textContent: `Seuraava tarkastus ${stamp(a.nextAt)}` }));
  if (!a.checkedAt) return box;
  const c = a.counts;
  box.append(el('div', { textContent: `Tarkastettu ${stamp(a.checkedAt)}: ${a.findings.length ? ['critical', 'high', 'medium', 'low'].filter((s) => c[s]).map((s) => `${c[s]} ${SEVERITY_LABEL[s]}`).join(', ') : 'ei löydöksiä'}.` }));
  if (a.summary) box.append(el('div', { className: 'muted', textContent: a.summary }));
  if (a.checks?.length) {
    // Which dependency checkers ran: a check that could not run means those dependencies were only read by eye.
    const missed = a.checks.filter((x) => x.result !== 'ran').length;
    box.append(el('details', { style: 'margin-top:6px', open: missed > 0 },
      el('summary', { textContent: `Riippuvuustarkistukset: ${a.checks.length - missed}/${a.checks.length} ajettu` }),
      ...a.checks.map((x) => el('div', { className: x.result === 'ran' ? 'muted' : '' },
        el('span', { textContent: `${CHECK_LABEL[x.result] ?? x.result} ` }), el('span', { className: 'mono', textContent: x.tool }),
        el('span', { className: 'muted', textContent: ` · ${x.ecosystem}${x.where ? ` · ${x.where}` : ''}${x.note ? ` · ${x.note}` : ''}` })))));
  }
  for (const f of a.findings) {
    box.append(el('details', { style: 'margin-top:6px' },
      el('summary', {}, el('b', { style: `color:${SEVERITY_COLOR[f.severity]}`, textContent: `[${SEVERITY_LABEL[f.severity]}] ` }), f.title,
        f.file ? el('span', { className: 'muted mono', textContent: ` ${f.repo ? `${f.repo}: ` : ''}${f.file}${f.line ? `:${f.line}` : ''}` }) : '',
        f.card ? el('span', { className: 'muted', textContent: ' · kortti tehty' }) : ''),
      el('div', { className: 'pre', style: 'margin-top:4px', textContent: f.description }),
      f.fix ? el('div', { className: 'pre muted', textContent: `Korjaus: ${f.fix}` }) : '',
      el('div', { className: 'actions' }, findingTicketButton(f))));
  }
  return box;
}

// ---- what the project's agents have learned (see lib/lessons.js) ----
const lessonEdits = new Map(); // lesson id -> the person's wording while they edit it, kept across the view's redraws

/**
 * Lessons proposed from the project's cards (review findings, the person's corrections, pull request comments):
 * accept (as written or reworded) or reject each. Accepted ones go to every agent of the project with the notes.
 */
function lessonsBox(p) {
  const s = p.lessonsState;
  const box = el('div', {}, el('h3', { textContent: 'Opitut käytännöt' }));
  if (!s) return box;
  const busy = s.state === 'running';
  const proposed = s.lessons.filter((l) => l.state === 'proposed');
  const accepted = s.lessons.filter((l) => l.state === 'accepted');
  const dropped = s.lessons.filter((l) => l.state === 'rejected' || l.state === 'retired');
  box.append(el('div', { className: 'hint', textContent: `AgentControl lukee projektin korttien katselmointilöydökset, korjauksesi ja PR-kommentit ja ehdottaa niistä toistuvia käytäntöjä. Hyväksytyt annetaan jokaiselle projektin agentille (tarkentaja ja toteutus) muistiinpanojen rinnalla.${s.auto ? ` Oppiminen käynnistyy itsestään aina ${s.threshold} uuden kortin jälkeen.` : ''}` }));
  const now = el('button', { type: 'button', textContent: busy ? 'Opitaan…' : 'Opi korteista nyt', disabled: busy, title: 'Lukee projektin viimeisimmät kortit (enintään 30) ja ehdottaa käytäntöjä. Yksi pieni tekoälykutsu.' });
  now.addEventListener('click', () => lessonsAct('lessons/run', {}, now, 'Käynnistetään…'));
  box.append(el('div', { className: 'muted', textContent: `${s.lastRunAt ? `Viimeksi opittu ${stamp(s.lastRunAt)}` : 'Ei vielä opittu'} · uusia kortteja sen jälkeen ${s.pending}${s.auto ? `/${s.threshold}` : ''}` }),
    el('div', { className: 'actions' }, now));
  if (busy) box.append(el('div', { textContent: 'Luetaan kortteja ja etsitään toistuvia asioita. Työ jatkuu taustalla, vaikka sulkisit ikkunan.' }));
  if (s.error) box.append(el('div', { className: 'err pre', textContent: s.error }));
  for (const l of proposed) {
    const text = el('textarea', { value: lessonEdits.get(l.id) ?? l.text, style: 'min-height:60px;width:100%' });
    text.addEventListener('input', () => lessonEdits.set(l.id, text.value));
    const ok = el('button', { type: 'button', className: 'primary', textContent: 'Hyväksy' });
    ok.addEventListener('click', async () => { if (await lessonsAct('lessons/decide', { id: l.id, decision: 'accept', text: text.value }, ok, 'Tallennetaan…')) lessonEdits.delete(l.id); });
    const no = el('button', { type: 'button', textContent: 'Hylkää' });
    no.addEventListener('click', async () => { if (await lessonsAct('lessons/decide', { id: l.id, decision: 'reject' }, no, 'Tallennetaan…')) lessonEdits.delete(l.id); });
    box.append(el('div', { className: 'task', style: 'display:block' },
      el('div', { style: 'font-weight:600;margin-bottom:4px', textContent: 'Ehdotus (voit muokata ennen hyväksymistä)' }), text,
      el('div', { className: 'muted', style: 'font-size:12.5px;margin-top:4px', textContent: `Miksi: ${l.why}${l.cards.length ? ` (${l.cards.length} ${l.cards.length === 1 ? 'kortti' : 'korttia'})` : ''}` }),
      el('div', { className: 'actions' }, no, ok)));
  }
  if (accepted.length) {
    box.append(el('div', { style: 'font-weight:600;margin-top:8px', textContent: `Käytössä (${accepted.length})` }));
    for (const l of accepted) {
      const off = el('button', { type: 'button', textContent: 'Poista käytöstä', title: 'Agentit eivät enää saa tätä, eikä sitä ehdoteta uudelleen' });
      off.addEventListener('click', () => lessonsAct('lessons/decide', { id: l.id, decision: 'retire' }, off, 'Tallennetaan…'));
      box.append(el('div', { className: 'task' }, el('div', { style: 'flex:1;min-width:0', textContent: l.text }), off));
    }
  }
  if (dropped.length) {
    box.append(el('details', { style: 'margin-top:6px' }, el('summary', { className: 'muted', textContent: `Hylätyt (${dropped.length}): näitä ei ehdoteta uudelleen` }),
      ...dropped.map((l) => el('div', { className: 'muted', textContent: `– ${l.text}` }))));
  }
  return box;
}

/** A lessons action: the answer is the lessons state, so the whole project view is read again. */
async function lessonsAct(path, body, button, busyText) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  setPError('');
  try {
    await api(`/api/projects/${encodeURIComponent(openProject)}/${path}`, { method: 'POST', body });
    projectJson = '';
    await loadProject();
    loadNext();
    return true;
  } catch (e) {
    setPError(e.message);
    button.disabled = false;
    button.textContent = label;
    return false;
  }
}

/** A finding's card: a button that makes it (into the inbox, to be refined like any card), or opens it once made. */
function findingTicketButton(f) {
  if (f.card) {
    const open = el('button', { type: 'button', textContent: 'Avaa kortti' });
    open.addEventListener('click', async () => { pdlg.close(); await refresh(true); openDetail(f.card.id); });
    return open;
  }
  const make = el('button', { type: 'button', textContent: 'Tee kortti', title: 'Tekee löydöksestä kortin Inboxiin: kuvaus, sijainti ja korjausehdotus kortin kuvaukseksi, prioriteetti vakavuuden mukaan' });
  make.addEventListener('click', () => projectAct('audit/ticket', { finding: f.id }, make, 'Tehdään…'));
  return make;
}

// ---- Azure Boards: the team shares its tickets there; this board takes the ones the person chooses ----
// Kept outside the dialog's redraws (the project view is drawn again whenever the project changes), so the list, the
// filter and the ticks stay while the person is choosing.
let boards = null; // { project, data, loading, error, picked: Set<id>, filter, repos: Set<name>, result }
const isAzdoProject = (p) => p.sourceControl?.kind === 'remote' && /dev\.azure\.com|visualstudio\.com/i.test(p.sourceControl.url ?? '');

function boardsBox(p) {
  if (boards?.project !== p.name) boards = { project: p.name, data: null, loading: false, error: '', picked: new Set(), filter: '', repos: new Set(), result: null };
  const box = el('div', { id: 'boards-box' });
  paintBoards(box);
  return box;
}

async function loadBoards() {
  const b = boards;
  b.loading = true;
  b.error = '';
  paintBoards();
  try {
    b.data = await api(`/api/projects/${encodeURIComponent(b.project)}/workitems`);
    const open = new Set(b.data.items.filter((w) => !w.card).map((w) => w.id));
    for (const id of b.picked) if (!open.has(id)) b.picked.delete(id);
  } catch (e) {
    b.error = e.message;
  }
  b.loading = false;
  if (boards === b) paintBoards();
}

function paintBoards(box = document.getElementById('boards-box')) {
  const b = boards;
  if (!box || !b) return;
  const head = el('div', { className: 'actions', style: 'justify-content:space-between;margin-top:0' }, el('h3', { textContent: 'Azure Boards', style: 'margin:0' }));
  const fetchBtn = el('button', { type: 'button', textContent: b.loading ? 'Haetaan…' : b.data ? 'Päivitä' : 'Hae tiketit', disabled: b.loading });
  fetchBtn.addEventListener('click', () => { b.result = null; loadBoards(); });
  head.append(fetchBtn);
  const parts = [head, el('div', { className: 'hint', textContent: 'Tiimi jakaa tiketit Boardsissa. Lista näyttää avoimet tiketit, jotka ovat vapaita tai jo sinun. "Ota työn alle" osoittaa valitut sinulle Boardsissa, siirtää aloittamattomat työn alla -tilaan (esim. Doing) ja tekee niistä kortit Inboxiin. Ota vain sen verran kuin aloitat pian: muut näkevät Boardsissa, että tiketti on sinulla.' })];
  if (b.error) parts.push(el('div', { className: 'err pre', textContent: b.error }));
  if (b.result) {
    const r = b.result;
    if (r.taken.length) parts.push(el('div', { className: 'where', textContent: `Otettu työn alle: ${r.taken.map((t) => `#${t.id} (${t.state})`).join(', ')}. Kortit ovat Inboxissa.` }));
    for (const f of r.failed) parts.push(el('div', { className: 'err', textContent: `#${f.id}: ${f.error}` }));
  }
  if (!b.data) { box.replaceChildren(...parts); return; }

  const items = b.data.items;
  const filter = el('input', { type: 'search', value: b.filter, placeholder: 'Suodata: numero, otsikko, tagi, tyyppi, P1… (sanat rajaavat yhdessä)', autocomplete: 'off', spellcheck: false, style: 'width:100%;box-sizing:border-box' });
  const list = el('div', { style: 'max-height:360px;overflow:auto;margin-top:6px' });
  const go = el('button', { type: 'button', className: 'primary' });
  const count = () => { go.textContent = `Ota työn alle (${b.picked.size})`; go.disabled = !b.picked.size || b.loading; };
  const paintList = () => {
    const words = b.filter.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = items.filter((w) => {
      const text = `#${w.id} ${w.title} ${w.type} ${w.priority != null ? `p${w.priority}` : ''} ${w.state} ${w.tags.join(' ')} ${w.parent?.title ?? ''} ${w.repos.join(' ')}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    const row = (w) => {
      const facts = [w.type, w.priority != null ? `P${w.priority}` : '', w.state, w.tags.join(', '), w.parent?.title ? `kuuluu: ${w.parent.title}` : '', w.repos.length ? `→ ${w.repos.join(', ')}` : 'ei repoa tässä projektissa'].filter(Boolean).join(' · ');
      const title = el('span', {}, el('a', { href: w.url, target: '_blank', rel: 'noopener', textContent: `#${w.id}` }), ` ${w.title}`, el('small', { textContent: facts }));
      if (w.card) {
        const open = el('button', { type: 'button', textContent: 'Avaa kortti', style: 'margin-left:auto' });
        open.addEventListener('click', async () => { pdlg.close(); await refresh(true); openDetail(w.card.id); });
        return el('div', { className: 'choice', style: 'cursor:default' }, el('span', { textContent: '✓', title: 'Tiketistä on jo kortti' }), title, open);
      }
      const box = el('input', { type: 'checkbox', checked: b.picked.has(w.id), disabled: !w.repos.length });
      box.addEventListener('change', () => { if (box.checked) b.picked.add(w.id); else b.picked.delete(w.id); count(); });
      return el('label', { className: 'choice' }, box, title);
    };
    const mine = shown.filter((w) => w.mine);
    const free = shown.filter((w) => !w.mine);
    list.replaceChildren(
      ...(mine.length ? [el('div', { className: 'muted', textContent: `Sinun (${mine.length})` }), ...mine.map(row)] : []),
      el('div', { className: 'muted', style: mine.length ? 'margin-top:10px' : '', textContent: `Vapaat (${free.length})` }), ...free.map(row),
      ...(shown.length ? [] : [el('div', { className: 'muted', textContent: items.length ? 'Suodatin ei osu yhteenkään tikettiin.' : 'Ei avoimia tikettejä, jotka olisivat vapaita tai sinun.' })]));
  };
  filter.addEventListener('input', () => { b.filter = filter.value; paintList(); });

  const repoBoxes = b.data.repos.map((name) => {
    const cb = el('input', { type: 'checkbox', checked: b.repos.has(name) });
    cb.addEventListener('change', () => { if (cb.checked) b.repos.add(name); else b.repos.delete(name); });
    return el('label', { className: 'inline', style: 'margin-right:12px' }, cb, name);
  });

  go.addEventListener('click', async () => {
    const ids = [...b.picked];
    const repos = [...b.repos];
    const ok = await confirmBox({
      title: 'Ota työn alle',
      text: `${ids.length === 1 ? 'Tiketti' : `${ids.length} tikettiä`} (${ids.map((id) => `#${id}`).join(', ')}) osoitetaan sinulle Azure Boardsissa, aloittamattomat siirretään työn alla -tilaan, ja niistä tehdään kortit Inboxiin${repos.length ? ` repoille ${repos.join(', ')}` : ''}. Tiimi näkee muutoksen Boardsissa.`,
      ok: 'Ota työn alle',
    });
    if (!ok) return;
    b.loading = true;
    count();
    go.textContent = 'Otetaan…';
    b.error = '';
    try {
      b.result = await api(`/api/projects/${encodeURIComponent(b.project)}/workitems/take`, { method: 'POST', body: { ids, ...(repos.length ? { repos } : {}) } });
      for (const t of b.result.taken) b.picked.delete(t.id);
      refresh(true);
    } catch (e) {
      b.error = e.message;
    }
    b.loading = false;
    if (boards === b) await loadBoards();
  });

  count();
  paintList();
  parts.push(filter, list,
    ...(b.data.more ? [el('div', { className: 'muted', textContent: `Näytetään ${b.data.max} tärkeintä. Rajaa Boardsissa tai ota ensin nämä.` })] : []),
    el('details', { style: 'margin-top:8px', open: b.repos.size > 0 }, el('summary', { textContent: 'Repot (valinnainen)' }),
      el('div', { className: 'hint', textContent: 'Oletuksena kortti tehdään tiketin omaan repoon (sen Azure DevOps -projektin repo). Jos työ koskee muita repoja, esim. CabinetApi-tagi, valitse ne tästä: valinta koskee kaikkia nyt otettavia.' }),
      el('div', {}, ...repoBoxes)),
    el('div', { className: 'actions' }, go));
  box.replaceChildren(...parts);
}

async function projectAct(path, body, button, busyText) {
  const label = button.textContent;
  let ok = false;
  button.disabled = true;
  button.textContent = busyText;
  setPError('');
  try {
    const p = await api(`/api/projects/${encodeURIComponent(openProject)}/${path}`, { method: 'POST', body });
    projectJson = ''; // redraw even when nothing changed, so the button comes back
    showProject(p);
    ok = true;
  } catch (e) {
    setPError(e.message);
    button.disabled = false;
    button.textContent = label;
  }
  loadProjects();
  if (path === 'tasks' || path === 'audit/ticket') refresh(true);
  return ok;
}

function renderNewProject() {
  document.getElementById('p-title').textContent = 'Uusi projekti';
  const name = el('input', { type: 'text', id: 'p-name', maxLength: 100, placeholder: 'esim. tilausportaali', autocomplete: 'off', autofocus: true }); // showModal focuses it
  const local = el('input', { type: 'radio', name: 'p-sc', value: 'local', checked: true });
  const gh = el('input', { type: 'radio', name: 'p-sc', value: 'github' });
  const gf = githubFields();
  gf.node.style.margin = '0 0 0 28px';
  const mf = modelFields();
  const summary = el('div', { className: 'where' });
  const sep = meta.reposRoot.includes('\\') ? '\\' : '/';
  const paint = () => {
    const n = name.value.trim() || '<nimi>';
    gf.node.style.display = gh.checked ? '' : 'none';
    summary.replaceChildren(
      el('div', {}, el('b', { textContent: 'Lähdekoodi: ' }), `git-repo ${meta.reposRoot.replace(/[\\/]$/, '')}${sep}${n}`),
      gh.checked
        ? el('div', {}, el('b', { textContent: 'Etärepo: ' }), `GitHub ${gf.owner.value.trim() || 'oma tili'}/${n} (${gf.priv.checked ? 'yksityinen' : 'julkinen'}), main-haara pushataan sinne heti`)
        : el('div', { className: 'muted', textContent: 'Ei etärepoa: koodi on vain tällä koneella. Voit viedä sen GitHubiin myöhemmin.' }));
  };
  for (const x of [name, local, gh, gf.owner, gf.priv]) { x.addEventListener('input', paint); x.addEventListener('change', paint); }
  const go = el('button', { type: 'button', className: 'primary', textContent: 'Luo projekti' });
  go.addEventListener('click', async () => {
    go.disabled = true;
    go.textContent = gh.checked ? 'Luodaan ja pushataan GitHubiin…' : 'Luodaan…';
    setPError('');
    try {
      const p = await api('/api/projects', { method: 'POST', body: { name: name.value, sourceControl: gh.checked ? gf.value() : { kind: 'local' }, ...mf.value() } });
      openProject = p.name;
      showProject(p);
      loadProjects();
    } catch (e) {
      setPError(e.message);
      go.disabled = false;
      go.textContent = 'Luo projekti';
    }
  });
  name.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go.click(); });
  const cancel = el('button', { type: 'button', textContent: 'Peruuta' });
  cancel.addEventListener('click', () => pdlg.close());
  document.getElementById('p-body').replaceChildren(
    el('label', { className: 'f', htmlFor: 'p-name', textContent: 'Projektin nimi (kansion ja repon nimi)' }), name,
    el('label', { className: 'f', textContent: 'Missä lähdekoodi säilytetään?' }),
    el('label', { className: 'choice' }, local, el('span', {}, 'Paikallinen git-repo', el('small', { textContent: 'Vain tällä koneella. Ei kirjautumista eikä etärepoa.' }))),
    el('label', { className: 'choice' }, gh, el('span', {}, 'GitHub', el('small', { textContent: 'Luo repon GitHubiin ja pushaa sinne. Kirjautuminen: gh auth login tai Git Credential Manager.' }))),
    gf.node, summary, el('h3', { textContent: 'Malli ja effort' }), mf.node, el('div', { className: 'actions' }, cancel, go));
  paint();
}

/** Where an added project comes from: a folder on this machine, or an Azure DevOps organization to clone it from. */
function addSourcePick(current) {
  const pick = (value, label, hint) => {
    const radio = el('input', { type: 'radio', name: 'p-add', value, checked: value === current });
    radio.addEventListener('change', () => { setPError(''); (value === 'azdo' ? renderAddAzdo : renderAddExisting)(); });
    return el('label', { className: 'choice' }, radio, el('span', {}, label, el('small', { textContent: hint })));
  };
  return el('div', {}, el('label', { className: 'f', textContent: 'Mistä projekti tulee?' }),
    pick('folder', 'Kansio tällä koneella', 'Git-repo, joka on jo koneella. Mitään ei kopioida.'),
    pick('azdo', 'Azure DevOps', 'Valitset organisaation repot, AgentControl kloonaa ne ja lisää ne projektiksi. Kirjautuminen: az login.'));
}

/**
 * Clones repositories of an Azure DevOps organization into the repos folder and adds them as a project (one over all
 * of them when several are chosen). Git and the REST calls sign in with the az session, in the organization's tenant.
 */
function renderAddAzdo() {
  document.getElementById('p-title').textContent = 'Lisää projekti Azure DevOpsista';
  let saved = '';
  try { saved = localStorage.getItem('ac_azdo_org') ?? ''; } catch { /* storage unavailable: start empty */ }
  const org = el('input', { type: 'text', id: 'p-org', value: saved, placeholder: 'https://dev.azure.com/organisaatio tai pelkkä nimi', autocomplete: 'off', spellcheck: false });
  org.style.flex = '1';
  const find = el('button', { type: 'button', textContent: 'Hae repot' });
  const list = el('div');
  const name = el('input', { type: 'text', id: 'p-name', maxLength: 100, autocomplete: 'off' });
  const mf = modelFields();
  const summary = el('div', { className: 'where' });
  const rest = el('div', { style: 'display:none' },
    el('label', { className: 'f', htmlFor: 'p-name', textContent: 'Projektin nimi (valinnainen)' }), name, summary, el('h3', { textContent: 'Malli ja effort' }), mf.node);
  const go = el('button', { type: 'button', className: 'primary', textContent: 'Kloonaa ja lisää', disabled: true });
  let listing = null;
  const boxes = []; // { box, repo }
  const chosen = () => boxes.filter((b) => b.box.checked).map((b) => b.repo);
  const paint = () => {
    const picked = chosen();
    go.disabled = !picked.length;
    if (!listing) return;
    name.placeholder = picked.length === 1 ? picked[0].local : listing.org.name;
    const fresh = picked.filter((r) => !r.cloned);
    summary.replaceChildren(
      el('div', {}, el('b', { textContent: 'Reposet: ' }), picked.length ? '' : 'valitse vähintään yksi'),
      ...picked.map((r) => el('div', { className: 'mono', textContent: `${r.local} — ${r.path}${r.cloned ? ' (on jo koneella)' : ''}` })),
      el('div', { className: 'muted', style: 'margin-top:4px', textContent: [
        fresh.length ? `${fresh.length === 1 ? '1 repo kloonataan' : `${fresh.length} repoa kloonataan`} kansioon ${listing.folder}.` : picked.length ? 'Mitään ei kloonata: valitut ovat jo koneella.' : '',
        picked.length > 1 ? 'Niistä tulee yksi projekti: suunnittelija lukee kaikki, ja kortti voi koskea useaa repoa.' : '',
        'Mitään ei pushata.',
      ].filter(Boolean).join(' ') }));
  };
  find.addEventListener('click', async () => {
    if (!org.value.trim()) return setPError('Kirjoita organisaation osoite tai nimi.');
    find.disabled = true;
    find.textContent = 'Haetaan…';
    setPError('');
    try {
      listing = await api(`/api/azdo/repos?org=${encodeURIComponent(org.value.trim())}`);
      try { localStorage.setItem('ac_azdo_org', org.value.trim()); } catch { /* not remembered: fine */ }
      boxes.length = 0;
      const groups = new Map(); // Azure DevOps project -> its repositories
      for (const r of listing.repos) groups.set(r.project, [...(groups.get(r.project) ?? []), r]);
      list.replaceChildren(
        el('label', { className: 'f', textContent: `Repot: ${listing.org.baseUrl}` }),
        ...(listing.repos.length ? [] : [el('div', { className: 'muted', textContent: 'Organisaatiossa ei ole repoja, joihin tililläsi on pääsy.' })]),
        ...[...groups].map(([project, rs]) => el('div', { style: 'margin-top:8px' },
          el('div', { className: 'muted', textContent: `Azure DevOps -projekti ${project}` }),
          ...rs.map((r) => {
            const blocked = r.disabled ? 'poistettu käytöstä' : r.empty ? 'tyhjä: ei kloonattavaa' : '';
            const box = el('input', { type: 'checkbox', checked: !blocked && !r.inProject && !r.fork, disabled: Boolean(blocked) });
            box.addEventListener('change', paint);
            boxes.push({ box, repo: r });
            const where = blocked || (r.inProject ? `jo projektissa ${r.inProject}: ${r.path}` : r.cloned ? `on jo koneella: ${r.path}` : `→ ${r.path}`);
            const facts = [r.defaultBranch, r.size ? `${(r.size / 1048576).toFixed(1)} Mt` : '', r.fork ? 'fork' : ''].filter(Boolean).join(' · ');
            return el('label', { className: 'choice' }, box, el('span', {}, r.name, el('small', { textContent: [where, facts].filter(Boolean).join(' · ') })));
          }))));
      rest.style.display = '';
      paint();
    } catch (e) {
      setPError(e.message);
    } finally {
      find.disabled = false;
      find.textContent = 'Hae repot';
    }
  });
  org.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') find.click(); });
  go.addEventListener('click', async () => {
    const picked = chosen();
    if (!picked.length) return;
    go.disabled = true;
    go.textContent = picked.some((r) => !r.cloned) ? 'Kloonataan…' : 'Lisätään…';
    setPError('');
    try {
      const p = await api('/api/projects/azdo', { method: 'POST', body: { org: listing.org.baseUrl, repos: picked.map((r) => r.id), name: name.value, ...mf.value() } });
      openProject = p.name;
      showProject(p);
      loadProjects();
    } catch (e) {
      setPError(e.message);
      go.disabled = false;
      go.textContent = 'Kloonaa ja lisää';
    }
  });
  name.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go.click(); });
  const cancel = el('button', { type: 'button', textContent: 'Peruuta' });
  cancel.addEventListener('click', () => pdlg.close());
  document.getElementById('p-body').replaceChildren(addSourcePick('azdo'),
    el('label', { className: 'f', htmlFor: 'p-org', textContent: 'Organisaatio' }), el('div', { style: 'display:flex;gap:8px' }, org, find),
    el('div', { className: 'hint', textContent: 'Organisaation osoite, mikä tahansa osoite sen sisältä (esim. repon kloonausosoite) tai pelkkä nimi. Repot haetaan az login -istunnollasi. Asiakkaan organisaatio voi olla eri Entra-tenantissa: token haetaan sille automaattisesti.' }),
    list, rest, el('div', { className: 'actions' }, cancel, go));
  org.focus();
}

/** Adds a project from a folder that already holds a git repository; nothing in the folder is changed. */
function renderAddExisting() {
  document.getElementById('p-title').textContent = 'Lisää olemassa oleva projekti';
  const folder = el('textarea', { id: 'p-folder', rows: 3, placeholder: 'esim. C:\\code\\tilausportaali\n(useampi repo: yksi polku per rivi)', autocomplete: 'off', spellcheck: false, autofocus: true });
  folder.style.minHeight = '0';
  const name = el('input', { type: 'text', id: 'p-name', maxLength: 100, placeholder: 'oletuksena kansion nimi', autocomplete: 'off' });
  const mf = modelFields();
  const pickRow = el('div', { style: 'display:flex;gap:8px' }, folder);
  folder.style.flex = '1'; // the desktop app has a native folder picker; in a plain browser the path is typed
  if (window.agentControl?.pickFolder) {
    const browse = el('button', { type: 'button', textContent: 'Selaa…' });
    browse.addEventListener('click', async () => {
      const picked = await window.agentControl.pickFolder().catch(() => null);
      if (picked) { folder.value = folder.value.trim() ? `${folder.value.trim()}\n${picked}` : picked; folder.focus(); }
    });
    pickRow.append(browse);
  }
  const go = el('button', { type: 'button', className: 'primary', textContent: 'Lisää projekti' });
  go.addEventListener('click', async () => {
    if (!folder.value.trim()) return setPError('Kirjoita projektin kansion koko polku.');
    go.disabled = true;
    go.textContent = 'Lisätään…';
    setPError('');
    try {
      const body = { paths: folder.value.split(/\r?\n|;/).map((x) => x.trim()).filter(Boolean), name: name.value, ...mf.value() };
      let p;
      for (let asked = 0; !p; asked++) {
        try { p = await api('/api/projects/existing', { method: 'POST', body }); }
        catch (e) { // the server asks first: create a git repository, or one project over a folder of repositories
          if (asked > 3 || e.status !== 409 || !(e.data?.gitInit || e.data?.workspace)) throw e;
          const git = e.data.gitInit;
          if (!(await confirmBox({ title: git ? 'Luodaanko git-repo?' : 'Yksi projekti useasta repostasta?', text: e.message, ok: git ? 'Luo git-repo ja lisää' : 'Lisää yhtenä projektina' }))) throw new Error('Peruttu.');
          body[git ? 'initGit' : 'workspace'] = true;
        }
      }
      openProject = p.name;
      showProject(p);
      loadProjects();
    } catch (e) {
      setPError(e.message);
      go.disabled = false;
      go.textContent = 'Lisää projekti';
    }
  });
  name.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go.click(); });
  const cancel = el('button', { type: 'button', textContent: 'Peruuta' });
  cancel.addEventListener('click', () => pdlg.close());
  document.getElementById('p-body').replaceChildren(addSourcePick('folder'),
    el('label', { className: 'f', htmlFor: 'p-folder', textContent: 'Projektin kansio' }), pickRow,
    el('div', { className: 'hint', textContent: 'Git-repon juurikansio (kansio jossa .git on). Jos kansiossa ei vielä ole git-repoa tai committeja, ohjelma kysyy luodaanko ne. Jos annat useita polkuja (tai kansion, jossa on useita reposia), syntyy yksi projekti, jonka suunnittelija lukee kaikki repot; silloin nimi on pakollinen, ellei repot ole samassa kansiossa. Muuten mitään ei muuteta: agentit työskentelevät omissa worktreeissään ja kansio pysyy omanasi.' }),
    el('label', { className: 'f', htmlFor: 'p-name', textContent: 'Projektin nimi (valinnainen)' }), name,
    el('h3', { textContent: 'Malli ja effort' }), mf.node, el('div', { className: 'actions' }, cancel, go));
}

// The epic or feature picked for the planner, kept outside the project view's redraws like the Boards list.
let epicPick = null; // { project, data, loading, error, chosen: id|null, filter }

/**
 * The description and the "make a plan" button: the step of a new project, optional for one with code of its own
 * (added repositories), which can also be planned from an Azure Boards epic or feature. `fresh`: a new round after
 * earlier cards, so the last description is not offered again.
 */
function describeParts(p, error, { fresh = false } = {}) {
  const desc = el('textarea', { id: 'p-desc', value: fresh ? '' : p.description, style: 'min-height:160px',
    placeholder: p.imported ? 'Mikä muutos tehdään? Mitä se koskee, ja mitä ei tehdä.' : 'Mitä rakennetaan ja kenelle? Tärkeimmät toiminnot, tekniikat jos tiedät, ja mitä ei tehdä.' });
  const boards = p.imported && isAzdoProject(p);
  if (boards && epicPick?.project !== p.name) epicPick = { project: p.name, data: null, loading: false, error: '', chosen: null, filter: '' };
  const go = el('button', { type: 'button', className: 'primary', textContent: 'Luo suunnitelma' });
  go.addEventListener('click', () => {
    const epic = boards && epicPick.chosen ? epicPick.data?.items.find((w) => w.id === epicPick.chosen) : null;
    if (epic) return projectAct('plan', { epic: { org: epic.org, id: epic.id }, description: desc.value }, go, 'Luetaan Boardsia…');
    return desc.value.trim() ? projectAct('plan', { description: desc.value }, go, 'Käynnistetään…') : setPError(boards ? 'Kirjoita kuvaus tai valitse epic.' : 'Kirjoita kuvaus ensin.');
  });
  return [
    el('label', { className: 'f', htmlFor: 'p-desc', textContent: p.imported ? 'Kuvaile muutos' : 'Kuvaile projekti' }), desc,
    ...(boards ? [epicBox(p)] : []),
    el('div', { className: 'muted', style: 'margin-top:6px', textContent: p.imported
      ? `Suunnittelija lukee ${p.workspace ? 'kaikkien reposien' : 'repon'} koodin, valitsee nopeimman toimivan ratkaisun ja pilkkoo työn tehtäviksi${p.workspace ? ', joista jokainen nimeää repot joita se muuttaa' : ''}. Tarkistat suunnitelman ja tehtävät ennen kuin kortteja luodaan.`
      : 'AgentControl kirjoittaa tästä suunnitelman (PLAN.md) ja pilkkoo sen tehtäviksi. Tarkistat molemmat ennen kuin kortteja luodaan.' }),
    ...(p.planning.error ? [error(p.planning.error)] : []),
    el('div', { className: 'actions' }, micButton(desc), go),
  ];
}

/** Picks an Azure Boards epic or feature to plan; its open work items go to the planner with it. */
function epicBox(p) {
  const s = epicPick;
  const box = el('details', { style: 'margin-top:8px', open: Boolean(s.data || s.chosen) });
  const paint = () => {
    const fetchBtn = el('button', { type: 'button', textContent: s.loading ? 'Haetaan…' : s.data ? 'Päivitä' : 'Hae epicit ja featuret', disabled: s.loading });
    fetchBtn.addEventListener('click', async () => {
      s.loading = true; s.error = ''; paint();
      try { s.data = await api(`/api/projects/${encodeURIComponent(p.name)}/epics`); } catch (e) { s.error = e.message; }
      s.loading = false;
      if (epicPick === s) paint();
    });
    const parts = [el('summary', { textContent: s.chosen ? `Suunnitellaan Boardsista: #${s.chosen}` : 'Tai suunnittele Azure Boardsin epicistä tai featuresta' }),
      el('div', { className: 'hint', textContent: 'Suunnittelija saa epicin kuvauksen ja sen avoimet tiketit. Tehtävä, joka toteuttaa vapaan tiketin, ottaa sen kortiksi luotaessa työn alle sinulle (kuten "Ota työn alle"). Tiketit, joista on jo kortti tai jotka ovat jollain muulla, jätetään suunnittelematta. Yllä oleva kuvaus on silloin valinnainen lisäohje.' }),
      el('div', { className: 'actions', style: 'margin-top:4px' }, fetchBtn)];
    if (s.error) parts.push(el('div', { className: 'err pre', textContent: s.error }));
    if (s.data) {
      const filter = el('input', { type: 'search', value: s.filter, placeholder: 'Suodata: numero, otsikko, tyyppi…', autocomplete: 'off', spellcheck: false, style: 'width:100%;box-sizing:border-box' });
      const list = el('div', { style: 'max-height:260px;overflow:auto;margin-top:6px' });
      const paintList = () => {
        const words = s.filter.toLowerCase().split(/\s+/).filter(Boolean);
        const shown = s.data.items.filter((w) => words.every((word) => `#${w.id} ${w.title} ${w.type} ${w.state} ${w.tags.join(' ')}`.toLowerCase().includes(word)));
        list.replaceChildren(...shown.map((w) => {
          const radio = el('input', { type: 'radio', name: 'p-epic', checked: s.chosen === w.id, disabled: !w.repos.length });
          radio.addEventListener('change', () => { s.chosen = w.id; box.querySelector('summary').textContent = `Suunnitellaan Boardsista: #${w.id}`; });
          const facts = [w.type, w.state, w.assignedTo?.name ?? '', w.parent?.title ? `kuuluu: ${w.parent.title}` : '', w.repos.length ? '' : 'ei repoa tässä projektissa'].filter(Boolean).join(' · ');
          return el('label', { className: 'choice' }, radio, el('span', {}, el('a', { href: w.url, target: '_blank', rel: 'noopener', textContent: `#${w.id}` }), ` ${w.title}`, el('small', { textContent: facts })));
        }), ...(shown.length ? [] : [el('div', { className: 'muted', textContent: s.data.items.length ? 'Suodatin ei osu yhteenkään.' : 'Ei avoimia epicejä tai featureita.' })]));
      };
      filter.addEventListener('input', () => { s.filter = filter.value; paintList(); });
      paintList();
      const clear = el('button', { type: 'button', textContent: 'Ei epiciä, vain kuvaus', disabled: !s.chosen });
      clear.addEventListener('click', () => { s.chosen = null; paint(); });
      parts.push(filter, list, el('div', { className: 'actions' }, clear));
    }
    box.replaceChildren(...parts);
  };
  paint();
  return box;
}

function showProject(p) {
  const json = JSON.stringify(p);
  if (p.name !== openProject) return; // an answer for a project that is no longer on screen
  openProjectData = p;
  if (json === projectJson) return; // keep what the person is typing while nothing changed
  projectJson = json;
  document.getElementById('p-title').textContent = p.name;
  const sc = p.sourceControl;
  const s = p.planning;
  const parts = [sourceControlBox(p), ...(isAzdoProject(p) ? [boardsBox(p)] : []), settingsBox(p), envBox(p)];
  if (hasCode(p)) parts.push(lessonsBox(p));
  if (p.imported) parts.push(exploreBox(p));
  if (hasCode(p)) parts.push(auditBox(p));
  const error = (msg) => el('div', { className: 'err pre', textContent: msg });

  if (p.step === 'remote') {
    parts.push(el('h3', { textContent: 'GitHub' }));
    if (sc.error) parts.push(error(sc.error));
    parts.push(el('div', { className: 'muted', textContent: sc.fullName ? `Repo ${sc.fullName} on luotu, mutta main-haaraa ei ole vielä pushattu.` : 'GitHub-repoa ei ole vielä luotu.' }));
    const row = el('div', { className: 'actions' });
    if (!sc.fullName) {
      const keep = el('button', { type: 'button', textContent: 'Jatka paikallisena' });
      keep.addEventListener('click', () => projectAct('source-control', { sourceControl: { kind: 'local' } }, keep, 'Tallennetaan…'));
      row.append(keep);
    }
    const retry = el('button', { type: 'button', className: 'primary', textContent: 'Yritä uudelleen' });
    retry.addEventListener('click', () => projectAct('source-control', {}, retry, 'Yritetään…'));
    row.append(retry);
    parts.push(row);
  } else if (p.step === 'existing' && p.workspace) {
    parts.push(el('div', { textContent: `Projekti on lisätty repoista ${p.workspaceRepos.map((r) => r.name).join(', ')}. Kansioita ei ole muutettu.` }),
      el('div', { className: 'muted', textContent: `Luo projektille kortteja "+ Uusi kortti" -painikkeella ja valitse repoiksi ne, joita kortti muuttaa (${p.workspaceRepos.map((r) => r.name).join(', ')}). Agentit työskentelevät omissa worktreeissään ja työ yhdistetään kuhunkin repoon tavalliseen tapaan.` }),
      el('details', { style: 'margin-top:10px', open: !!s.error }, el('summary', { textContent: `Suunnittele isompi muutos kuvauksesta${isAzdoProject(p) ? ' tai Boardsin epicistä' : ''} (valinnainen)` }), ...describeParts(p, error)));
  } else if (p.step === 'existing') {
    parts.push(el('div', { textContent: `Projekti on lisätty kansiosta ${p.path}. Kansiota ei ole muutettu.` }),
      el('div', { className: 'muted', textContent: `Luo projektille kortteja "+ Uusi kortti" -painikkeella ja valitse repoksi ${p.name}. Agentit työskentelevät omissa worktreeissään ja työ yhdistetään tähän repoon tavalliseen tapaan.` }),
      el('details', { style: 'margin-top:10px', open: !!s.error }, el('summary', { textContent: `Suunnittele isompi muutos kuvauksesta${isAzdoProject(p) ? ' tai Boardsin epicistä' : ''} (valinnainen)` }), ...describeParts(p, error)));
  } else if (p.step === 'describe') {
    parts.push(...describeParts(p, error));
  } else if (p.step === 'planning') {
    parts.push(el('h3', { textContent: 'Suunnitelma' }),
      el('div', { textContent: 'Claude suunnittelee projektia. Tämä kestää yleensä muutaman minuutin. Voit sulkea ikkunan, työ jatkuu taustalla.' }));
    if (p.activity) parts.push(el('div', { className: 'muted', style: 'font: 12.5px/1.5 var(--mono); margin-top:6px', textContent: p.activity }));
  } else if (p.step === 'review') {
    if (s.error) parts.push(error(`Viimeisin päivitys epäonnistui: ${s.error}`));
    if (s.summary) parts.push(el('div', { style: 'font-weight:600', textContent: s.summary }));
    parts.push(el('h3', { textContent: 'Suunnitelma (PLAN.md)' }), el('div', { className: 'pre', style: 'max-height:280px;overflow:auto', textContent: s.plan }));
    parts.push(el('h3', { textContent: `Tehtävät (${s.tasks.length})` }));
    const create = el('button', { type: 'button', className: 'primary' });
    const checks = s.tasks.map((t, i) => {
      const cb = el('input', { type: 'checkbox', checked: true, value: String(i), title: 'Luo tästä kortti' });
      const info = [PRIO[t.priority], t.workItem ? `Boards #${t.workItem}` : '', p.workspace && t.repos?.length ? t.repos.join(', ') : '', t.after != null ? `odottaa ${t.alsoAfter?.length ? 'tehtäviä' : 'tehtävää'} ${[t.after, ...(t.alsoAfter ?? [])].map((n) => n + 1).join(', ')} (${AFTER_LABEL[t.afterKind ?? 'done']})` : ''].filter(Boolean).join(' · ');
      parts.push(el('div', { className: 'task' }, cb, el('div', { style: 'flex:1;min-width:0' },
        el('details', {}, el('summary', { textContent: `${i + 1}. ${t.title}` }), el('div', { className: 'pre', style: 'margin-top:4px', textContent: t.brief })),
        el('div', { className: 'muted', style: 'font-size:12.5px', textContent: info }))));
      return cb;
    });
    const count = () => { const n = checks.filter((c) => c.checked).length; create.textContent = `Luo kortit (${n})`; create.disabled = !n; };
    for (const c of checks) c.addEventListener('change', count);
    count();
    create.addEventListener('click', () => projectAct('tasks', { tasks: checks.filter((c) => c.checked).map((c) => Number(c.value)) }, create, 'Luodaan…'));
    const fb = el('textarea', { style: 'min-height:70px', placeholder: 'Muutoksia suunnitelmaan? Esim. "käytä PostgreSQL:ää" tai "jätä mobiilisovellus pois".' });
    const update = el('button', { type: 'button', textContent: 'Päivitä suunnitelma' });
    update.addEventListener('click', () => (fb.value.trim() ? projectAct('plan', { feedback: fb.value }, update, 'Käynnistetään…') : setPError('Kirjoita muutospyyntö ensin.')));
    const where = sc.kind === 'github' ? ` ja pushataan GitHubiin (${sc.fullName})` : ', vain paikallisesti';
    parts.push(el('h3', { textContent: 'Muutospyyntö' }), fb, el('div', { className: 'actions' }, micButton(fb), update),
      el('div', { className: 'muted', style: 'margin-top:12px', textContent: p.imported
        ? `Luo kortit: valitut tehtävät tulevat Inboxiin kortteina${p.workspace ? ', joista kukin työskentelee tehtävän nimeämissä repoissa' : ''}. Reposeihin ei kosketa ennen kuin aloitat kortin.${s.boards ? ` Tehtävät, joilla on Boards-tiketti, ottavat sen työn alle: tiketti osoitetaan sinulle ja aloittamaton siirtyy työn alla -tilaan (${s.boards.epic.type} #${s.boards.epic.id}).` : ''}`
        : `Luo kortit: suunnitelma tallennetaan tiedostoon PLAN.md ja commitoidaan main-haaraan${where}. Valitut tehtävät tulevat Inboxiin kortteina repolle ${p.name}.` }),
      el('div', { className: 'actions' }, create));
  } else {
    parts.push(el('div', { textContent: `Suunnitelma on tallennettu${p.imported ? '' : ' tiedostoon PLAN.md'}, ja Inboxiin luotiin ${p.cards.length} korttia.` }),
      el('div', { className: 'muted', textContent: 'Avaa kortti ja paina "Aloita tarkennus", niin se etenee tavalliseen tapaan.' }));
    const claimed = s.claimed ?? [];
    if (claimed.some((c) => !c.error)) parts.push(el('div', { className: 'muted', textContent: `Boardsissa otettiin työn alle: ${claimed.filter((c) => !c.error).map((c) => `#${c.id}`).join(', ')}` }));
    for (const c of claimed.filter((x) => x.error)) parts.push(error(`Boards #${c.id} jäi ottamatta (kortti luotiin ilman linkkiä): ${c.error}`));
    parts.push(el('details', { style: 'margin-top:10px' }, el('summary', { textContent: 'Näytä suunnitelma' }), el('div', { className: 'pre', style: 'margin-top:4px', textContent: s.plan })));
    if (p.imported) { // code of its own: the next bigger change can be planned the same way
      parts.push(el('details', { style: 'margin-top:10px', open: !!s.error }, el('summary', { textContent: `Suunnittele seuraava muutos${isAzdoProject(p) ? ' (kuvauksesta tai Boardsin epicistä)' : ''}` }),
        el('div', { className: 'hint', textContent: `Aiemman suunnitelman kortit pysyvät ennallaan.${p.rounds?.length ? ` Aiempia suunnitelmia: ${p.rounds.length}.` : ''}` }),
        ...describeParts(p, error, { fresh: true })));
    }
  }
  const remove = el('button', { type: 'button', className: 'danger', textContent: 'Poista projekti…', disabled: p.step === 'planning', title: p.step === 'planning' ? 'Odota, että suunnittelu valmistuu' : '' });
  remove.addEventListener('click', () => deleteProject(p));
  parts.push(el('div', { className: 'actions', style: 'margin-top:20px;border-top:1px solid var(--border);padding-top:12px' }, remove));
  document.getElementById('p-body').replaceChildren(...parts);
}

async function deleteProject(p) {
  const github = p.sourceControl.kind === 'github' && p.sourceControl.fullName;
  const answer = await confirmBox({
    title: `Poista projekti ${p.name}`,
    text: `Projekti poistuu AgentControlista ja sivupalkista.`
      + (p.cards.length || p.planCard ? ` Sen kortit (${p.cards.length + (p.planCard ? 1 : 0)}) siirtyvät arkistoon.` : '')
      + (github ? `\n\nGitHub-repo ${p.sourceControl.fullName} jää GitHubiin; poista se tarvittaessa siellä.` : ''),
    ok: 'Poista projekti',
    danger: true,
    checkbox: p.imported ? null : `Poista myös kansio ${p.path} ja sen kaikki tiedostot. Tätä ei voi perua.`, // an added folder is the person's own: never offered
  });
  if (!answer) { reply(`Projektia ${p.name} ei poistettu.`); return false; }
  let ok = false;
  try {
    const out = await api(`/api/projects/${encodeURIComponent(p.name)}/delete`, { method: 'POST', body: { deleteFolder: answer.checked === true } });
    if (pdlg.open) pdlg.close();
    reply(`Projekti ${out.removed} poistettu.${out.archived ? ` ${out.archived} korttia siirtyi arkistoon.` : ''}${out.folderDeleted ? ` Kansio ${p.path} poistettu.` : ` Kansio ${p.path} jäi paikalleen.`}`);
    ok = true;
  } catch (e) {
    if (pdlg.open) setPError(e.message);
    reply(`Poisto ei onnistunut: ${e.message}`, { error: true });
  }
  loadProjects();
  loadNext();
  refresh(true);
  return ok;
}
