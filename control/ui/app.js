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
  for (const sc of SCENARIOS) {
    const isApplied = applied === sc.name;
    const card = el('li', { class: 'scenario-card' + (isApplied ? ' applied' : '') });
    const top = el('div', { class: 'scenario-top' },
      el('span', { class: 'scenario-name', text: sc.name }),
      el('span', { class: 'badge' + (sc.custom ? ' custom' : ''), text: sc.custom ? 'custom' : 'repository' }),
      el('span', { class: 'badge' + (sc.hasKey ? ' on' : ' nok'), 'data-testid': `ui-key-${sc.name}`, text: sc.hasKey ? 'key' : 'no key' }),
    );
    const badges = el('div', { class: 'badges' },
      el('span', { class: 'badge', text: `clock ${sc.clock ?? '-'}` }),
      sc.bugs.length ? el('span', { class: 'badge on', text: `bugs ${sc.bugs.length}` }) : null,
      sc.modes.length ? el('span', { class: 'badge on', text: `modes ${sc.modes.length}` }) : null,
      sc.tickets ? el('span', { class: 'badge', text: `tickets +${sc.tickets}` }) : null,
      sc.chat ? el('span', { class: 'badge', text: `chat +${sc.chat}` }) : null,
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
    card.append(
      top,
      el('p', { class: 'scenario-desc', text: sc.description || '(no description)' }),
      badges,
      actions,
    );
    card.setAttribute('data-testid', `ui-scenario-${sc.name}`);
    list.append(card);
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

let TAB = 'tracker';

async function renderView() {
  const view = $('view');
  view.textContent = 'loading ...';
  for (const id of ['tab-tracker', 'tab-chat', 'tab-sources']) {
    $(id).setAttribute('aria-selected', id === `tab-${TAB}` ? 'true' : 'false');
  }
  try {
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
}

function wire() {
  $('reset').onclick = resetScenario;
  $('stack-status').onclick = stackAction;
  $('clock-set').onclick = clockSet;
  $('clock-advance').onclick = clockAdvance;
  $('tab-tracker').onclick = () => { TAB = 'tracker'; renderView(); };
  $('tab-chat').onclick = () => { TAB = 'chat'; renderView(); };
  $('tab-sources').onclick = () => { TAB = 'sources'; renderView(); };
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
}

wire();
refreshRegistry().then(refreshAll).catch(showActionError);
