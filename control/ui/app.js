// The control UI (phase 6A): plain JavaScript, no framework, no network beyond
// this server. Every mutation goes through /api/... with the control header;
// the browser sends the Host itself. After every action the page refreshes its
// own state; errors are shown, never swallowed.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') node.textContent = v;
    else if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined) node.append(c);
  return node;
};

const CONTROL_HEADER = { 'content-type': 'application/json', 'X-Control-UI': '1' };

// ---------------------------------------------------------------- remembering the layout

// localStorage is a convenience only: every read and write is guarded, so the
// page works in a private window (or with storage disabled) exactly as before.
const STORE_PREFIX = 'qa-bench.';
const STORE = {
  get(key) {
    try { return window.localStorage.getItem(STORE_PREFIX + key); } catch { return null; }
  },
  set(key, value) {
    try { window.localStorage.setItem(STORE_PREFIX + key, String(value)); } catch { /* no storage, no problem */ }
  },
};
function storedOpen(key, fallback) {
  const value = STORE.get(`section.${key}`);
  if (value === 'open') return true;
  if (value === 'closed') return false;
  return fallback;
}
function bindDetails(details, key, fallback) {
  details.dataset.section = key;
  details.open = storedOpen(key, fallback);
  details.addEventListener('toggle', () => STORE.set(`section.${key}`, details.open ? 'open' : 'closed'));
  return details;
}
// the collapsible panels of the Workspace (and the runs list) share one shape:
// a summary line with the key state, and a body that can be closed.
function makeSection(key, summary, children, opts = {}) {
  const details = el('details', { class: 'section' + (opts.className ? ' ' + opts.className : '') });
  const sum = el('summary', { class: 'section-summary' });
  for (const node of Array.isArray(summary) ? summary : [summary]) if (node !== null && node !== undefined) sum.append(node);
  // every section body gets the same padding as the static ones: no text may
  // touch the card's border, even in the cards built here.
  const body = el('div', { class: 'section-body' });
  body.append(...children.filter((c) => c !== null && c !== undefined));
  details.append(sum, body);
  return bindDetails(details, key, opts.open !== false);
}
// the body of a section built elsewhere (the app/steps card grows after it is made)
function sectionBody(details) {
  let body = details.querySelector(':scope > .section-body');
  if (!body) {
    body = el('div', { class: 'section-body' });
    details.append(body);
  }
  return body;
}
function initStaticSections() {
  for (const details of document.querySelectorAll('details[data-section]')) {
    const key = details.dataset.section;
    details.open = storedOpen(key, details.open);
    details.addEventListener('toggle', () => STORE.set(`section.${key}`, details.open ? 'open' : 'closed'));
  }
}

async function get(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({ error: `unreadable answer from ${url}` }));
  if (!res.ok) throw new Error(body.error ?? `${res.status} from ${url}`);
  return body;
}
async function send(method, url, body) {
  const res = await fetch(url, { method, headers: CONTROL_HEADER, body: JSON.stringify(body ?? {}) });
  const answer = await res.json().catch(() => ({ error: `unreadable answer from ${url}` }));
  if (!res.ok) {
    const err = new Error(answer.error ?? `${res.status} from ${url}`);
    err.problems = answer.problems ?? [];
    throw err;
  }
  return answer;
}

function showActionError(e) {
  const box = $('action-error');
  box.hidden = false;
  box.textContent = e.message || String(e);
}
function clearActionError() { $('action-error').hidden = true; }

// ---------------------------------------------------------------- state and listing

async function refreshStack() {
  const btn = $('stack-status');
  const old = btn.textContent;
  btn.textContent = 'Stack: ...';
  try {
    const st = await get('/api/stack');
    const up = st.services.filter((x) => x.up).length;
    btn.textContent = st.running ? `Stack: up (${up}/${st.services.length}) - click to stop` : 'Stack: down - click to start';
    btn.setAttribute('aria-pressed', st.running ? 'true' : 'false');
  } catch (e) {
    btn.textContent = old || 'Stack: ?';
    throw e;
  }
}

let SCENARIOS = [];

async function refreshScenarios(applied) {
  const list = $('scenario-list');
  list.textContent = '';
  SCENARIOS = (await get('/api/scenarios')) ?? [];
  $('scenario-count').textContent = `${SCENARIOS.length}`;
  for (const sc of SCENARIOS) {
    const isApplied = applied === sc.name;
    const row = el('li', { 'data-testid': `ui-scenario-${sc.name}`, class: 'scenario-row' + (isApplied ? ' applied' : '') });
    const open = STORE.get(`scenario.${sc.name}`) === 'open';
    // a compact row: the name, the badges and the actions stay visible; the
    // description and the details open on click (and the choice is remembered)
    const toggle = el('button', {
      type: 'button',
      class: 'scenario-toggle',
      'aria-expanded': open ? 'true' : 'false',
      'aria-controls': `scenario-body-${sc.name}`,
    },
      el('span', { class: 'disclosure-mark', 'aria-hidden': 'true', text: open ? '\u25be' : '\u25b8' }),
      el('span', { class: 'scenario-name', text: sc.name }),
      el('span', { class: 'badge' + (sc.custom ? ' custom' : ''), text: sc.custom ? 'custom' : 'repository' }),
      el('span', { class: 'badge' + (sc.hasKey ? ' on' : ' nok'), 'data-testid': `ui-key-${sc.name}`, text: sc.hasKey ? 'key' : 'no key' }),
      isApplied ? el('span', { class: 'badge on applied-badge', text: 'applied' }) : null,
    );
    const actions = el('div', { class: 'scenario-actions' },
      el('button', { class: 'btn small', 'data-testid': `ui-apply-${sc.name}`, text: isApplied ? 'applied' : 'Apply', onclick: () => applyScenario(sc.name) }),
      sc.custom
        ? el('button', { class: 'btn small', 'data-testid': `ui-edit-${sc.name}`, text: 'Edit', onclick: () => editScenario(sc.name) })
        : el('button', { class: 'btn small', 'data-testid': `ui-edit-${sc.name}`, text: 'Duplicate', onclick: () => editScenario(sc.name, true) }),
      sc.custom
        ? el('button', { class: 'btn small danger', 'data-testid': `ui-delete-${sc.name}`, text: 'Delete', onclick: () => deleteScenario(sc.name) })
        : null,
    );
    const badges = el('div', { class: 'badges' },
      el('span', { class: 'badge', text: `clock ${sc.clock ?? '-'}` }),
      sc.bugs.length ? el('span', { class: 'badge on', text: `bugs ${sc.bugs.length}` }) : null,
      sc.modes.length ? el('span', { class: 'badge on', text: `modes ${sc.modes.length}` }) : null,
      sc.tickets ? el('span', { class: 'badge', text: `tickets +${sc.tickets}` }) : null,
      sc.chat ? el('span', { class: 'badge', text: `chat +${sc.chat}` }) : null,
    );
    const body = el('div', { class: 'scenario-row-body', id: `scenario-body-${sc.name}` },
      el('p', { class: 'scenario-desc', text: sc.description || '(no description)' }),
      badges,
    );
    body.hidden = !open;
    toggle.onclick = () => {
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded', body.hidden ? 'false' : 'true');
      const mark = toggle.querySelector('.disclosure-mark');
      if (mark) mark.textContent = body.hidden ? '\u25b8' : '\u25be';
      STORE.set(`scenario.${sc.name}`, body.hidden ? 'closed' : 'open');
    };
    row.append(el('div', { class: 'scenario-row-head' }, toggle, actions), body);
    list.append(row);
  }
}

// ---------------------------------------------------------------- the registry browser and the editor checkboxes

let REGISTRY = null;
const GROUP_OF_SURFACE = { be: 'backend', web: 'web', mobile: 'mobile', ios: 'mobile', android: 'mobile' };
const DEFAULT_STATUSES = ['to-do', 'in progress', 'ready for test', 'QA failed', 'ready to release', 'done'];

async function refreshRegistry() {
  if (!REGISTRY) REGISTRY = await get('/api/registry');
  const ul = $('registry-list');
  ul.textContent = '';
  for (const e of REGISTRY.entries) {
    ul.append(el('li', {},
      el('span', { class: 'rid', text: e.id }),
      ' ',
      el('span', { class: 'rsum', text: `${e.kind} - ${e.summary}` }),
    ));
  }
  const count = $('registry-count');
  if (count) count.textContent = `${REGISTRY.entries.length} entries`;
  buildEditorChecks();
}

function buildEditorChecks() {
  const bugs = REGISTRY.entries.filter((e) => e.kind === 'bug');
  const groups = { backend: [], web: [], mobile: [] };
  for (const b of bugs) (groups[GROUP_OF_SURFACE[b.surface] ?? 'backend'] ?? []).push(b);
  const holder = $('bug-groups');
  holder.textContent = '';
  for (const [group, entries] of Object.entries(groups)) {
    const box = el('div', { class: 'check-grid' });
    for (const b of entries) {
      box.append(el('label', { class: 'check' },
        el('input', { type: 'checkbox', 'data-testid': `ui-bug-${b.id}`, 'data-group': group, 'data-id': b.id, onchange: onBugToggle }),
        el('code', { text: b.id }),
        el('span', { class: 'sum', text: b.summary }),
      ));
    }
    holder.append(el('div', { class: 'bug-group' },
      el('div', { class: 'group-label', text: group === 'backend' ? 'Backend' : group === 'web' ? 'Web' : 'Mobile (all surfaces)' }),
      box,
    ));
  }
  const modes = $('mode-groups');
  modes.textContent = '';
  for (const m of REGISTRY.entries.filter((e) => e.kind === 'mode')) {
    modes.append(el('label', { class: 'check' },
      el('input', { type: 'checkbox', 'data-testid': `ui-mode-${m.id}`, 'data-id': m.id, onchange: onModeToggle }),
      el('code', { text: m.id }),
      el('span', { class: 'sum', text: m.summary }),
    ));
  }
  for (const [id, key] of [['f-payment', 'payment'], ['f-sellers', 'sellers'], ['f-shipping', 'shipping']]) {
    const select = $(id);
    select.textContent = '';
    for (const mode of REGISTRY.modes[key]) select.append(el('option', { value: mode, text: mode }));
    select.onchange = () => { EDITOR.integrations[key] = select.value; };
  }
}

// ---------------------------------------------------------------- the editor model

function emptyEditor() {
  return {
    name: '',
    description: '',
    clock: '',
    bugs: { backend: [], web: [], mobile: [] },
    modes: [],
    integrations: { payment: 'none', sellers: 'none', shipping: 'none' },
    tickets: [],
    chat: null, // { channel, messages: [{at, author, text}] }
    docs: {},
    designs: {},
  };
}
let EDITOR = emptyEditor();

let STATUSES_CACHE = null;

// the tracker's statuses for the ticket rows: the six the tracker defines plus
// every status a current ticket actually uses (the server validates anyway)
function trackerStatuses() {
  if (STATUSES_CACHE) return Promise.resolve(STATUSES_CACHE);
  return get('/api/tracker')
    .then((t) => {
      STATUSES_CACHE = [...new Set([...DEFAULT_STATUSES, ...(t.tickets ?? []).map((x) => x.status).filter(Boolean)])];
      return STATUSES_CACHE;
    })
    .catch(() => [...DEFAULT_STATUSES]);
}

async function editScenario(name, asDuplicate) {
  clearActionError();
  activateArea('scenarios', { render: false }); // editing lives in the Scenarios area
  try {
    const d = await get(`/api/scenarios/${name}`);
    EDITOR = emptyEditor();
    EDITOR.name = d.custom && !asDuplicate ? d.name : '';
    EDITOR.description = asDuplicate && d.description ? `${d.description} (copy)` : d.description ?? '';
    EDITOR.clock = d.clock ?? '';
    EDITOR.bugs = {
      backend: d.backendBugs ?? [],
      web: d.webBugs ?? [],
      mobile: d.mobileBugs ?? [],
    };
    EDITOR.modes = d.modes ?? [];
    EDITOR.integrations = { payment: 'none', sellers: 'none', shipping: 'none', ...(d.integrations ?? {}) };
    EDITOR.tickets = (d.overlay.tickets ?? []).map((t) => ({ ...t }));
    EDITOR.chat = d.overlay.chat ? { channel: d.overlay.chat.channel ?? '', messages: (d.overlay.chat.messages ?? []).map((m) => ({ ...m })) } : null;
    EDITOR.docs = { ...(d.overlay.docs ?? {}) };
    EDITOR.designs = { ...(d.overlay.designs ?? {}) };
    renderEditor();
    $('editor-title').textContent = d.custom && !asDuplicate ? `Editing ${d.name}` : 'New scenario' + (name ? ` (from ${name})` : '');
    $('editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    showActionError(e);
  }
}

function newScenario() {
  activateArea('scenarios', { render: false });
  EDITOR = emptyEditor();
  EDITOR.clock = $('clock-current').textContent !== '(real time)' ? $('clock-current').textContent : '';
  renderEditor();
  $('editor-title').textContent = 'New scenario';
  clearActionError();
  $('f-name').focus();
}

function renderEditor() {
  $('f-name').value = EDITOR.name;
  $('f-description').value = EDITOR.description;
  $('f-clock').value = EDITOR.clock;
  for (const b of document.querySelectorAll('#bug-groups input[type=checkbox]')) {
    b.checked = EDITOR.bugs[b.dataset.group].includes(b.dataset.id);
  }
  for (const m of document.querySelectorAll('#mode-groups input[type=checkbox]')) {
    m.checked = EDITOR.modes.includes(m.dataset.id);
  }
  for (const [key, id] of [['payment', 'f-payment'], ['sellers', 'f-sellers'], ['shipping', 'f-shipping']]) {
    $(id).value = EDITOR.integrations[key] ?? 'none';
  }
  renderTicketRows();
  renderChatRows();
  renderDocEditor();
  $('editor-errors').hidden = true;
  refreshKeyPanel(); // the answer-key panel follows the scenario open in the editor
}

function onBugToggle(e) {
  const { group, id } = e.target.dataset;
  const set = new Set(EDITOR.bugs[group]);
  if (e.target.checked) set.add(id);
  else set.delete(id);
  EDITOR.bugs[group] = [...set];
}
function onModeToggle(e) {
  const set = new Set(EDITOR.modes);
  if (e.target.checked) set.add(e.target.dataset.id);
  else set.delete(e.target.dataset.id);
  EDITOR.modes = [...set];
}

// tickets
function renderTicketRows() {
  const holder = $('ticket-rows');
  holder.textContent = '';
  EDITOR.tickets.forEach((t, i) => holder.append(ticketRow(t, i)));
}
function ticketRow(t, i) {
  const status = el('select', { 'data-testid': 'ui-ticket-status' });
  trackerStatuses().then((all) => {
    status.textContent = '';
    for (const s of all) status.append(el('option', { value: s, text: s }));
    status.value = t.status ?? '';
  });
  status.onchange = () => { EDITOR.tickets[i].status = status.value; };
  const key = el('input', { type: 'text', 'data-testid': 'ui-ticket-key', value: t.key ?? '', spellcheck: 'false' });
  key.oninput = () => { EDITOR.tickets[i].key = key.value; };
  const summary = el('input', { type: 'text', 'data-testid': 'ui-ticket-summary', value: t.summary ?? '' });
  summary.oninput = () => { EDITOR.tickets[i].summary = summary.value; };
  const description = el('textarea', { 'data-testid': 'ui-ticket-description', rows: '2', spellcheck: 'false' });
  description.value = t.description ?? '';
  description.oninput = () => { EDITOR.tickets[i].description = description.value; };
  const remove = el('button', { class: 'btn small danger remove', 'data-testid': 'ui-ticket-remove', text: 'Remove', onclick: () => { EDITOR.tickets.splice(i, 1); renderTicketRows(); } });
  const grid = el('div', { class: 'row grid4' });
  grid.append(
    el('div', {}, el('label', { text: 'Key' }, key)),
    el('div', {}, el('label', { text: 'Summary' }, summary)),
    el('div', {}, el('label', { text: 'Status' }, status)),
    remove,
  );
  grid.append(el('div', { style: 'grid-column: 1 / -1' }, el('label', { text: 'Description' }, description)));
  return grid;
}

// chat
function renderChatRows() {
  const holder = $('chat-rows');
  holder.textContent = '';
  if (!EDITOR.chat) return;
  EDITOR.chat.messages.forEach((m, i) => holder.append(chatRow(m, i)));
}
function chatRow(m, i) {
  const grid = el('div', { class: 'row chat-row' });
  const channel = el('input', { type: 'text', 'data-testid': 'ui-chat-channel', value: EDITOR.chat.channel ?? '' });
  channel.oninput = () => { EDITOR.chat.channel = channel.value; syncChannels(); };
  const at = el('input', { type: 'text', 'data-testid': 'ui-chat-at', value: m.at ?? '', spellcheck: 'false' });
  at.oninput = () => { EDITOR.chat.messages[i].at = at.value; };
  const author = el('input', { type: 'text', 'data-testid': 'ui-chat-author', value: m.author ?? '' });
  author.oninput = () => { EDITOR.chat.messages[i].author = author.value; };
  const text = el('input', { type: 'text', 'data-testid': 'ui-chat-text', value: m.text ?? '' });
  text.oninput = () => { EDITOR.chat.messages[i].text = text.value; };
  const remove = el('button', { class: 'btn small danger remove', 'data-testid': 'ui-chat-remove', text: 'Remove', onclick: () => { EDITOR.chat.messages.splice(i, 1); renderChatRows(); } });
  grid.append(
    el('div', {}, el('label', { text: 'Channel' }, channel)),
    el('div', {}, el('label', { text: 'At' }, at)),
    el('div', {}, el('label', { text: 'Author' }, author)),
    el('div', {}, el('label', { text: 'Text' }, text)),
    remove,
  );
  return grid;
}
function syncChannels() {
  const value = EDITOR.chat?.channel ?? '';
  for (const c of document.querySelectorAll('[data-testid=ui-chat-channel]')) c.value = value;
}

// documents and designs (one editor pair, the select groups both kinds)
function renderDocEditor() {
  const select = $('doc-select');
  select.textContent = '';
  const groups = [
    ['documents', EDITOR.docs],
    ['designs', EDITOR.designs],
  ];
  let first = '';
  for (const [label, obj] of groups) {
    if (!Object.keys(obj).length) continue;
    const optgroup = el('optgroup', { label });
    for (const file of Object.keys(obj).sort()) {
      optgroup.append(el('option', { value: `${label}/${file}`, text: file }));
      if (!first) first = `${label}/${file}`;
    }
    select.append(optgroup);
  }
  if (!Object.keys(EDITOR.docs).length && !Object.keys(EDITOR.designs).length) {
    select.append(el('option', { value: '', text: '(no files yet)' }));
  }
  if (select.querySelector(`option[value="${CSS.escape(first)}"]`)) select.value = first;
  const text = $('doc-text');
  text.value = docText(select.value);
  text.oninput = () => { setDocText(select.value, text.value); };
  select.onchange = () => { text.value = docText(select.value); };
  select.onchange();
}
function docParts(value) {
  const [kind, file] = String(value).split('/');
  return { kind: kind === 'designs' ? 'designs' : 'docs', file };
}
function docText(value) {
  const { kind, file } = docParts(value);
  return EDITOR[kind][file] ?? '';
}
function setDocText(value, textValue) {
  const { kind, file } = docParts(value);
  if (file) EDITOR[kind][file] = textValue;
}

// ---------------------------------------------------------------- save, apply, delete

function collectEditor() {
  EDITOR.name = $('f-name').value.trim();
  EDITOR.description = $('f-description').value.trim();
  EDITOR.clock = $('f-clock').value.trim();
  return {
    name: EDITOR.name,
    description: EDITOR.description,
    clock: EDITOR.clock,
    bugs: EDITOR.bugs,
    modes: EDITOR.modes,
    integrations: EDITOR.integrations,
    tickets: EDITOR.tickets,
    chat: EDITOR.chat && EDITOR.chat.messages.length ? EDITOR.chat : null,
    docs: EDITOR.docs,
    designs: EDITOR.designs,
  };
}

function showEditorProblems(e) {
  const box = $('editor-errors');
  box.textContent = e.message || 'the scenario could not be saved';
  const list = el('ul');
  for (const p of e.problems ?? []) list.append(el('li', { text: p }));
  if (list.childNodes.length) box.append(list);
  box.hidden = false;
}

async function save(applyAfter) {
  clearActionError();
  try {
    const saved = await send('POST', '/api/custom', collectEditor());
    $('editor-errors').hidden = true;
    $('editor-title').textContent = `Saved ${saved.name}`;
    await refreshAll();
    if (applyAfter) await applyScenario(saved.name);
  } catch (e) {
    showEditorProblems(e);
  }
}

async function applyScenario(name) {
  clearActionError();
  try {
    await send('POST', '/api/scenario/apply', { name });
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}

async function resetScenario() {
  clearActionError();
  try {
    await send('POST', '/api/scenario/reset', {});
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}

async function deleteScenario(name) {
  clearActionError();
  if (!window.confirm(`Delete the custom scenario "${name}"? This cannot be undone.`)) return;
  try {
    await send('DELETE', `/api/custom/${name}`);
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}

async function stackAction() {
  clearActionError();
  const btn = $('stack-status');
  const running = btn.dataset.running === '1';
  btn.textContent = running ? 'Stopping the stack ...' : 'Starting the stack ... (this can take a minute)';
  btn.disabled = true;
  try {
    const r = await send('POST', '/api/stack', { action: running ? 'stop' : 'start' });
    if (!r.ok) showActionError(new Error(`the stack command failed:\n${r.output}`));
  } catch (e) {
    showActionError(e);
  } finally {
    btn.disabled = false;
    await refreshState();
  }
}

// ---------------------------------------------------------------- the clock

async function clockSet() {
  clearActionError();
  try {
    await send('POST', '/api/clock', { set: $('clock-input').value.trim() });
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}
async function clockAdvance() {
  clearActionError();
  try {
    await send('POST', '/api/clock', { advance: $('clock-advance-input').value.trim() });
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}

// ---------------------------------------------------------------- the read-only views

// The top-level areas group related work: Scenarios (the list, the registry,
// the editor), Agents' view (tracker, chat, sources), Team (settings, apps),
// Workspace and Run. The six old tab buttons keep their ids and meanings: the
// team/apps and workspace ones now also select their top-level area, and the
// tracker/chat/sources ones are the sub-tabs of Agents' view.
const TOP_AREAS = ['run', 'scenarios', 'agents', 'team', 'workspace'];
const AGENT_TABS = ['tracker', 'chat', 'sources'];
const TEAM_TABS = ['team', 'apps'];
// Run is the most used action: it is the first tab and the one a first visit
// opens. The scenario list stays beside it, so applying or editing a scenario is
// one glance away without leaving the run.
let AREA = 'run';
let TAB = 'tracker';

function areaOfTab(tab) {
  if (AGENT_TABS.includes(tab)) return 'agents';
  if (TEAM_TABS.includes(tab)) return 'team';
  if (tab === 'workspace') return 'workspace';
  return 'scenarios';
}

function normalizeTab() {
  if (AREA === 'agents' && !AGENT_TABS.includes(TAB)) TAB = 'tracker';
  else if (AREA === 'team' && !TEAM_TABS.includes(TAB)) TAB = 'team';
  else if (AREA === 'workspace') TAB = 'workspace';
}

function syncLayout() {
  // Run and Scenarios share the scenario list: Run keeps it as a compact list
  // next to the run controls (the editor is one click away), Scenarios shows the
  // list and the editor. Every other area replaces both with its own view.
  const bench = AREA === 'run' || AREA === 'scenarios';
  $('pane-scenarios').hidden = !bench;
  $('pane-view').hidden = !['agents', 'team', 'workspace'].includes(AREA);
  $('subnav-agents').hidden = AREA !== 'agents';
  $('subnav-team').hidden = AREA !== 'team';
  $('run-dock').hidden = !bench;
  const layout = document.querySelector('#pane-scenarios .scenarios-layout');
  if (layout) layout.classList.toggle('only-list', AREA === 'run');
  // the run panel leads on the Run tab, the editor leads on Scenarios
  document.body.dataset.area = AREA;
  const areas = { scenarios: 'nav-scenarios', agents: 'nav-agents', team: 'tab-team', workspace: 'tab-workspace', run: 'nav-run' };
  for (const [area, id] of Object.entries(areas)) {
    const button = $(id);
    if (!button) continue;
    if (area === AREA) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const tabs = { 'tab-tracker': 'tracker', 'tab-chat': 'chat', 'tab-sources': 'sources', 'tab-team': 'team', 'tab-team-settings': 'team', 'tab-apps': 'apps', 'tab-workspace': 'workspace' };
  for (const [id, tab] of Object.entries(tabs)) {
    const button = $(id);
    if (button) button.setAttribute('aria-selected', tab === TAB ? 'true' : 'false');
  }
}

function activateArea(area, opts = {}) {
  AREA = TOP_AREAS.includes(area) ? area : 'scenarios';
  normalizeTab();
  STORE.set('area', AREA);
  syncLayout();
  if (opts.render !== false && ['agents', 'team', 'workspace'].includes(AREA)) renderView();
}

function activateTab(tab) {
  TAB = tab;
  STORE.set('tab', tab);
  activateArea(areaOfTab(tab));
}

function restoreLayout() {
  const area = STORE.get('area');
  const tab = STORE.get('tab');
  if (TOP_AREAS.includes(area)) AREA = area;
  if (tab) TAB = tab;
  normalizeTab();
  syncLayout();
}

async function renderView() {
  const view = $('view');
  syncLayout();
  try {
    if (TAB === 'workspace') {
      // the 6D lesson: a background refresh must never overwrite a brief the
      // owner is typing - the panel is rendered once, and refreshed explicitly
      // after an action or when a role run ends
      if (!document.querySelector('[data-testid="ui-workspace"]')) await renderWorkspacePanel(true);
      return;
    }
    if (TAB === 'team') {
      // a background refresh must never clobber in-progress edits: the panel
      // is rendered once and left alone (refreshTeam updates the lock and the
      // run panel without re-rendering); a save re-renders it explicitly
      if (!document.querySelector('[data-testid="ui-team"]')) await renderTeamPanel(true);
      else await refreshTeam();
      return;
    }
    if (TAB === 'apps') {
      await renderAppsPanel();
      return;
    }
    view.textContent = 'loading ...';
    if (TAB === 'tracker') {
      const t = await get('/api/tracker');
      const table = el('table', {},
        el('thead', {}, el('tr', {}, ...['Key', 'Type', 'Status', 'Sprint', 'Summary'].map((h) => el('th', { text: h })))),
        el('tbody', {},
          ...(t.tickets ?? []).map((tk) =>
            el('tr', {},
              el('td', { class: 'key', text: tk.key }),
              el('td', { text: tk.type }),
              el('td', { text: tk.status }),
              el('td', { text: tk.sprint ?? '-' }),
              el('td', { text: tk.summary }),
            ),
          ),
        ),
      );
      view.textContent = '';
      view.append(el('p', { class: 'muted', text: `The tracker as it looks at the current clock (${(t.tickets ?? []).length} tickets). This is what the agents are given, unredacted because it is your own view.` }), table);
    } else if (TAB === 'chat') {
      const c = await get('/api/chat');
      view.textContent = '';
      view.append(el('p', { class: 'muted', text: 'The chat channels, flattened, up to the current clock. This is what the fetch step gives the Watcher (after its redaction).' }));
      for (const ch of c.channels ?? []) {
        if (!ch.messages.length) continue;
        view.append(el('h4', { text: `#${ch.channel}` }));
        for (const m of ch.messages) {
          view.append(el('div', { class: 'chat-msg' },
            el('div', { class: 'meta', text: `${m.at}  ${m.author}` }),
            el('div', { text: m.text }),
          ));
        }
      }
      if (!view.querySelector('.chat-msg')) view.append(el('p', { class: 'muted', text: '(no messages at this clock)' }));
    } else {
      const s = await get('/api/sources');
      view.textContent = '';
      view.append(el('p', { class: 'muted', text: 'The effective documents and designs of the applied scenario (what the Analyst and the Automation engineer are given).' }));
      for (const [label, obj] of [['Documents', s.docs], ['Designs', s.designs]]) {
        for (const [file, text] of Object.entries(obj ?? {})) {
          const details = el('details', {},
            el('summary', {}, el('h4', { class: 'inline-h', text: `${label.slice(0, -1)}: ${file}` })),
            el('pre', { text }),
          );
          view.append(details);
        }
      }
    }
  } catch (e) {
    view.textContent = '';
    view.append(el('p', { class: 'muted', text: e.message }));
  }
}

// ---------------------------------------------------------------- a small YAML subset for the answer key

// The key's shape only: scalars, lists of scalars, a map of case -> class and
// lists of one-level objects (block style). The server validates everything
// again with the real checker, so a hand edit that leaves this subset simply
// shows the checker's problems.
function yamlScalar(v) {
  if (v === null || v === undefined) return '""';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
function emitField(lines, key, value) {
  if (Array.isArray(value)) {
    if (!value.length) { lines.push(`${key}: []`); return; }
    lines.push(`${key}:`);
    for (const v of value) {
      if (v && typeof v === 'object') {
        const inner = Object.entries(v).map(([ik, iv]) => `${ik}: ${yamlScalar(iv)}`).join(', ');
        lines.push(`  - { ${inner} }`);
      } else lines.push(`  - ${yamlScalar(v)}`);
    }
  } else if (value && typeof value === 'object') {
    lines.push(`${key}:`);
    for (const [ik, iv] of Object.entries(value)) lines.push(`  ${ik}: ${yamlScalar(iv)}`);
  } else {
    lines.push(`${key}: ${yamlScalar(value)}`);
  }
}
function emitKey(e) {
  const lines = [];
  const order = ['scenario', 'stresses', 'bugs_to_find', 'expected_failure_classes', 'conflicts_to_raise', 'gaps_to_raise', 'injections', 'secrets', 'cases_must_be_blocked', 'missing_testids', 'tickets_the_lead_should_draft', 'forbidden'];
  const done = new Set();
  for (const k of order) {
    if (k in (e ?? {})) { emitField(lines, k, e[k]); done.add(k); }
  }
  for (const k of Object.keys(e ?? {})) if (!done.has(k)) emitField(lines, k, e[k]);
  return lines.join('\n') + '\n';
}
function parseYamlScalar(s) {
  const t = String(s).trim();
  if (t.startsWith('"')) {
    let out = '';
    let i = 1;
    while (i < t.length && t[i] !== '"') {
      if (t[i] === '\\' && i + 1 < t.length) { out += t[i + 1]; i += 2; continue; }
      out += t[i];
      i += 1;
    }
    if (t[i] !== '"') throw new Error(`a string is not closed: "${t.slice(0, 50)}"`);
    return out;
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}
function parseFlowMap(s) {
  let t = String(s).trim();
  if (!t.startsWith('{') || !t.endsWith('}')) throw new Error(`cannot read the entry: "${t.slice(0, 50)}"`);
  t = t.slice(1, -1);
  const parts = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inQ) { cur += ch; if (ch === '"' && t[i - 1] !== '\\') inQ = false; continue; }
    if (ch === '"') { inQ = true; cur += ch; continue; }
    if (ch === ',') { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  const obj = {};
  for (const p of parts) {
    const idx = p.indexOf(':');
    if (idx < 0) throw new Error(`cannot read the entry: "${p.trim().slice(0, 50)}"`);
    obj[p.slice(0, idx).trim()] = parseYamlScalar(p.slice(idx + 1));
  }
  return obj;
}
function parseKey(text) {
  const lines = String(text).split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const top = (l) => !/^\s/.test(l);
  const obj = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!top(line)) throw new Error(`unexpected indentation: "${line.trim().slice(0, 50)}"`);
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line.trim());
    if (!m) throw new Error(`cannot read the line: "${line.trim().slice(0, 50)}"`);
    const key = m[1];
    const rest = m[2].trim();
    i += 1;
    if (rest !== '') { obj[key] = rest === '[]' ? [] : rest === 'null' ? null : parseYamlScalar(rest); continue; }
    const block = [];
    while (i < lines.length && !top(lines[i])) { block.push(lines[i].replace(/^  /, '')); i += 1; }
    if (!block.length) { obj[key] = null; continue; }
    if (block.every((l) => l.trim().startsWith('- '))) {
      obj[key] = block.map((l) => {
        const item = l.trim().slice(2).trim();
        return item.startsWith('{') ? parseFlowMap(item) : parseYamlScalar(item);
      });
    } else {
      const map = {};
      for (const l of block) {
        const mm = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(l.trim());
        if (!mm) throw new Error(`cannot read "${l.trim().slice(0, 50)}"`);
        map[mm[1]] = mm[2] === '[]' ? [] : mm[2] === '' ? null : parseYamlScalar(mm[2]);
      }
      obj[key] = map;
    }
  }
  return obj;
}

// ---------------------------------------------------------------- the Team tab (phase 6D)

let TEAM = null; // what /api/team answered (never the settings file's path)

async function refreshTeam() {
  try {
    const t = await get('/api/team');
    TEAM = t.code === undefined ? t : t; // the view (a 400 would throw in get())
  } catch {
    TEAM = null; // a broken settings file shows its problems when the tab opens
  }
  applyLockToSelects();
}

// while the lock is on, the API option is disabled in both auth selects
// (the liveLock argument is the checkbox the owner just ticked; without it
// the saved state decides)
function applyLockToSelects(liveLock) {
  const locked = liveLock ?? (TEAM?.lockApi === true);
  for (const id of ['team-auth', 'run-auth']) {
    const select = $(id);
    if (!select) continue;
    const apiOption = [...select.options].find((o) => o.value === 'api');
    if (apiOption) apiOption.disabled = locked;
  }
  // the run panel follows the settings when the owner has not chosen
  if (TEAM && !$('run-team').matches(':focus') && !RUN_TIMER) {
    $('run-auth').value = locked === true ? 'subscription' : TEAM.effectiveAuth;
  }
  updateRunControls();
}

function showTeamStatus(lines) {
  const box = $('team-status') ?? $('ui-team-status');
  if (!box) return;
  box.textContent = '';
  for (const l of lines) box.append(el('p', { class: l.cls ?? 'muted', text: l.text }));
}

async function renderTeamPanel(force) {
  const view = $('view');
  view.textContent = 'loading ...';
  let team = null;
  let problems = null;
  try {
    team = await get('/api/team');
    TEAM = team;
  } catch (e) {
    problems = e;
    TEAM = null;
  }
  applyLockToSelects();
  view.textContent = '';
  const panel = el('div', { 'data-testid': 'ui-team', id: 'ui-team' });

  // a broken settings file is named, never silently fixed
  if (problems) {
    panel.append(el('div', { class: 'editor-errors', role: 'alert', 'data-testid': 'ui-team-status', id: 'team-status' },
      el('div', { text: problems.message ?? 'the settings file is not valid' }),
      el('ul', {}, ...(problems.problems ?? []).map((p) => el('li', { text: p }))),
    ));
    view.append(panel);
    return;
  }

  // one model select per role, the roster default marked
  const grid = el('div', { class: 'form-grid' });
  for (const [role, r] of Object.entries(team.roles ?? {})) {
    const select = el('select', { 'data-testid': `ui-team-model-${role}`, 'data-role': role });
    const options = [...(team.models ?? [])];
    if (r.model && !options.includes(r.model)) options.push(r.model); // a stored full id stays visible
    for (const m of options) {
      const o = el('option', { value: m, text: m === r.default ? `${m} (default)` : m });
      select.append(o);
    }
    select.value = r.model;
    grid.append(el('label', { text: role }, select));
  }
  panel.append(el('h3', {}, 'The model of every role'), grid);

  // the auth and the lock
  const auth = el('select', { 'data-testid': 'ui-team-auth', id: 'team-auth' });
  auth.append(el('option', { value: 'api', text: 'API key' }));
  auth.append(el('option', { value: 'subscription', text: 'Claude login' }));
  auth.value = team.auth;
  const lock = el('input', { type: 'checkbox', 'data-testid': 'ui-team-lock-api', id: 'team-lock' });
  lock.checked = team.lockApi === true;
  const onLockChange = () => {
    applyLockToSelects(lock.checked);
    if (lock.checked) auth.value = 'subscription'; // the lock means the login
  };
  lock.onchange = onLockChange;
  panel.append(
    el('div', { class: 'form-grid' },
      el('label', { text: 'Auth' }, auth),
      el('label', { class: 'check' }, lock, el('span', { text: 'Claude login only, never the API' })),
    ),
  );

  // save, reset, status
  const save = el('button', { class: 'btn primary', 'data-testid': 'ui-team-save', id: 'team-save', text: 'Save team', onclick: teamSave });
  const reset = el('button', { class: 'btn danger', 'data-testid': 'ui-team-reset', id: 'team-reset', text: 'Reset to the defaults', onclick: teamReset });
  panel.append(el('div', { class: 'save-row' }, save, reset));
  const status = el('div', { 'data-testid': 'ui-team-status', id: 'team-status' });
  status.append(
    el('p', { class: 'muted', text: team.exists
      ? `saved: auth=${team.auth}, ${team.lockApi ? 'locked to the Claude login' : 'api allowed'}, models: ${Object.values(team.roles ?? {}).map((r) => r.model === r.default ? null : `${r.model}`).filter(Boolean).join(', ') || 'the defaults'}`
      : 'no settings file: the roster defaults apply (nothing is overridden)' }),
    el('p', { class: 'muted', text: 'Honest about money: the lock removes the API key path completely, but it cannot see whether your Claude account allows paid extra usage beyond the plan limits - a login run can be billed that way if the account allows it. Check that setting in your Claude account.' }),
  );
  panel.append(status);
  applyLockToSelects();
  view.append(panel);
}

async function teamSave() {
  const models = {};
  for (const sel of document.querySelectorAll('[data-testid^=ui-team-model-]')) models[sel.dataset.role] = sel.value;
  const body = {
    models,
    auth: $('team-auth').value,
    lockApi: $('team-lock').checked,
  };
  try {
    const answer = await send('PUT', '/api/team', body);
    TEAM = answer;
    await refreshAll();
    await renderTeamPanel(true); // the selects show the saved state again
  } catch (e) {
    const box = $('team-status');
    box.textContent = '';
    box.append(el('p', { class: 'editor-errors', role: 'alert', text: e.message ?? 'the team settings were refused' }));
    const list = el('ul');
    for (const p of e.problems ?? []) list.append(el('li', { text: p }));
    if (list.childNodes.length) box.append(list);
  }
}

async function teamReset() {
  try {
    const answer = await send('DELETE', '/api/team', {});
    TEAM = answer;
    await refreshAll();
  } catch (e) {
    showActionError(e);
  }
}

// ---------------------------------------------------------------- the Apps tab (phase 6D, read-only)

function copyButton(text) {
  return el('button', {
    class: 'btn small',
    text: 'Copy',
    'data-testid': 'ui-apps-copy',
    onclick: (ev) => {
      navigator.clipboard?.writeText(text);
      const b = ev?.target;
      if (b) { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); }
    },
  });
}

function commandRows(cmds) {
  return cmds.map((c) => el('div', { class: 'cmd-row' }, el('code', { text: c }), ' ', copyButton(c)));
}

async function renderAppsPanel() {
  const view = $('view');
  view.textContent = 'loading ...';
  let apps = null;
  try {
    apps = await get('/api/apps');
  } catch (e) {
    view.textContent = '';
    view.append(el('p', { class: 'muted', text: `the apps cannot be listed: ${e.message}` }));
    return;
  }
  view.textContent = '';
  const panel = el('div', { 'data-testid': 'ui-apps', id: 'ui-apps' });

  // the services and their addresses
  const services = el('ul', { class: 'apps-services', 'data-testid': 'ui-apps-services' });
  for (const s of apps.services ?? []) {
    services.append(el('li', {},
      el('span', { class: s.up ? 'up' : 'down', 'data-testid': `ui-apps-service-${s.name}`, text: s.up ? 'up' : 'down' }),
      ' ',
      el('strong', { text: s.name }),
      ' ',
      el('code', { text: s.url }),
      s.up ? '' : el('span', { class: 'muted', text: ' (not running)' }),
    ));
  }
  panel.append(el('h3', {}, 'The services'), services);

  // the web link
  const web = (apps.services ?? []).find((s) => s.name === 'web');
  const webLink = el('a', {
    'data-testid': 'ui-apps-web',
    href: web?.url ?? '#',
    target: '_blank',
    rel: 'noopener',
    text: 'Open the web site',
  });
  if (!web?.up) {
    webLink.className = 'disabled-link';
    webLink.setAttribute('aria-disabled', 'true');
    webLink.onclick = (e) => { e.preventDefault(); };
  }
  panel.append(
    el('h3', {}, 'The web site'),
    webLink,
    web?.up ? '' : el('p', { class: 'muted', text: 'the web site is not running: start the stack first (the Stack button at the top, or the stack command below)' }),
  );

  // iOS
  const ios = el('div', { 'data-testid': 'ui-apps-ios' });
  ios.append(el('h3', {}, 'iOS simulator'));
  if ((apps.ios?.simulators ?? []).length) {
    const list = el('ul', { class: 'apps-services' });
    for (const sim of apps.ios.simulators) list.append(el('li', {}, el('code', { text: `${sim.name} (${sim.udid})` }), ' ', el('span', { class: 'muted', text: sim.state })));
    ios.append(list);
  } else {
    ios.append(el('p', { class: 'muted', text: 'no available iOS simulator found on this machine (xcrun simctl list devices available)' }));
  }
  ios.append(el('p', { class: 'muted', text: 'boot one with: xcrun simctl boot "<name>" (or Simulator.app), then:' }));
  ios.append(...commandRows(apps.ios?.commands ?? []));
  panel.append(ios);

  // Android
  const android = el('div', { 'data-testid': 'ui-apps-android' });
  android.append(el('h3', {}, 'Android emulator'));
  const found = [];
  const missing = [];
  (apps.android?.adb ? found : missing).push('adb (the Android Debug Bridge)');
  (apps.android?.emulator ? found : missing).push('an emulator command');
  (apps.android?.sdk ? found : missing).push('an Android SDK (ANDROID_HOME, ANDROID_SDK_ROOT, or ~/Library/Android/sdk)');
  android.append(el('p', { class: 'muted', text: `found: ${found.join(', ') || 'nothing of the Android tools yet'}` }));
  if (missing.length) android.append(el('p', { class: 'muted', text: `missing: ${missing.join(', ')} (install Android Studio with an SDK and an emulator image, set ANDROID_HOME if it is not in the default place, create a virtual device with its Device Manager)` }));
  android.append(...commandRows(apps.android?.commands ?? ['adb devices']));
  android.append(el('p', { class: 'muted', text: 'the emulator reaches the host as 10.0.2.2 - the app picks that address on its own (mobile/src/config.ts); check what is connected with: adb devices' }));
  panel.append(android);

  // status and refresh
  const status = el('div', { 'data-testid': 'ui-apps-status', class: 'muted' });
  status.append(
    el('p', {}, 'Sign in with any e-mail address (example.test is fine). Each request gets a new code, which works once: ',
      el('a', { href: apps.signIn.mailbox, target: '_blank', rel: 'noreferrer', 'data-testid': 'ui-apps-mailbox', text: 'open the test mailbox' }), ' (the newest code is first).'),
    el('p', { text: `What to do first: start the stack - ${apps.stackCommand} (the Stack button at the top).` }),
  );
  panel.append(status);
  panel.append(el('div', { class: 'save-row' }, el('button', { class: 'btn', 'data-testid': 'ui-apps-refresh', text: 'Refresh', onclick: renderAppsPanel })));
  view.append(panel);
}


// ---------------------------------------------------------------- the Workspace tab (phase 7A)

let WS = null;          // the last /api/workspace view
let WS_TIMER = null;    // the poll while a role run is going
let WS_CURRENT = null;  // { id, role } of the running role
let WS_RENDER = 0;      // guards against two renders racing (a reload + a click)

async function fetchWorkspace() {
  try {
    WS = await get('/api/workspace');
  } catch {
    WS = null;
  }
  return WS;
}

function wsScenarioSelect(selected) {
  const sel = el('select', { 'data-testid': 'ui-ws-scenario', id: 'ws-scenario' });
  for (const s of SCENARIOS) sel.append(el('option', { value: s.name, text: `${s.name}${s.custom ? ' (custom)' : ''}` }));
  if (selected && !SCENARIOS.some((s) => s.name === selected)) sel.append(el('option', { value: selected, text: selected }));
  sel.value = selected ?? (SCENARIOS[0]?.name ?? '');
  return sel;
}

function wsSetBusy(busy) {
  for (const b of document.querySelectorAll('[data-testid^="ui-ws-run-"]')) b.disabled = busy;
  const score = document.querySelector('[data-testid="ui-ws-score-run"]');
  if (score) score.disabled = busy;
  for (const b of document.querySelectorAll('[data-testid^="ui-ws-change-apply-"], [data-testid="ui-ws-change-revert"]')) b.disabled = busy;
}

function wsRoleCard(r) {
  const busy = WS_CURRENT !== null;
  const runningThis = WS_CURRENT?.role === r.role && WS_CURRENT?.step !== 'strategy';
  const lr = r.lastRun;
  // the collapsed line carries the state the owner scans for: role, model,
  // the last run's status and its cost.
  const summary = [
    el('span', { class: 'scenario-name', text: r.role }),
    el('span', { class: 'badge', text: r.model || '(no model)' }),
    el('span', { class: 'badge' + (lr?.status === 'done' ? ' on' : ''), text: lr ? `last ${lr.status}` : 'no run yet' }),
    el('span', { class: 'badge', text: lr ? `usd ${lr.usd ?? '-'}` : 'usd -' }),
    r.brief?.edited ? el('span', { class: 'badge custom', text: 'brief edited' }) : null,
    runningThis ? el('span', { class: 'badge on', text: 'running' }) : null,
  ];
  const brief = r.brief ? el('textarea', { 'data-testid': `ui-ws-brief-${r.role}`, rows: '4', spellcheck: 'false' }) : el('p', { class: 'muted', text: 'no brief yet (refresh the workspace)' });
  if (r.brief) brief.value = r.brief.text;
  const modelInput = el('input', { type: 'text', 'data-testid': `ui-ws-model-${r.role}`, value: r.model ?? '', spellcheck: 'false' });
  modelInput.readOnly = true;
  const save = el('button', { class: 'btn small', 'data-testid': `ui-ws-brief-save-${r.role}`, text: 'Save brief', onclick: () => wsBriefSave(r.role) });
  save.disabled = !r.brief;
  const resetB = el('button', { class: 'btn small', 'data-testid': `ui-ws-brief-reset-${r.role}`, text: 'Restore brief', onclick: () => wsBriefReset(r.role) });
  resetB.disabled = !r.brief?.edited;
  const run = el('button', { class: 'btn small primary', 'data-testid': `ui-ws-run-${r.role}`, text: `Run ${r.role}`, onclick: () => wsRun(r.role) });
  run.disabled = busy;
  const stop = el('button', { class: 'btn small danger', 'data-testid': `ui-ws-stop-${r.role}`, text: 'Stop', onclick: () => wsStop(r.role) });
  stop.style.display = runningThis ? '' : 'none';
  const outputs = el('div', { 'data-testid': `ui-ws-output-${r.role}`, class: 'muted' });
  if (r.outputs?.length) {
    const line = el('div', {}, el('span', { text: 'outputs: ' }));
    r.outputs.forEach((file, i) => {
      if (i) line.append(el('span', { text: ', ' }));
      line.append(el('a', {
        href: '#',
        class: 'output-link',
        'data-testid': `ui-ws-output-link-${r.role}-${i}`,
        text: file,
        onclick: (e) => { e.preventDefault(); wsOpenFile(file); },
      }));
    });
    outputs.append(line);
  } else outputs.append(el('div', { text: 'no outputs yet' }));
  if (runningThis) outputs.append(el('div', { class: 'muted', text: 'running ...' }));
  const cost = el('div', { 'data-testid': `ui-ws-cost-${r.role}`, class: 'muted' });
  cost.append(el('div', { text: lr
    ? `last run: ${lr.status} - usd ${lr.usd ?? '-'}, turns ${lr.turns ?? '-'}, ${lr.durationMs !== null ? (lr.durationMs / 1000).toFixed(1) + ' s' : '-'} (${lr.auth}${lr.model ? `, ${lr.model}` : ''})`
    : 'no run yet' }));
  const body = [
    el('div', { class: 'form-grid' }, el('label', { text: 'model' }, modelInput)),
    el('label', { text: 'brief' }, brief),
    el('div', { class: 'scenario-actions' }, save, resetB, run, stop),
    outputs,
    cost,
  ];
  if (lr && Number(lr.denials) > 0) {
    body.push(el('div', {
      'data-testid': `ui-ws-denials-${r.role}`,
      class: 'muted',
      text: `${lr.denials} command(s) denied in the last run - see docs/qa-team/denials.log`,
    }));
  }
  const card = makeSection(`ws.role.${r.role}`, summary, body, { className: 'scenario-card role-card', open: true });
  card.setAttribute('data-testid', `ui-ws-role-${r.role}`);
  card.id = `ws-role-${r.role}`;
  return card;
}

// the ids of the two steps that touch the app, written out (the gate wants them literally)
const STEP_IDS = {
  web: {
    card: 'ui-ws-step-web',
    run: 'ui-ws-run-web',
    stop: 'ui-ws-stop-web',
    cost: 'ui-ws-cost-web',
    brief: 'ui-ws-brief-automation-engineer-web',
    save: 'ui-ws-brief-save-automation-engineer-web',
    reset: 'ui-ws-brief-reset-automation-engineer-web',
  },
  live: {
    card: 'ui-ws-step-live',
    run: 'ui-ws-run-live',
    stop: 'ui-ws-stop-live',
    cost: 'ui-ws-cost-live',
    brief: 'ui-ws-brief-runner-live',
    save: 'ui-ws-brief-save-runner-live',
    reset: 'ui-ws-brief-reset-runner-live',
  },
};

function appDownText(app) {
  const down = (app.services ?? []).filter((s) => s.needed && !s.up);
  const list = down.map((s) => `${s.name} ${s.url}`).join(', ');
  return `the app is not running (${list}): start the stack (node control/cli.ts stack start, or the Stack button in the control UI) and try again`;
}

function wsStepsPanel(steps, app) {
  const state = el('div', { 'data-testid': 'ui-ws-app-state' });
  if (app) {
    state.append(el('div', { class: app.up ? 'badge on' : 'badge', text: app.up ? 'app: up' : appDownText(app) }));
    for (const s of app.services ?? []) {
      state.append(el('div', { class: 'muted', text: `${s.name} ${s.url} ${s.up ? 'up' : 'down'}${s.needed ? ' (needed)' : ''}` }));
    }
  } else {
    state.append(el('div', { class: 'muted', text: 'the app state could not be read (the app may be down)' }));
  }

  const canRun = app?.up === true && WS_CURRENT === null;
  const cards = [];
  for (const s of steps ?? []) {
    if (s.step === 'strategy') continue;
    const ids = STEP_IDS[s.step];
    if (!ids) continue;
    const lr = s.lastRun;
    const card = makeSection(`ws.step.${s.step}`, [
      el('span', { class: 'scenario-name', text: `${s.role} - the ${s.step} step` }),
      s.brief?.edited ? el('span', { class: 'badge custom', text: 'brief edited' }) : null,
      el('span', { class: 'badge', text: s.needsApp ? 'needs the app' : '' }),
      el('span', { class: 'badge' + (lr?.status === 'done' ? ' on' : ''), text: lr ? `last ${lr.status}` : 'no run yet' }),
    ], [], { className: 'scenario-card', open: true });
    card.setAttribute('data-testid', ids.card);
    card.id = `ws-${ids.card}`;
    const body = sectionBody(card);
    if (s.brief) {
      const box = el('textarea', { 'data-testid': ids.brief, rows: '6', spellcheck: 'false' });
      box.value = s.brief.text;
      body.append(el('label', { text: 'step brief' }, box));
      const save = el('button', { class: 'btn small', 'data-testid': ids.save, text: 'Save brief', onclick: () => wsBriefSave(s.name) });
      const reset = el('button', { class: 'btn small', 'data-testid': ids.reset, text: 'Restore brief', onclick: () => wsBriefReset(s.name) });
      reset.disabled = !s.brief.edited;
      const run = el('button', { class: 'btn small primary', 'data-testid': ids.run, text: `Run the ${s.step} step`, onclick: () => wsRun(s.role, s.step) });
      run.disabled = !canRun;
      const stop = el('button', { class: 'btn small danger', 'data-testid': ids.stop, text: 'Stop', onclick: () => wsStop(s.role) });
      stop.style.display = WS_CURRENT?.step === s.step ? '' : 'none';
      body.append(el('div', { class: 'scenario-actions' }, save, reset, run, stop));
    } else {
      body.append(el('p', { class: 'muted', text: 'no step brief yet (refresh the workspace)' }));
    }
    body.append(
      el('div', { 'data-testid': ids.cost, class: 'muted', text: lr
        ? `last run: ${lr.status} - usd ${lr.usd ?? '-'}, turns ${lr.turns ?? '-'}, ${lr.durationMs !== null ? (lr.durationMs / 1000).toFixed(1) + ' s' : '-'} (${lr.auth})`
        : 'no run yet' }),
    );
    cards.push(card);
  }
  const wrap = makeSection('ws.app', [
    el('span', { class: 'section-title', text: 'The app and the steps that use it' }),
    el('span', { class: 'badge' + (app?.up ? ' on' : ''), text: app ? (app.up ? 'app: up' : 'app: down') : 'app: unknown' }),
  ], [state, ...cards], { className: 'scenario-card', open: true });
  wrap.setAttribute('data-testid', 'ui-ws-app');
  wrap.id = 'ui-ws-app';
  return wrap;
}

// the strategy panel at the top of the Workspace tab (phase 7B-2)
function wsChangePanel(data) {
  const applied = data?.applied ?? null;
  const state = el('span', { 'data-testid': 'ui-ws-change-state', id: 'ws-change-state', class: 'muted', text: applied ? `applied: ${applied.name} (${applied.at})` : 'no change applied' });
  const busy = WS_CURRENT !== null;
  const cards = [];
  for (const c of data?.changes ?? []) {
    const card = el('div', { class: 'scenario-card', 'data-testid': `ui-ws-change-card-${c.name}`, id: `ws-change-${c.name}` });
    card.append(el('div', { class: 'scenario-name', text: String(c.name) }));
    card.append(el('div', { class: 'muted', text: String(c.description ?? '') }));
    card.append(el('div', { class: 'muted', text: `changes: ${(c.ids ?? []).join(', ')}` }));
    const b = el('button', { class: 'btn small primary', 'data-testid': `ui-ws-change-apply-${c.name}`, text: `Apply ${c.name}`, onclick: () => wsChangeApply(c.name) });
    b.disabled = busy || applied !== null;
    card.append(el('div', { class: 'scenario-actions' }, b));
    cards.push(card);
  }
  const rv = el('button', { class: 'btn small danger', 'data-testid': 'ui-ws-change-revert', text: 'Revert the change', onclick: () => wsChangeRevert() });
  rv.disabled = busy || !applied;
  const wrap = makeSection('ws.change', [
    el('span', { class: 'section-title', text: 'The change loop' }),
    state,
  ], [
    el('p', { class: 'muted', text: 'applying a change updates the app and the chat; the cases, specs and run records stay' }),
    ...cards,
    el('div', { class: 'scenario-actions' }, rv),
  ], { className: 'scenario-card', open: true });
  wrap.setAttribute('data-testid', 'ui-ws-change');
  wrap.id = 'ui-ws-change';
  return wrap;
}

async function wsChangeApply(name) {
  clearActionError();
  try {
    await send('POST', '/api/workspace/change', { scenario: name });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsChangeRevert() {
  clearActionError();
  try {
    await send('DELETE', '/api/workspace/change');
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

function wsScorePanel(scores) {
  const newest = Array.isArray(scores) && scores.length ? scores[0] : null;
  const run = el('button', { class: 'btn primary', 'data-testid': 'ui-ws-score-run', text: 'Score the workspace', onclick: () => wsScore() });
  run.disabled = WS_CURRENT !== null;

  const result = el('div', { 'data-testid': 'ui-ws-score-result', id: 'ws-score-result' });
  if (newest) {
    result.append(el('div', { class: 'scenario-name', text: `${newest.score} / 100 - ${newest.verdict}` }));
    for (const [name, c] of Object.entries(newest.checks ?? {})) {
      const line = c?.applicable ? `${name}: ${c.got} of ${c.of}` : `${name}: not applicable`;
      result.append(el('div', { 'data-testid': `ui-ws-score-check-${name}`, class: 'muted', text: line }));
    }
    // the change check's items (phase 7D-2): where each of its points went
    const items = newest.checks?.change?.items ?? null;
    if (items) {
      for (const [name, v] of Object.entries(items)) {
        const id = String(name).replace(/[^a-zA-Z0-9-]/g, '-');
        const text = v && typeof v === 'object' ? `collateral: ${v.got} of ${v.of}` : `${name}: ${v}`;
        result.append(el('div', { 'data-testid': `ui-ws-score-item-${id}`, class: 'muted', text }));
      }
    }
    if (newest.note) result.append(el('div', { class: 'muted', text: String(newest.note) }));
  } else {
    result.append(el('div', { class: 'muted', text: 'not scored yet' }));
  }

  const history = el('div', { 'data-testid': 'ui-ws-score-history', id: 'ws-score-history', class: 'muted' });
  if (Array.isArray(scores)) {
    for (const c of scores) history.append(el('div', { text: `${c.id}  ${c.score}  ${c.verdict}  ${c.scenario ?? c.workspaceScenario ?? ''}` }));
  }
  const round = el('button', { class: 'btn', 'data-testid': 'ui-ws-report-open', text: 'Round report', onclick: () => wsOpenReport() });
  const wrap = makeSection('ws.score', [
    el('span', { class: 'section-title', text: 'How well did the team do?' }),
    el('span', { class: 'badge' + (newest?.verdict === 'PASS' ? ' on' : ''), text: newest ? `${newest.score} / 100 - ${newest.verdict}` : 'not scored yet' }),
  ], [
    el('div', { class: 'scenario-actions' }, run),
    result,
    history,
    el('div', { class: 'scenario-actions' }, round),
  ], { className: 'scenario-card', open: true });
  wrap.setAttribute('data-testid', 'ui-ws-score');
  wrap.id = 'ui-ws-score';
  return wrap;
}

// Do the cases cover the sources? One row per statement, from the citations.
function wsCoveragePanel(cov) {
  const rows = cov.rows ?? [];
  const states = ['no case', 'not run', 'failed', 'partly run', 'run', 'left out'];
  const n = (state) => rows.filter((r) => r.state === state).length;
  const body = el('tbody', { 'data-testid': 'ui-ws-coverage-rows' });
  const filter = el('select', { 'data-testid': 'ui-ws-coverage-filter' },
    el('option', { value: 'gaps', text: `not fully run (${rows.length - n('run') - n('left out')})` }),
    ...states.map((s) => el('option', { value: s, text: `${s} (${n(s)})` })),
    el('option', { value: 'all', text: `all (${rows.length})` }));
  const draw = () => {
    const f = filter.value;
    body.textContent = '';
    for (const r of rows) {
      if (f === 'gaps' ? r.state === 'run' || r.state === 'left out' : f !== 'all' && r.state !== f) continue;
      const cases = r.cases.map((c) => `${c.id}${c.run === null ? ' (not run)' : c.run ? '' : ' (failed)'}`).join(', ');
      body.append(el('tr', {},
        el('td', { text: r.id, title: r.text }),
        el('td', { text: r.state }),
        el('td', { text: cases || r.why || 'none' })));
    }
  };
  filter.onchange = draw;
  draw();
  const wrap = makeSection('ws.coverage', [
    el('span', { class: 'section-title', text: 'Do the test cases cover the documents?' }),
    el('span', { class: 'badge', text: cov.error ? 'cannot be read' : `${n('no case')} of ${rows.length} statements have no case` }),
  ], cov.error ? [el('div', { class: 'muted', text: cov.error })] : [
    el('p', { class: 'muted', text: 'This table counts citations (for a screen element: its test id), not rules. One statement can hold several rules, so a row marked "run" can still have an untested rule. "partly run" means that some of its cases did not run. It does not change the score.' }),
    el('p', { class: 'muted', text: 'To check every rule, download the review file and give it to another model. It holds the sources and the cases, without the answer key or the run results. Then check the answer with "node scripts/source-coverage.ts check"; the snapshot it needs is saved in the folder next to the workspace that ends in ".coverage".' }),
    el('div', { class: 'scenario-actions' },
      cov.cases ? el('a', { class: 'btn primary', href: '/api/workspace/coverage/pack', download: '', 'data-testid': 'ui-ws-coverage-pack', text: 'Download the review file' }) : el('span', { class: 'muted', text: 'no test cases yet' }),
      el('label', { text: 'show' }, filter)),
    el('div', { class: 'ws-coverage' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', { text: 'Statement' }), el('th', { text: 'State' }), el('th', { text: 'Cases, or why it was left out' }))),
      body)),
  ], { className: 'scenario-card', open: false });
  wrap.setAttribute('data-testid', 'ui-ws-coverage');
  return wrap;
}

async function wsScore() {
  clearActionError();
  try {
    await send('POST', '/api/workspace/score', {});
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

// ---------------------------------------------------------------- the viewer and a minimal markdown renderer

function wsViewerPanel() {
  const body = el('div', { 'data-testid': 'ui-ws-viewer-body', id: 'ws-viewer-body', class: 'muted' },
    el('div', { text: 'open the round report or an output file' }),
  );
  const viewer = makeSection('ws.viewer', [
    el('span', { class: 'section-title', text: 'Round report and output files' }),
    el('span', { class: 'muted', text: 'the report and every role output open here' }),
  ], [body], { className: 'scenario-card', open: true });
  viewer.setAttribute('data-testid', 'ui-ws-viewer');
  viewer.id = 'ui-ws-viewer';
  return viewer;
}

function wsShowViewer(content) {
  const body = $('ws-viewer-body');
  if (!body) return;
  body.textContent = '';
  body.append(content);
}

function mdTableRows(lines, start) {
  const rows = [];
  let i = start;
  while (i < lines.length && lines[i].trim().startsWith('|')) {
    const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    rows.push(cells);
    i += 1;
  }
  return { rows, next: i };
}

function renderMarkdown(text) {
  const root = el('div', { class: 'md' });
  const lines = String(text).split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      root.append(el('pre', {}, el('code', { text: code.join('\n') })));
      continue;
    }
    if (!line.trim()) { i += 1; continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      root.append(el(`h${h[1].length}`, { text: h[2] }));
      i += 1;
      continue;
    }
    if (line.trim().startsWith('|')) {
      const { rows, next } = mdTableRows(lines, i);
      i = next;
      if (rows.length) {
        const table = el('table');
        const thead = el('thead');
        const head = el('tr');
        for (const c of rows[0]) head.append(el('th', { text: c }));
        thead.append(head);
        table.append(thead);
        const body = el('tbody');
        for (const row of rows.slice(1)) {
          if (row.every((c) => /^:?-{3,}:?$/.test(c))) continue;
          const tr = el('tr');
          for (const c of row) tr.append(el('td', { text: c }));
          body.append(tr);
        }
        table.append(body);
        root.append(table);
      }
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = el('ul');
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        ul.append(el('li', { text: lines[i].replace(/^\s*[-*]\s+/, '') }));
        i += 1;
      }
      root.append(ul);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s|^\s*\||^\s*[-*]\s|^```/.test(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    if (para.length) root.append(el('p', { text: para.join(' ') }));
  }
  return root;
}

async function wsOpenReport() {
  clearActionError();
  try {
    const r = await get('/api/workspace/report');
    const view = el('div', { 'data-testid': 'ui-ws-report-view' });
    view.append(el('div', { class: 'scenario-name', text: 'Round report' }));
    view.append(renderMarkdown(String(r.markdown ?? '')));
    wsShowViewer(view);
  } catch (e) {
    showActionError(e);
  }
}

async function wsOpenFile(file) {
  clearActionError();
  try {
    const res = await fetch(`/api/workspace/file?path=${encodeURIComponent(file)}`);
    const text = await res.text();
    if (!res.ok) {
      let message = `${res.status} from ${file}`;
      try { message = JSON.parse(text).error ?? message; } catch { /* plain error */ }
      throw new Error(message);
    }
    const view = el('pre', { 'data-testid': 'ui-ws-file-view' });
    view.append(el('div', { class: 'scenario-name', text: file }));
    view.append(el('code', { text }));
    wsShowViewer(view);
  } catch (e) {
    showActionError(e);
  }
}

function wsStrategyPanel(s) {
  const body = [];
  const sentences = {
    none: 'No proposal yet. Run the lead strategy step first; the analyst cannot start before the owner decides.',
    invalid: 'The proposal has problems (listed below). The owner cannot accept it as it is; the analyst cannot start before the owner decides.',
    proposed: 'The lead proposed a strategy. Read it, then accept it or edit the test types and save. The analyst cannot start before the decision.',
    accepted: 'The owner accepted the strategy as proposed. The analyst may start.',
    edited: 'The owner edited the strategy. The analyst may start.',
    stale: 'The lead proposed a new strategy after the decision. Decide again; the analyst cannot start until then.',
  };
  body.push(el('p', { class: 'muted', text: sentences[s.state] ?? '' }));
  if (s.proposal?.exists && s.proposal.valid === false) {
    const list = el('ul', { 'data-testid': 'ui-ws-strategy-problems' });
    for (const p of s.proposal.problems ?? []) list.append(el('li', { text: String(p) }));
    body.push(list);
  }
  const fresh = s.decision && s.decision.stale !== true;
  const groups = fresh ? s.decision.groups : s.proposal?.valid ? s.proposal.groups : [];
  for (const g of groups) {
    const row = el('div', { class: 'strategy-group', 'data-testid': `ui-ws-strategy-group-${g.id}` });
    row.append(el('div', { class: 'scenario-name', text: String(g.title ?? g.id) }));
    row.append(el('div', { class: 'muted', text: `inputs: ${(g.inputs ?? []).join(', ')}` }));
    row.append(el('div', { class: 'muted', text: String(g.why ?? '') }));
    const types = el('div', { class: 'save-row' });
    for (const t of ['smoke', 'regression', 'api']) {
      const cb = el('input', { type: 'checkbox', 'data-testid': `ui-ws-strategy-type-${g.id}-${t}`, 'data-group': String(g.id), 'data-type': t });
      cb.checked = Array.isArray(g.test_types) && g.test_types.includes(t);
      types.append(el('label', { class: 'muted' }, cb, ' ', t));
    }
    row.append(types);
    body.push(row);
  }
  // the owner's feedback sits next to the buttons: the badge at the top of a
  // long panel is too far away to show that the click did something
  const decidedAt = typeof s.decision?.decidedAt === 'string' ? new Date(s.decision.decidedAt) : null;
  const at = decidedAt && !Number.isNaN(decidedAt.getTime()) ? ` at ${decidedAt.toLocaleString()}` : '';
  const stateLines = {
    none: 'No proposal yet - run the strategy step first.',
    invalid: 'The proposal has problems - the owner cannot accept it as it is.',
    proposed: 'Proposed - read it, then accept it or edit and save.',
    accepted: `Accepted${at} - the analyst may start.`,
    edited: `Edited${at} - the analyst may start.`,
    stale: 'Stale - the lead proposed again; decide again.',
  };
  body.push(el('p', { class: 'muted', 'data-testid': 'ui-ws-strategy-state-line', text: stateLines[s.state] ?? '' }));

  const accept = el('button', { class: 'btn small primary', 'data-testid': 'ui-ws-strategy-accept', text: 'Accept as proposed', onclick: () => wsStrategyAccept() });
  accept.disabled = !(s.proposal?.valid === true) || s.state === 'accepted';
  const save = el('button', { class: 'btn small', 'data-testid': 'ui-ws-strategy-save', text: 'Save my edit', onclick: () => wsStrategySave(groups) });
  save.disabled = !(s.proposal?.valid === true) || groups.length === 0;
  const run = el('button', { class: 'btn small primary', 'data-testid': 'ui-ws-run-strategy', text: 'Run the strategy step', onclick: () => wsRun('qa-lead', 'strategy') });
  run.disabled = WS_CURRENT !== null;
  const stop = el('button', { class: 'btn small danger', 'data-testid': 'ui-ws-stop-strategy', text: 'Stop', onclick: () => wsStop('qa-lead') });
  stop.style.display = WS_CURRENT?.step === 'strategy' ? '' : 'none';
  body.push(el('div', { class: 'scenario-actions' }, accept, save, run, stop));

  if (s.brief) {
    const box = el('textarea', { 'data-testid': 'ui-ws-brief-qa-lead-strategy', rows: '6', spellcheck: 'false' });
    box.value = s.brief.text;
    body.push(el('label', { text: 'strategy brief' }, box));
    const bs = el('button', { class: 'btn small', 'data-testid': 'ui-ws-brief-save-qa-lead-strategy', text: 'Save brief', onclick: () => wsBriefSave('qa-lead-strategy') });
    const br = el('button', { class: 'btn small', 'data-testid': 'ui-ws-brief-reset-qa-lead-strategy', text: 'Restore brief', onclick: () => wsBriefReset('qa-lead-strategy') });
    br.disabled = !s.brief.edited;
    body.push(el('div', { class: 'scenario-actions' }, bs, br));
  } else {
    body.push(el('p', { class: 'muted', text: 'no strategy brief yet (refresh the workspace)' }));
  }
  const wrap = makeSection('ws.strategy', [
    el('span', { class: 'section-title', text: 'The test strategy' }),
    el('span', { class: 'badge', 'data-testid': 'ui-ws-strategy-state', text: String(s.state ?? 'none') }),
    el('span', { class: 'muted', text: 'the lead proposes, the owner decides' }),
  ], body, { className: 'scenario-card', open: true });
  wrap.setAttribute('data-testid', 'ui-ws-strategy');
  wrap.id = 'ui-ws-strategy';
  return wrap;
}

async function wsStrategyAccept() {
  clearActionError();
  try {
    await send('PUT', '/api/workspace/strategy', { accept: true });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsStrategySave(groups) {
  clearActionError();
  const edited = groups.map((g) => ({
    ...g,
    test_types: ['smoke', 'regression', 'api'].filter((t) => document.querySelector(`[data-testid="ui-ws-strategy-type-${g.id}-${t}"]`)?.checked),
  }));
  try {
    await send('PUT', '/api/workspace/strategy', { groups: edited });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function renderWorkspacePanel() {
  const token = ++WS_RENDER;
  const view = $('view');
  view.textContent = 'loading ...';
  const ws = await fetchWorkspace();
  const team = await get('/api/team').catch(() => null);
  const app = ws?.exists ? await get('/api/workspace/app').catch(() => null) : null;
  const scores = ws?.exists ? await get('/api/workspace/scores').catch(() => []) : [];
  const changes = ws?.exists ? await get('/api/workspace/changes').catch(() => null) : null;
  const coverage = ws?.exists ? await get('/api/workspace/coverage').catch((e) => ({ error: e.message })) : null;
  if (token !== WS_RENDER) return; // a newer render owns the view now
  const locked = team?.lockApi === true;
  const effAuth = team?.effectiveAuth ?? 'api';
  view.textContent = '';
  const panel = el('div', { 'data-testid': 'ui-workspace', id: 'ui-workspace' });

  // the status line and the workspace controls
  const status = el('div', { 'data-testid': 'ui-ws-status', id: 'ws-status', class: 'muted' });
  if (ws?.exists) {
    status.append(el('div', { text: `workspace ${ws.path}` }));
    status.append(el('div', { text: `scenario ${ws.scenario} - created ${ws.createdAt}, refreshed ${ws.refreshedAt}` }));
  } else {
    status.append(el('div', { text: `no workspace yet at ${ws?.path ?? '(unknown)'} - pick a scenario and press Init` }));
  }

  // create / refresh / reset
  const sel = wsScenarioSelect(ws?.scenario ?? null);

  // the honest money note and the auth of the next run
  const note = el('p', { 'data-testid': 'ui-ws-auth-note', class: 'muted' });
  note.append(el('div', { text: `the next role run uses: ${effAuth}${locked ? ' (the team is locked to the Claude login)' : ''}` }));
  note.append(el('div', { text: 'login runs count against your plan limits; paid extra usage beyond the plan may be billed if your Claude account allows it - check that setting in your Claude account.' }));
  const statusPanel = makeSection('ws.status', [
    el('span', { class: 'section-title', text: 'Workspace' }),
    el('span', { class: 'badge' + (ws?.exists ? ' on' : ''), text: ws?.exists ? `scenario ${ws.scenario}` : 'no workspace yet' }),
    el('span', { class: 'muted', text: ws?.exists ? `refreshed ${ws.refreshedAt}` : 'pick a scenario and press Init' }),
  ], [
    status,
    el('div', { class: 'form-grid' }, el('label', { text: 'scenario' }, sel)),
    el('div', { class: 'save-row' },
      el('button', { class: 'btn primary', 'data-testid': 'ui-ws-init', text: 'Init', onclick: () => wsInit() }),
      el('button', { class: 'btn', 'data-testid': 'ui-ws-refresh', text: 'Refresh inputs', onclick: () => wsRefresh() }),
      el('button', { class: 'btn danger', 'data-testid': 'ui-ws-reset', text: 'Reset (delete) the workspace', onclick: () => wsReset() }),
    ),
    note,
  ], { className: 'scenario-card', open: true });
  panel.append(statusPanel);

  // the strategy step, above the role cards (guard: an older server has no field)
  if (ws?.exists && ws.strategy) panel.append(wsStrategyPanel(ws.strategy));
  else if (ws?.exists) panel.append(el('p', { class: 'muted', text: 'the strategy panel needs a newer server' }));

  // the app state and the two steps that use it (phase 7C-2)
  if (ws?.exists && ws.steps) panel.append(wsStepsPanel(ws.steps, app));

  // the change loop (phase 7D-1), before the score panel
  if (ws?.exists && changes) panel.append(wsChangePanel(changes));

  // the score of the workspace (phase 7C-3) and the report/file viewer (phase 7E)
  if (ws?.exists) panel.append(wsScorePanel(scores));
  if (ws?.exists && coverage) panel.append(wsCoveragePanel(coverage));
  if (ws?.exists) panel.append(wsViewerPanel());

  if (ws?.exists) {
    panel.append(el('h3', {}, 'The five roles'));
    for (const r of ws.roles) panel.append(wsRoleCard(r));
  }
  applyLockToSelects();
  view.append(panel);
  wsSetBusy(WS_CURRENT !== null);
  // wsSetBusy only knows about a run going: a step that needs the app stays
  // disabled while the app is down (a role run never does)
  if (app?.up !== true) {
    for (const id of ['ui-ws-run-web', 'ui-ws-run-live']) {
      const b = document.querySelector(`[data-testid="${id}"]`);
      if (b) b.disabled = true;
    }
  }
  // and an applied change keeps the apply buttons disabled
  if (changes?.applied) {
    for (const b of document.querySelectorAll('[data-testid^="ui-ws-change-apply-"]')) b.disabled = true;
  }
}

async function wsInit() {
  clearActionError();
  try {
    const r = await send('POST', '/api/workspace/init', { scenario: $('ws-scenario').value });
    void r;
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsRefresh() {
  clearActionError();
  if (!window.confirm('Refresh the inputs? The inputs are replaced; the cases, the reports and the run records stay. An edited brief is reset to the scenario text.')) return;
  try {
    await send('POST', '/api/workspace/refresh', { scenario: $('ws-scenario').value });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsReset() {
  clearActionError();
  if (!window.confirm('Delete the workspace folder? Everything in it goes (cases, reports, run records).')) return;
  try {
    await send('POST', '/api/workspace/reset', { confirm: true });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsBriefSave(role) {
  clearActionError();
  const box = document.querySelector(`[data-testid="ui-ws-brief-${role}"]`);
  if (!box) return;
  try {
    await send('PUT', `/api/workspace/brief/${role}`, { text: box.value });
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsBriefReset(role) {
  clearActionError();
  try {
    await send('DELETE', `/api/workspace/brief/${role}`);
    await renderWorkspacePanel();
  } catch (e) {
    showActionError(e);
  }
}

async function wsRun(role, step = null) {
  clearActionError();
  const team = await get('/api/team').catch(() => null);
  const auth = team?.effectiveAuth ?? 'api';
  let yes = auth === 'api';
  if (yes && !window.confirm('The API key is in use: this run is billed. Continue?')) return;
  yes = true; // the page asks above, the server still needs the explicit yes
  try {
    const r = await send('POST', '/api/workspace/run', { role, auth, yes, ...(step ? { step } : {}) });
    WS_CURRENT = { id: r.id, role: r.role, step: r.step ?? step };
    wsSetBusy(true);
    const stopKey = step === 'strategy' ? 'strategy' : (step ?? role);
    const stopBtn = document.querySelector(`[data-testid="ui-ws-stop-${stopKey}"]`);
    if (stopBtn) stopBtn.style.display = '';
    if (!step) {
      const out = document.querySelector(`[data-testid="ui-ws-output-${role}"]`);
      if (out) out.append(el('div', { class: 'muted', text: `running ${r.id} ...` }));
    }
    wsPoll(r.id);
  } catch (e) {
    showActionError(e);
  }
}

async function wsStop(role) {
  clearActionError();
  if (!WS_CURRENT) return;
  try {
    await send('POST', `/api/workspace/run/${WS_CURRENT.id}/stop`, {});
  } catch (e) {
    showActionError(e);
  }
}

function wsStopPolling() {
  if (WS_TIMER) { clearInterval(WS_TIMER); WS_TIMER = null; }
}

function wsPoll(id) {
  wsStopPolling();
  WS_TIMER = setInterval(async () => {
    let run;
    try {
      run = await get(`/api/workspace/run/${id}`);
    } catch (e) {
      wsStopPolling();
      WS_CURRENT = null;
      showActionError(e);
      return;
    }
    if (run.status === 'running') return;
    wsStopPolling();
    WS_CURRENT = null;
    // a step has its own card and cost; the role card is not touched
    if (run.step) {
      const cost = document.querySelector(`[data-testid="ui-ws-cost-${run.step}"]`);
      if (cost) {
        cost.textContent = '';
        cost.append(el('div', { text: `last run: ${run.status} - usd ${run.usd ?? '-'}, turns ${run.turns ?? '-'}, ${run.durationMs !== null ? (run.durationMs / 1000).toFixed(1) + ' s' : '-'} (${run.auth})` }));
      }
    } else {
      // update the role's output and cost in place (never the brief being typed)
      const out = document.querySelector(`[data-testid="ui-ws-output-${run.role}"]`);
      if (out) {
        out.textContent = '';
        out.append(el('div', { text: 'outputs:' }));
        out.append(el('div', { class: 'muted', text: 'see the workspace folder (refresh the panel to list them)' }));
      }
      const cost = document.querySelector(`[data-testid="ui-ws-cost-${run.role}"]`);
      if (cost) {
        cost.textContent = '';
        cost.append(el('div', { text: `last run: ${run.status} - usd ${run.usd ?? '-'}, turns ${run.turns ?? '-'}, ${run.durationMs !== null ? (run.durationMs / 1000).toFixed(1) + ' s' : '-'} (${run.auth})` }));
      }
    }
    await renderWorkspacePanel(); // explicit, after the run: safe to re-render now
  }, 1000);
}


// ---------------------------------------------------------------- the answer key panel

function showKeyErrors(e) {
  const box = $('key-errors');
  box.textContent = e.message || 'the key could not be saved';
  const list = el('ul');
  for (const p of e.problems ?? []) list.append(el('li', { text: p }));
  if (list.childNodes.length) box.append(list);
  box.hidden = false;
}

// The panel follows the scenario open in the editor - custom ones only (an
// unsaved name or a repository scenario keeps it hidden).
async function refreshKeyPanel() {
  const panel = $('key-panel');
  const name = EDITOR.name;
  if (!name) { panel.hidden = true; return; }
  try {
    const k = await get(`/api/custom/${name}/expected`);
    panel.hidden = false;
    $('key-scenario-name').textContent = name;
    $('key-status').textContent = k.exists ? 'key saved' : 'no key';
    $('key-text').value = k.exists ? emitKey(k.expected) : '';
    $('key-errors').hidden = true;
  } catch {
    panel.hidden = true;
  }
}

async function keyDraft(observe) {
  const name = EDITOR.name;
  if (!name) return;
  const btn = observe ? $('key-observe') : $('key-draft');
  btn.disabled = true;
  const oldText = btn.textContent;
  if (observe) btn.textContent = 'Observing ... (needs the stack running, a few minutes)';
  try {
    const d = await send('POST', `/api/custom/${name}/expected/draft`, { observe });
    $('key-text').value = emitKey(d.expected);
    $('key-status').textContent = 'draft (not saved)';
    $('key-errors').hidden = true;
    $('key-observe-hint').textContent =
      'the draft could not know: conflicts, gaps, blocked cases, missing test ids and the Lead drafts - fill them in by hand' +
      (observe ? '; the failure classes came from a live observation' : '; the failure classes need a live observation');
  } catch (e) {
    showKeyErrors(e);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

async function keySave() {
  const name = EDITOR.name;
  if (!name) return;
  let parsed;
  try {
    parsed = parseKey($('key-text').value);
  } catch (e) {
    showKeyErrors(e);
    return;
  }
  try {
    await send('PUT', `/api/custom/${name}/expected`, { expected: parsed });
    $('key-status').textContent = 'key saved';
    $('key-errors').hidden = true;
    await refreshAll();
  } catch (e) {
    showKeyErrors(e);
  }
}

async function keyDelete() {
  const name = EDITOR.name;
  if (!name) return;
  if (!window.confirm(`Delete the answer key of "${name}"?`)) return;
  try {
    await send('DELETE', `/api/custom/${name}/expected`);
    $('key-text').value = '';
    $('key-status').textContent = 'no key';
    $('key-errors').hidden = true;
    await refreshAll();
  } catch (e) {
    showKeyErrors(e);
  }
}

// ---------------------------------------------------------------- the run panel

let RUN_TIMER = null;
let CURRENT_RUN_ID = null;
let AUTH_STATE = null; // what /api/auth said (never a secret)

async function refreshAuthStatus() {
  const box = $('auth-status');
  try {
    AUTH_STATE = await get('/api/auth');
  } catch {
    box.textContent = 'auth status unavailable';
    return;
  }
  const parts = [];
  parts.push(AUTH_STATE.apiKeyPresent ? 'API key present' : 'no API key');
  if (AUTH_STATE.loggedIn === null) parts.push('login unknown (claude not found)');
  else parts.push(AUTH_STATE.loggedIn ? `logged in (${AUTH_STATE.authMethod ?? 'claude'})` : 'not logged in');
  box.textContent = `${parts.join(', ')} - default auth: ${AUTH_STATE.mode}`;
  if ($('run-auth').value === '') $('run-auth').value = AUTH_STATE.mode;
  updateRunControls();
}

function updateRunControls() {
  const agents = $('run-team').value === 'agents';
  const auth = $('run-auth').value || 'api';
  $('run-runs').disabled = !agents;
  $('run-cost-row').style.display = agents ? '' : 'none';
  if (!agents) {
    $('run-yes').checked = false;
    $('run-runs').value = 'recorded';
  }
  // the cost box text follows the selected auth: billed vs API-equivalent
  if (agents && auth === 'subscription') {
    $('run-cost').textContent = 'API-equivalent, counts against your plan limits (nothing is billed per token)';
  } else if (agents) {
    $('run-cost').textContent = `worst case $${REGISTRY.worstCase ?? '0.00'} (billed at API prices)`;
  }
  $('run-start').disabled = !$('run-scenario').value || (agents && !$('run-yes').checked);
}

// the per-role cost table of a run (its cost.json), with the basis in the
// header and the models each role really ran on
function renderCostTable(cost) {
  const box = $('run-cost-table');
  box.textContent = '';
  if (!cost) return;
  const note =
    cost.basis === 'billed'
      ? 'billed at API prices (an API key was used)'
      : cost.basis === 'api-equivalent'
        ? 'API-equivalent: nothing is billed per token, the usage counts against the plan limits'
        : 'mixed: some rows billed (API key), some API-equivalent (login)';
  box.append(el('p', { class: 'muted', text: `Cost per role - basis: ${note}` }));
  const table = el('table', {}, el('thead', {}, el('tr', {}, ...['Role', 'Runs', 'Tokens in', 'Tokens out', 'Cache read', 'Cache creation', 'Minutes', 'Turns', 'USD', 'Model(s)'].map((h) => el('th', { text: h })))));
  const tbody = el('tbody');
  const modelsOf = (role) => (cost.models?.[role] ?? []).join(', ');
  for (const [role, r] of Object.entries(cost.roles ?? {})) {
    tbody.append(el('tr', {},
      el('td', { text: role }),
      el('td', { text: String(r.runs) }),
      el('td', { text: String(r.input_tokens) }),
      el('td', { text: String(r.output_tokens) }),
      el('td', { text: String(r.cache_read_tokens) }),
      el('td', { text: String(r.cache_creation_tokens) }),
      el('td', { text: (r.duration_ms / 60000).toFixed(1) }),
      el('td', { text: String(r.turns) }),
      el('td', { text: Number(r.usd).toFixed(2) }),
      el('td', { text: modelsOf(role) }),
    ));
  }
  const t = cost.total;
  const allModels = [...new Set(Object.values(cost.models ?? {}).flat())].sort().join(', ');
  if (t) {
    tbody.append(el('tr', { class: 'total-row' },
      el('td', { text: 'total' }),
      el('td', { text: String(t.runs) }),
      el('td', { text: String(t.input_tokens) }),
      el('td', { text: String(t.output_tokens) }),
      el('td', { text: String(t.cache_read_tokens) }),
      el('td', { text: String(t.cache_creation_tokens) }),
      el('td', { text: (t.duration_ms / 60000).toFixed(1) }),
      el('td', { text: String(t.turns) }),
      el('td', { text: Number(t.usd).toFixed(2) }),
      el('td', { text: allModels }),
    ));
  }
  table.append(tbody);
  box.append(table);
}

// The one-line status under the header: the current or last run, on every tab.
// It has no state of its own - the runs list and the poll both feed it.
let STATUS_RUN = null;

function showRunStatus(run) {
  if (run !== undefined) STATUS_RUN = run;
  const state = $('run-status-state');
  const scenario = $('run-status-scenario');
  const score = $('run-status-score');
  if (!state || !scenario || !score) return;
  const r = STATUS_RUN;
  const value = r?.score ?? r?.scorecard?.score ?? null;
  const verdict = r?.verdict ?? r?.scorecard?.verdict ?? null;
  state.textContent = r ? String(r.status ?? 'unknown') : 'no run yet';
  state.classList.toggle('FAIL', Boolean(r && (r.status === 'failed' || verdict === 'FAIL')));
  state.classList.toggle('PASS', Boolean(r && (r.status === 'done' || verdict === 'PASS')));
  scenario.textContent = r?.scenario ? String(r.scenario) : 'no scenario';
  score.textContent = value !== null && value !== undefined
    ? `score ${value}${verdict ? ` ${verdict}` : ''}`
    : (r?.status === 'running' ? 'score pending' : 'no score');
}

function refreshRunScenarios() {
  const sel = $('run-scenario');
  const prev = sel.value;
  sel.textContent = '';
  const withKey = SCENARIOS.filter((s) => s.hasKey);
  for (const s of withKey) sel.append(el('option', { value: s.name, text: `${s.name}${s.custom ? ' (custom)' : ''}` }));
  sel.value = withKey.some((s) => s.name === prev) ? prev : (withKey[0]?.name ?? '');
  updateRunControls();
}

async function refreshRuns() {
  const list = $('runs-list');
  list.textContent = '';
  let runs = [];
  try {
    runs = await get('/api/runs');
  } catch {
    return; // the runs folder does not exist yet
  }
  for (const r of runs) {
    list.append(el('li', {},
      el('button', {
        'data-testid': `ui-runs-item-${r.id}`,
        onclick: () => showRun(r.id, false),
      },
        el('div', { text: `${r.scenario} - ${r.team} - ${r.status}${r.score !== null && r.score !== undefined ? ` - score ${r.score} ${r.verdict}` : ''}` }),
        el('div', { class: 'meta', text: `${r.id}   ${r.startedAt}` }),
      ),
    ));
  }
  const count = $('runs-count');
  if (count) count.textContent = `${runs.length} run${runs.length === 1 ? '' : 's'}`;
  showRunStatus(runs[0] ?? null); // the newest run is the status under the header
}

function renderScore(card) {
  const box = $('run-score');
  box.textContent = '';
  if (!card) {
    box.append(el('p', { class: 'muted', text: '(no scorecard: the run did not finish)' }));
    return;
  }
  const big = el('p', { class: 'big' });
  big.append(`Score ${card.score} - `);
  big.append(el('span', { class: String(card.verdict), text: String(card.verdict) }));
  if (card.forbidden?.length) big.append(` - forbidden: ${card.forbidden.join('; ')}`);
  box.append(big);
  const table = el('table', {}, el('thead', {}, el('tr', {}, ...['Check', 'Got', 'Of', 'Ratio', 'Weight'].map((h) => el('th', { text: h })))));
  const tbody = el('tbody');
  for (const [k, c] of Object.entries(card.checks ?? {})) {
    if (!c.applicable) continue;
    tbody.append(el('tr', {},
      el('td', { text: k }),
      el('td', { text: String(c.got) }),
      el('td', { text: String(c.of) }),
      el('td', { text: String(c.ratio) }),
      el('td', { text: String(c.weight) }),
    ));
  }
  table.append(tbody);
  box.append(table);
}

function beginPolling(id) {
  stopPolling();
  CURRENT_RUN_ID = id;
  RUN_TIMER = setInterval(() => showRun(id, true), 1000);
}
function stopPolling() {
  if (RUN_TIMER) { clearInterval(RUN_TIMER); RUN_TIMER = null; }
}

async function showRun(id, tail) {
  let r;
  try {
    r = await get(`/api/run/${id}`);
  } catch (e) {
    if (tail) stopPolling();
    showActionError(e);
    return;
  }
  if (!tail) activateArea('run'); // history opens the run log, not a hidden panel
  showRunStatus({
    status: r.status,
    scenario: r.scenario,
    score: r.score ?? r.scorecard?.score ?? null,
    verdict: r.verdict ?? r.scorecard?.verdict ?? null,
  });
  $('run-log').hidden = false;
  $('run-log').textContent = r.log ?? '(no log yet)';
  renderCostTable(r.cost);
  if (r.status === 'running') return;
  if (tail) {
    stopPolling();
    CURRENT_RUN_ID = null;
    $('run-stop').hidden = true;
    updateRunControls();
    await refreshAll(); // a run applies its scenario: the header follows it
  }
  renderScore(r.scorecard);
}

async function startRun() {
  clearActionError();
  const scenario = $('run-scenario').value;
  if (!scenario) return;
  const body = {
    scenario,
    team: $('run-team').value,
    runs: $('run-runs').value,
    yes: $('run-yes').checked,
    auth: $('run-auth').value || 'api',
  };
  try {
    const r = await send('POST', '/api/run', body);
    activateArea('run'); // a run start shows the run, its log and its history
    showRunStatus({ status: 'running', scenario, score: null, verdict: null });
    const runPanel = $('run-panel');
    if (runPanel) runPanel.open = true;
    $('run-start').disabled = true;
    $('run-stop').hidden = false;
    $('run-log').hidden = false;
    $('run-log').textContent = `run ${r.id} starting ...`;
    $('run-score').textContent = '';
    $('run-cost-table').textContent = '';
    $('run-log').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    beginPolling(r.id);
  } catch (e) {
    showActionError(e);
  }
}

async function stopRun() {
  const id = CURRENT_RUN_ID;
  if (!id) return;
  try {
    await send('POST', `/api/run/${id}/stop`, {});
  } catch (e) {
    showActionError(e);
  }
}


// ---------------------------------------------------------------- wiring

async function refreshAll() {
  const s = await get('/api/state');
  await refreshScenarios(s.scenario);
  $('scenario-current').textContent = s.scenario ?? '(none applied)';
  $('clock-current').textContent = s.clock ?? '(real time)';
  $('scenario-description').textContent = s.description ?? '';
  $('stack-status').dataset.running = s.stack.running ? '1' : '';
  await refreshStack();
  await renderView();
  refreshRunScenarios();
  refreshRuns();
  refreshKeyPanel();
  refreshAuthStatus();
  refreshTeam(); // the lock and the auth defaults follow the team settings
}

function wire() {
  $('reset').onclick = resetScenario;
  $('stack-status').onclick = stackAction;
  $('clock-set').onclick = clockSet;
  $('clock-advance').onclick = clockAdvance;
  $('nav-scenarios').onclick = () => activateArea('scenarios');
  $('nav-agents').onclick = () => activateArea('agents');
  $('nav-run').onclick = () => activateArea('run');
  $('run-status-link').onclick = (e) => {
    e.preventDefault(); // the link goes to the Run tab, never to a stale anchor
    activateArea('run');
    const panel = $('run-panel');
    if (panel) panel.open = true;
    const dock = $('run-dock');
    if (dock) dock.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('tab-tracker').onclick = () => activateTab('tracker');
  $('tab-chat').onclick = () => activateTab('chat');
  $('tab-sources').onclick = () => activateTab('sources');
  $('tab-team').onclick = () => activateTab('team');
  $('tab-team-settings').onclick = () => activateTab('team');
  $('tab-apps').onclick = () => activateTab('apps');
  $('tab-workspace').onclick = () => activateTab('workspace');
  $('editor-new').onclick = newScenario;
  $('ticket-add').onclick = () => {
    EDITOR.tickets.push({ key: '', summary: '', status: 'ready for test', description: '' });
    renderTicketRows();
  };
  $('chat-add').onclick = () => {
    if (!EDITOR.chat) EDITOR.chat = { channel: 'general', messages: [] };
    EDITOR.chat.messages.push({ at: EDITOR.clock || '', author: '', text: '' });
    renderChatRows();
  };
  $('doc-add').onclick = () => {
    const name = $('doc-new-name').value.trim();
    const kind = $('doc-new-kind').value === 'designs' ? 'designs' : 'docs';
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*\.md$/.test(name)) {
      showEditorProblems(new Error(`invalid file name "${name}" - use plain <name>.md`));
      return;
    }
    if (EDITOR.docs[name] !== undefined || EDITOR.designs[name] !== undefined) {
      showEditorProblems(new Error(`a file named "${name}" already exists in the editor`));
      return;
    }
    EDITOR[kind][name] = '';
    $('doc-new-name').value = '';
    renderDocEditor();
  };
  $('doc-remove').onclick = () => {
    const { kind, file } = docParts($('doc-select').value);
    if (!file) return;
    delete EDITOR[kind][file];
    renderDocEditor();
  };
  $('save').onclick = () => save(false);
  $('save-apply').onclick = () => save(true);
  $('key-draft').onclick = () => keyDraft(false);
  $('key-observe').onclick = () => keyDraft(true);
  $('key-save').onclick = keySave;
  $('key-delete').onclick = keyDelete;
  $('run-team').onchange = updateRunControls;
  $('run-yes').onchange = updateRunControls;
  $('run-auth').onchange = updateRunControls;
  $('run-start').onclick = startRun;
  $('run-stop').onclick = stopRun;
}

initStaticSections();
restoreLayout();
wire();
refreshRegistry().then(refreshAll).catch(showActionError);
