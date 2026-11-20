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

// the per-role cost table of a run (its cost.json), with the basis in the header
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
  const table = el('table', {}, el('thead', {}, el('tr', {}, ...['Role', 'Runs', 'Tokens in', 'Tokens out', 'Cache read', 'Cache creation', 'Minutes', 'Turns', 'USD'].map((h) => el('th', { text: h })))));
  const tbody = el('tbody');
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
    ));
  }
  const t = cost.total;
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
    ));
  }
  table.append(tbody);
  box.append(table);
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

wire();
refreshRegistry().then(refreshAll).catch(showActionError);
