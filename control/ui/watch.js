// The Watch page. A recording is a list of timed events (runner/src/show.ts).
// Live and replay draw the same thing: "the state after event N". Live follows
// the newest event; replay moves a clock over the events at the chosen speed.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
};

const POLL_MS = 300; // new events of a running recording
const LIST_MS = 2000; // new recordings
const LONG_WAIT = 600; // "skip waits" shortens every longer gap to SHORT_WAIT
const SHORT_WAIT = 200;
const RESULT_HOLD = 700; // a result stays long enough to read (at 1x)

let id = null; // the open recording
let events = [];
let state = 'done';
let at = []; // each event's place on the replay clock
let pos = 0; // the replay clock
let playing = false;
let live = false;
let drawn = null; // what is on the page now, so an unchanged page is not redrawn
let generation = 0; // a late answer for an earlier recording is dropped
let known = new Set();

const store = {
  get(key) { try { return localStorage.getItem(`qa-bench.watch.${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`qa-bench.watch.${key}`, value); } catch { /* not needed */ } },
};

async function call(method, url, body) {
  const res = await fetch(url, method === 'GET' ? {} : {
    method,
    headers: { 'content-type': 'application/json', 'X-Control-UI': '1' },
    body: JSON.stringify(body ?? {}),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.error ?? `${res.status} from ${url}`);
  return answer;
}

// one line for a failed action, another for the connection: a working poll must
// not hide why the owner's last action was refused
const problems = { action: '', connection: '' };
function problem(kind, text) {
  if (problems[kind] === text) return;
  problems[kind] = text;
  $('error').textContent = Object.values(problems).filter(Boolean).join(' ');
  $('error').hidden = !$('error').textContent;
}

// ---------------------------------------------------------------- the events

function buildClock() {
  const skip = $('skip').checked;
  at = [];
  let t = 0;
  events.forEach((e, i) => {
    if (i > 0) {
      let gap = Math.max(0, e.t - events[i - 1].t);
      if (skip && gap > LONG_WAIT) gap = SHORT_WAIT;
      if (events[i - 1].type === 'case-end') gap = Math.max(gap, RESULT_HOLD);
      t += gap;
    }
    at.push(t);
  });
  $('seek').max = String(length());
}
const length = () => at[at.length - 1] ?? 0;

// the last event at or before the clock (the events are in time order)
function indexAt(p) {
  let low = 0;
  let high = at.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (at[mid] <= p) low = mid;
    else high = mid - 1;
  }
  return low;
}

function viewAt(index) {
  const view = { begin: null, steps: [], frame: null, end: null, results: new Map(), starts: new Map(), over: null };
  for (let i = 0; i <= index && i < events.length; i++) {
    const e = events[i];
    if (e.type === 'case-begin') {
      view.begin = e;
      view.steps = [];
      view.frame = null;
      view.end = null;
    } else if (e.type === 'step') view.steps.push(e);
    else if (e.type === 'frame') view.frame = e;
    else if (e.type === 'case-end') {
      view.end = e;
      view.results.set(e.caseId, e);
    } else if (e.type === 'batch-end') view.over = e;
  }
  events.forEach((e, i) => { if (e.type === 'case-begin') view.starts.set(e.caseId, i); });
  return view;
}

// "Click" + the element's test id; an API call or an answer is already a sentence
function stepText(s) {
  const title = s.title.replace(/^Expect "(.+)"$/, 'Check $1').replace(/^Fill "/, 'Type "');
  if (s.target) return `${title} · ${s.target}`;
  if (s.kind === 'test.step' || !s.code) return title;
  return `${title} · ${s.code.replace(/^await /, '').replace(/;$/, '')}`;
}

// ---------------------------------------------------------------- drawing

const frameUrl = (file) => `/api/show/${id}/frame/${file}`;

function draw() {
  const index = live ? events.length - 1 : indexAt(pos);
  $('seek').value = String(live ? length() : pos);
  const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  $('time').textContent = events.length ? `${clock(live ? length() : pos)} / ${clock(length())}` : '';
  $('play').textContent = playing || live ? 'Pause' : 'Play';
  $('play').disabled = events.length === 0;
  $('live').hidden = state !== 'running' || live;
  const mode = live ? 'live' : events.length === 0 ? 'none' : state === 'interrupted' ? 'interrupted' : 'replay';
  $('badge').textContent = mode === 'none' ? '-' : mode;
  $('badge').dataset.state = mode;

  const key = `${id}/${index}/${events.length}/${state}`;
  if (key === drawn) return;
  drawn = key;

  const cases = events[0]?.cases ?? [];
  const view = viewAt(index);
  const current = view.begin ? cases.find((c) => c.caseId === view.begin.caseId) : null;
  $('case-id').textContent = current?.caseId ?? '';
  $('case-name').textContent = current?.name ?? '';
  $('case-count').textContent = current ? `${cases.indexOf(current) + 1} of ${cases.length}` : '';

  const calls = view.steps.filter((s) => s.kind === 'test.step');
  const showApi = !view.frame && calls.length > 0;
  $('screen').hidden = !view.frame;
  if (view.frame) {
    const url = frameUrl(view.frame.file);
    if ($('screen').getAttribute('src') !== url) $('screen').src = url;
  }
  $('api').hidden = !showApi;
  if (showApi) {
    $('api').replaceChildren(
      el('h3', { text: 'API test: no screen' }),
      ...calls.map((s) => el('p', { text: s.title, class: s.title.startsWith('Answer') ? 'answer' : 'request' })),
    );
    $('api').scrollTop = $('api').scrollHeight;
  }
  $('empty').hidden = Boolean(view.frame) || showApi;
  $('empty').textContent = events.length === 0
    ? 'No recording yet. Choose "Run tests now".'
    : view.end ? 'This test has no screen.' : 'Preparing the test ...';

  const step = view.steps[view.steps.length - 1];
  $('now').textContent = view.end || !step ? '' : stepText(step);
  $('verdict').hidden = !view.end;
  if (view.end) {
    $('verdict').dataset.ok = view.end.ok ? '1' : '0';
    $('verdict').textContent = view.end.ok ? 'Passed' : `Failed: ${String(view.end.error ?? '').split('\n')[0].slice(0, 160)}`;
  }

  $('steps').replaceChildren(...view.steps.map((s, i) =>
    el('li', i === view.steps.length - 1 && !view.end ? { text: stepText(s), 'aria-current': 'step' } : { text: stepText(s) })));
  $('steps').scrollTop = $('steps').scrollHeight;

  const results = [...view.results.values()];
  const failed = results.filter((r) => !r.ok).length;
  $('totals').textContent = `${results.length - failed} passed, ${failed} failed, ${cases.length - results.length} ${view.over?.stopped ? 'not run (stopped)' : 'left'}`;
  drawCases(cases, view, current);

  // the next pictures are loaded early, so a fast replay does not flicker
  for (const e of events.slice(index + 1, index + 25)) if (e.type === 'frame') new Image().src = frameUrl(e.file);
}

function drawCases(cases, view, current) {
  const list = $('cases');
  if (list.children.length !== cases.length || list.dataset.id !== id) {
    list.dataset.id = id;
    list.replaceChildren(...cases.map((c) => {
      const button = el('button', { type: 'button', onclick: () => jumpTo(c.caseId) }, el('span', { class: 'mark' }), el('span', { text: `${c.caseId} ${c.name}` }));
      button.dataset.case = c.caseId;
      return el('li', {}, button);
    }));
  }
  for (const button of list.querySelectorAll('button')) {
    const result = view.results.get(button.dataset.case);
    const mark = button.querySelector('.mark');
    mark.textContent = result ? (result.ok ? 'Pass' : 'Fail') : current?.caseId === button.dataset.case ? 'Now' : '';
    mark.dataset.ok = result ? (result.ok ? '1' : '0') : '';
    button.disabled = !view.starts.has(button.dataset.case);
    const isCurrent = button.dataset.case === current?.caseId;
    if (isCurrent && button.getAttribute('aria-current') !== 'true') {
      // scroll the list only, never the page
      list.scrollTop = button.offsetTop - list.offsetTop - list.clientHeight / 2;
    }
    button.setAttribute('aria-current', String(isCurrent));
  }
}

// ---------------------------------------------------------------- the player

function leaveLive() {
  if (!live) return;
  live = false;
  pos = length();
}
function seek(p) {
  leaveLive();
  pos = Math.min(Math.max(0, p), length());
  draw();
}
function jumpTo(caseId) {
  const i = events.findIndex((e) => e.type === 'case-begin' && e.caseId === caseId);
  if (i >= 0) seek(at[i]);
}
function jumpBy(delta) {
  const starts = events.flatMap((e, i) => (e.type === 'case-begin' ? [at[i]] : []));
  const here = live ? length() : pos;
  const now = starts.filter((s) => s <= here).length - 1;
  const target = starts[Math.min(Math.max(0, now + delta), starts.length - 1)];
  if (target !== undefined) seek(target);
}
function togglePlay() {
  if (!events.length) return;
  if (live) {
    leaveLive();
    playing = false;
  } else {
    if (!playing && pos >= length()) pos = 0;
    playing = !playing;
  }
  draw();
}
function goLive() {
  live = true;
  playing = false;
  draw();
}

let last = performance.now();
function tick(now) {
  const passed = now - last;
  last = now;
  if (playing) {
    pos = Math.min(length(), pos + passed * Number($('speed').value));
    if (pos >= length()) playing = false;
    draw();
  }
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- the server

async function open(next) {
  const mine = ++generation;
  id = next;
  events = [];
  at = [];
  pos = 0;
  playing = false;
  live = false;
  state = 'done';
  drawn = null;
  $('recording').value = next ?? '';
  draw();
  if (!next) return;
  const r = await call('GET', `/api/show/${next}/events?from=0`);
  if (mine !== generation) return;
  events = r.events;
  state = r.state;
  live = state === 'running';
  buildClock();
  draw();
}

async function pollEvents() {
  if (id && state === 'running') {
    const mine = generation;
    try {
      const r = await call('GET', `/api/show/${id}/events?from=${events.length}`);
      if (mine === generation) {
        events.push(...r.events);
        state = r.state;
        if (r.events.length) buildClock();
        if (state !== 'running') leaveLive(); // it stays on the last result, ready to replay
        draw();
      }
    } catch (e) {
      problem('connection', e.message);
    }
  }
  setTimeout(pollEvents, POLL_MS);
}

function label(r) {
  const what = r.source === 'team' ? `team run (${r.label})` : `demo, ${r.source} tests`;
  const result = r.state === 'running' ? 'running now' : `${r.passed} passed, ${r.failed} failed${r.state === 'interrupted' ? ', interrupted' : ''}`;
  return `${new Date(r.startedAt).toLocaleString()} · ${what} · ${result}`;
}

async function refreshList() {
  const r = await call('GET', '/api/show');
  problem('connection', '');
  const select = $('recording');
  const options = r.recordings.map((x) => [x.id, label(x)]);
  // an open list must not be rebuilt under the owner's hand when nothing changed
  if (JSON.stringify(options) !== select.dataset.options) {
    select.dataset.options = JSON.stringify(options);
    select.replaceChildren(...options.map(([value, text]) => el('option', { value, text })));
    select.value = id ?? '';
  }
  $('stop').hidden = !r.demo.running;
  $('stop').disabled = r.demo.stopping;
  $('stop').textContent = r.demo.stopping ? 'Stopping ...' : 'Stop after this test';
  $('start').disabled = r.demo.running;
  for (const o of $('source').options) o.disabled = !r.specs[o.value];
  if ($('source').selectedOptions[0]?.disabled) $('source').value = [...$('source').options].find((o) => !o.disabled)?.value ?? '';
  if (r.demo.error) problem('action', `The last demo run failed: ${r.demo.error}`);

  // a run that starts while the page is open is shown at once, unless the owner
  // is watching a replay
  const fresh = r.recordings.find((x) => x.state === 'running' && !known.has(x.id));
  known = new Set(r.recordings.map((x) => x.id));
  if (fresh && !playing) await open(fresh.id);
  else if (!id && r.recordings.length) await open(r.recordings[0].id);
}

async function pollList() {
  try {
    await refreshList();
  } catch (e) {
    problem('connection', `The panel does not answer: ${e.message}`);
  }
  setTimeout(pollList, LIST_MS);
}

async function action(run) {
  problem('action', '');
  try {
    await run();
    await refreshList();
  } catch (e) {
    problem('action', e.message);
  }
}

$('recording').onchange = () => action(() => open($('recording').value));
$('start').onclick = () => action(async () => {
  $('start').disabled = true;
  playing = false;
  try {
    await call('POST', '/api/show/run', { source: $('source').value, slow: $('slow').checked });
    $('new-run').open = false;
  } finally {
    $('start').disabled = false;
  }
});
$('stop').onclick = () => action(() => call('POST', '/api/show/stop'));
$('play').onclick = togglePlay;
$('prev').onclick = () => jumpBy(-1);
$('next').onclick = () => jumpBy(1);
$('live').onclick = goLive;
$('seek').oninput = () => seek(Number($('seek').value));
$('speed').onchange = () => store.set('speed', $('speed').value);
$('skip').onchange = () => {
  // keep the same event on the page: only the clock around it changes
  const index = indexAt(pos);
  buildClock();
  pos = at[index] ?? 0;
  store.set('skip', $('skip').checked ? '1' : '0');
  draw();
};
const fullScreen = () => (document.fullscreenElement ? document.exitFullscreen() : $('player').requestFullscreen()).catch((e) => problem('action', e.message));
$('full').onclick = fullScreen;
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select, button, summary, a') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === ' ') togglePlay();
  else if (e.key === 'ArrowLeft') jumpBy(-1);
  else if (e.key === 'ArrowRight') jumpBy(1);
  else if (e.key === 'f' || e.key === 'F') fullScreen();
  else return;
  e.preventDefault();
});

$('speed').value = store.get('speed') ?? '0.5';
if (!$('speed').value) $('speed').value = '0.5';
$('skip').checked = store.get('skip') !== '0';
draw();
pollList();
pollEvents();
requestAnimationFrame(tick);
