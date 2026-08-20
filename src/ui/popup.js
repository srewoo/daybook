/**
 * Toolbar popup — the five-second capture surface.
 *
 * Two behaviours the spec leaves implicit but that decide whether it feels
 * trustworthy: a completed row stays on screen with an explicit Undo (a popup is
 * torn down on blur, so "for the session" is not a real guarantee), and the list
 * re-renders from storage.onChanged so an alarm firing behind it can't leave a
 * stale view on screen.
 */

import { getSettings, onTasksChanged, getUiState, updateUiState } from '../lib/storage.js';
import { getTasks, sectionsFor, viewCounts, createTask, setDone } from '../lib/tasks.js';
import { today, stampDate, tomorrow, addDays } from '../lib/dates.js';
import { TITLE_MAX, DESC_MAX, POPUP_VIEWS } from '../lib/schema.js';
import { renderSections, renderEmpty, priorityPicker, toast, el } from './components.js';

/** @typedef {import('../lib/schema.js').Task} Task */
/** @typedef {import('../lib/schema.js').Priority} Priority */

const $ = /** @type {<T extends HTMLElement>(id: string) => T} */ (
  (id) => /** @type {any} */ (document.getElementById(id))
);

const ui = {
  stamp: $('stamp'),
  counts: $('counts'),
  views: $('views'),
  body: $('body'),
  formPane: /** @type {HTMLFormElement} */ ($('form-pane')),
  footList: $('foot-list'),
  footForm: $('foot-form'),
  title: /** @type {HTMLInputElement} */ ($('f-title')),
  desc: /** @type {HTMLTextAreaElement} */ ($('f-desc')),
  due: /** @type {HTMLInputElement} */ ($('f-due')),
  priHost: $('f-pri'),
  quick: $('f-quick'),
  cTitle: $('c-title'),
  cDesc: $('c-desc'),
  eTitle: $('e-title'),
};

/** @typedef {'today' | 'week' | 'all'} PopupView */

/** @type {{ tasks: Task[], view: PopupView, priority: Priority, formOpen: boolean, lastToggled: string | null, expanded: Set<string>, dayState: Record<string, 'open' | 'closed'> }} */
const state = {
  tasks: [],
  expanded: new Set(),
  // Which day bands the user has explicitly opened or closed. Absent means
  // "whatever the section says by default", so this only ever holds overrides
  // and a day never has to be re-collapsed twice.
  dayState: {},
  view: 'week',
  priority: 'medium',
  formOpen: false,
  lastToggled: null,
};

/** @type {Record<PopupView, import('../lib/tasks.js').ViewId>} */
const VIEW_SOURCE = { today: 'today', week: 'week', all: 'open' };

/** @type {Record<PopupView, string>} */
const VIEW_EMPTY = { today: 'Nothing due today.', week: 'Nothing due this week.', all: 'Nothing open.' };

/** @type {Record<PopupView, string>} */
const VIEW_LABEL = { today: 'Today', week: 'Week', all: 'All' };

let picker = /** @type {ReturnType<typeof priorityPicker> | null} */ (null);

/* ------------------------------------------------------------------- boot */

async function boot() {
  const settings = await getSettings();
  state.view = settings.defaultPopupView;
  state.priority = settings.defaultPriority;
  state.dayState = (await getUiState()).dayState;

  ui.stamp.textContent = stampDate(today());
  buildViews();
  buildPicker();
  buildQuickDates();
  wire();

  state.tasks = await getTasks();
  render();

  onTasksChanged((tasks) => { state.tasks = tasks; if (!state.formOpen) render(); else renderCounts(); });
}

/* ----------------------------------------------------------------- render */

function render() {
  renderCounts();
  syncViews();
  const ref = today();
  const sections = sectionsFor(state.tasks, VIEW_SOURCE[state.view], ref);

  // The week always draws its seven day bands, so "no sections" can't stand in
  // for "nothing to show" there the way it does for the other two views.
  const bare = state.view === 'week'
    ? sections.every((s) => s.tasks.length === 0)
    : sections.length === 0;

  if (bare) {
    renderEmpty(ui.body, VIEW_EMPTY[state.view], { label: '+ Add task', onClick: openForm });
    return;
  }

  renderSections(ui.body, sections, {
    ref,
    expanded: state.expanded,
    meta: 'date',
    onToggle: (t) => void complete(t),
    onUndo: (t) => void complete(t),
    onSelect: (t) => toggleExpanded(t),
  }, {
    isOpen: (s) => state.dayState[/** @type {string} */ (s.key)] === undefined
      ? (s.defaultOpen ?? true)
      : state.dayState[/** @type {string} */ (s.key)] === 'open',
    onBandToggle: (key) => void toggleBand(key),
  });
}

/** The three-way view switch. Built once; pressed state is synced on render. */
function buildViews() {
  for (const view of POPUP_VIEWS) {
    const btn = el('button', {
      text: VIEW_LABEL[view],
      attrs: { type: 'button', 'aria-pressed': 'false', 'data-view': view },
    });
    btn.addEventListener('click', () => setView(view));
    ui.views.appendChild(btn);
  }
}

function syncViews() {
  ui.views.querySelectorAll('button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset['view'] === state.view));
  });
}

/** @param {PopupView} view */
function setView(view) {
  if (state.view === view) return;
  state.view = view;
  render();
}

/**
 * Record the override and re-render. The write is fire-and-forget: a popup can
 * be torn down mid-write, and losing one collapse is a far smaller failure than
 * making the disclosure wait on storage before it moves.
 * @param {string} key
 */
async function toggleBand(key) {
  const section = sectionsFor(state.tasks, VIEW_SOURCE[state.view], today()).find((s) => s.key === key);
  const wasOpen = state.dayState[key] === undefined
    ? (section?.defaultOpen ?? true)
    : state.dayState[key] === 'open';

  state.dayState = { ...state.dayState, [key]: wasOpen ? 'closed' : 'open' };
  render();
  state.dayState = (await updateUiState({ dayState: state.dayState })).dayState;
}

function renderCounts() {
  const c = viewCounts(state.tasks, today());
  ui.counts.replaceChildren();
  ui.counts.appendChild(document.createTextNode(`${c.open} open`));
  if (c.overdue) {
    ui.counts.appendChild(document.createTextNode(' · '));
    ui.counts.appendChild(el('span', { class: 'late', text: `${c.overdue} late` }));
  }
}

/* ---------------------------------------------------------------- actions */

/**
 * Tap a row to reveal its description, per F2. Kept collapsed by default so the
 * popup stays a glance-and-go list rather than a wall of prose.
 * @param {Task} task
 */
function toggleExpanded(task) {
  if (!task.description) return;
  if (state.expanded.has(task.id)) state.expanded.delete(task.id);
  else state.expanded.add(task.id);
  render();
}

/** @param {Task} task */
async function complete(task) {
  const nowDone = task.status === 'open';
  await setDone(task.id, nowDone);
  state.lastToggled = task.id;
  if (nowDone) {
    toast('Marked done.', { label: 'Undo', onClick: () => void setDone(task.id, false) });
  }
}

/* ------------------------------------------------------------------- form */

function buildPicker() {
  picker = priorityPicker(state.priority, (p) => { state.priority = p; });
  ui.priHost.replaceChildren(picker.node);
}

/**
 * Due date shortcuts. Typing a date into a native date input is the slowest
 * part of a five-second capture; "today" and "tomorrow" cover almost all of it.
 */
function buildQuickDates() {
  /** @type {[string, () => string | ''][]} */
  const defs = [
    ['Today', () => today()],
    ['Tomorrow', () => tomorrow()],
    ['Next week', () => addDays(today(), 7)],
    ['None', () => ''],
  ];
  for (const [label, value] of defs) {
    const btn = el('button', { text: label, attrs: { type: 'button', 'aria-pressed': 'false' } });
    btn.addEventListener('click', () => { ui.due.value = value(); syncQuick(); });
    ui.quick.appendChild(btn);
  }
}

function syncQuick() {
  const v = ui.due.value;
  const marks = [today(), tomorrow(), addDays(today(), 7), ''];
  ui.quick.querySelectorAll('button').forEach((btn, i) => {
    btn.setAttribute('aria-pressed', String(marks[i] === v));
  });
}

function openForm() {
  state.formOpen = true;
  ui.title.value = '';
  ui.desc.value = '';
  ui.due.value = '';
  picker?.set(state.priority);
  ui.eTitle.hidden = true;
  syncCounters();
  syncQuick();

  ui.body.hidden = true;
  ui.footList.hidden = true;
  // The switch selects between lists; there is no list on screen to select.
  ui.views.hidden = true;
  ui.formPane.hidden = false;
  ui.footForm.hidden = false;
  ui.stamp.textContent = 'New task';
  ui.counts.textContent = 'Esc to cancel';
  ui.title.focus();
}

function closeForm() {
  state.formOpen = false;
  ui.formPane.hidden = true;
  ui.footForm.hidden = true;
  ui.body.hidden = false;
  ui.footList.hidden = false;
  ui.views.hidden = false;
  ui.stamp.textContent = stampDate(today());
  render();
  ui.body.focus();
}

async function save() {
  const title = ui.title.value.trim();
  if (!title) {
    ui.eTitle.textContent = 'A task needs a title.';
    ui.eTitle.hidden = false;
    ui.title.focus();
    return;
  }
  await createTask(
    { title, description: ui.desc.value, priority: state.priority, dueDate: ui.due.value || null },
    state.priority,
  );
  state.tasks = await getTasks();
  closeForm();
  toast('Task added.');
}

function syncCounters() {
  /** @param {HTMLElement} node @param {number} len @param {number} max */
  const set = (node, len, max) => {
    node.textContent = len > max * 0.8 ? `${len}/${max}` : '';
    node.classList.toggle('over', len >= max);
  };
  set(ui.cTitle, ui.title.value.length, TITLE_MAX);
  set(ui.cDesc, ui.desc.value.length, DESC_MAX);
}

/* ------------------------------------------------------------------- wire */

function wire() {
  $('b-add').addEventListener('click', openForm);
  $('b-cancel').addEventListener('click', closeForm);
  $('b-save').addEventListener('click', () => void save());
  $('b-settings').addEventListener('click', () => void chrome.runtime.openOptionsPage());
  $('b-tab').addEventListener('click', () => {
    void chrome.runtime.sendMessage({ type: 'open-app' }).then(() => window.close());
  });

  ui.formPane.addEventListener('submit', (e) => { e.preventDefault(); void save(); });
  ui.title.addEventListener('input', () => { syncCounters(); ui.eTitle.hidden = true; });
  ui.desc.addEventListener('input', syncCounters);
  ui.due.addEventListener('input', syncQuick);

  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;

    if (e.key === 'Escape' && state.formOpen) { e.preventDefault(); closeForm(); return; }
    if (state.formOpen && (e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void save(); return; }

    if (typing || state.formOpen) return;

    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openForm(); return; }
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (state.lastToggled) void setDone(state.lastToggled, false);
      return;
    }
    if (e.key === 'o' || e.key === 'O') {
      e.preventDefault();
      void chrome.runtime.sendMessage({ type: 'open-app' }).then(() => window.close());
    }
  });
}

void boot();
