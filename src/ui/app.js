/**
 * Full tab — views, search, filter, detail/edit pane.
 *
 * The view is derived state: `render()` recomputes sections from the task list
 * on every change, and every mutation goes through the storage layer rather than
 * patching the DOM in place. With four surfaces able to write the same list,
 * anything cleverer than "re-derive from storage" goes stale.
 */

import { getSettings, onTasksChanged } from '../lib/storage.js';
import {
  getTasks, sectionsFor, viewCounts, search, filterPriority,
  createTask, updateTask, setDone, deleteTask, reschedule,
} from '../lib/tasks.js';
import { today, longDate, tomorrow } from '../lib/dates.js';
import { PRIORITY_LABEL, TITLE_MAX, DESC_MAX } from '../lib/schema.js';
import { renderSections, renderEmpty, priorityPicker, toast, el } from './components.js';
import { renderDetail } from './detail.js';

/** @typedef {import('../lib/schema.js').Task} Task */
/** @typedef {import('../lib/schema.js').Priority} Priority */
/** @typedef {import('../lib/tasks.js').ViewId} ViewId */

const $ = /** @type {<T extends HTMLElement>(id: string) => T} */ (
  (id) => /** @type {any} */ (document.getElementById(id))
);

/** @type {{id: ViewId, label: string, alert?: boolean}[]} */
const VIEWS = [
  { id: 'today', label: 'Today' },
  { id: 'overdue', label: 'Overdue', alert: true },
  { id: 'upcoming', label: 'Upcoming' },
  { id: 'open', label: 'All open' },
  { id: 'completed', label: 'Completed' },
];

/** @type {{tasks: Task[], view: ViewId, query: string, priority: Priority | 'all', selectedId: string | null, editingId: string | null, defaultPriority: Priority, draftPriority: Priority}} */
const state = {
  tasks: [],
  view: 'today',
  query: '',
  priority: 'all',
  selectedId: null,
  editingId: null,
  defaultPriority: 'medium',
  draftPriority: 'medium',
};

const modal = /** @type {HTMLDialogElement} */ ($('modal'));
let picker = /** @type {ReturnType<typeof priorityPicker> | null} */ (null);

/* ------------------------------------------------------------------- boot */

async function boot() {
  const settings = await getSettings();
  state.defaultPriority = settings.defaultPriority;

  picker = priorityPicker(state.defaultPriority, (p) => { state.draftPriority = p; });
  $('m-pri').replaceChildren(picker.node);

  buildNav();
  wire();

  state.tasks = await getTasks();
  render();

  onTasksChanged((tasks) => { state.tasks = tasks; render(); });

  if (new URLSearchParams(location.search).get('welcome') === '1' && !state.tasks.length) {
    openModal(null);
  }
}

/* -------------------------------------------------------------------- nav */

function buildNav() {
  const nav = $('nav');
  nav.replaceChildren();
  for (const v of VIEWS) {
    const btn = el('button', { attrs: { type: 'button', 'data-view': v.id } }, [
      el('span', { text: v.label }),
      el('span', { class: 'n', text: '0' }),
    ]);
    if (v.alert) btn.classList.add('alert');
    btn.addEventListener('click', () => { state.view = v.id; state.selectedId = null; render(); });
    nav.appendChild(btn);
  }
}

function renderNav() {
  const counts = viewCounts(state.tasks, today());
  for (const btn of $('nav').querySelectorAll('button')) {
    const id = /** @type {ViewId} */ (btn.dataset['view']);
    btn.classList.toggle('sel', id === state.view);
    const n = btn.querySelector('.n');
    if (n) n.textContent = String(counts[id] ?? 0);
  }
}

/* ----------------------------------------------------------------- render */

function render() {
  renderNav();

  const view = VIEWS.find((v) => v.id === state.view);
  $('head-label').textContent = view?.label ?? 'Today';
  $('head-sub').textContent = state.view === 'today' ? longDate(today()) : '';

  const ref = today();
  const visible = filterPriority(search(state.tasks, state.query), state.priority);
  const sections = sectionsFor(visible, state.view, ref);

  if (!sections.length) {
    renderEmpty($('list'), emptyMessage(), state.view === 'completed' ? null : {
      label: '+ Add task', onClick: () => openModal(null),
    });
  } else {
    renderSections($('list'), sections, {
      ref,
      meta: 'both',
      selected: false,
      onToggle: (t) => void toggle(t),
      onUndo: (t) => void toggle(t),
      onSelect: (t) => { state.selectedId = t.id; render(); },
    });
    if (state.selectedId) {
      $('list').querySelector(`.row[data-id="${CSS.escape(state.selectedId)}"]`)?.classList.add('sel');
    }
  }

  renderSide();
}

/** @returns {string} */
function emptyMessage() {
  if (state.query) return `Nothing matches “${state.query}”.`;
  if (state.priority !== 'all') return `Nothing at ${PRIORITY_LABEL[state.priority].toLowerCase()} priority here.`;
  switch (state.view) {
    case 'today': return 'Nothing due today.';
    case 'overdue': return 'Nothing overdue. ';
    case 'upcoming': return 'Nothing scheduled ahead.';
    case 'completed': return 'Nothing completed yet.';
    default: return 'Nothing open.';
  }
}

function renderSide() {
  const task = state.tasks.find((t) => t.id === state.selectedId) ?? null;
  renderDetail($('side'), task, {
    onToggle: (t) => void toggle(t),
    onMoveToTomorrow: (t) => void moveOne(t),
    onEdit: (t) => openModal(t),
    onDelete: (t) => void remove(t),
  });
}

/* ---------------------------------------------------------------- actions */

/** @param {Task} task */
async function toggle(task) {
  const nowDone = task.status === 'open';
  await setDone(task.id, nowDone);
  if (nowDone) toast('Marked done.', { label: 'Undo', onClick: () => void setDone(task.id, false) });
}

/** @param {Task} task */
async function moveOne(task) {
  const was = task.dueDate;
  await reschedule([task.id], tomorrow());
  toast('Moved to tomorrow.', {
    label: 'Undo',
    onClick: () => void updateTask(task.id, { dueDate: was }),
  });
}

/** @param {Task} task */
async function remove(task) {
  // Deleting one task is recoverable via the toast, so it does not need the
  // typed confirmation that "delete all" does.
  const snapshot = { ...task };
  await deleteTask(task.id);
  if (state.selectedId === task.id) state.selectedId = null;
  toast('Task deleted.', {
    label: 'Undo',
    onClick: () => void createTask({
      title: snapshot.title,
      description: snapshot.description,
      priority: snapshot.priority,
      dueDate: snapshot.dueDate,
    }),
  });
}

/* ------------------------------------------------------------------ modal */

/** @param {Task | null} task */
function openModal(task) {
  state.editingId = task?.id ?? null;
  state.draftPriority = task?.priority ?? state.defaultPriority;

  $('modal-title').textContent = task ? 'Edit task' : 'New task';
  /** @type {HTMLInputElement} */ ($('m-title')).value = task?.title ?? '';
  /** @type {HTMLTextAreaElement} */ ($('m-desc')).value = task?.description ?? '';
  /** @type {HTMLInputElement} */ ($('m-due')).value = task?.dueDate ?? '';
  picker?.set(state.draftPriority);
  $('me-title').hidden = true;
  syncCounters();

  modal.showModal();
  /** @type {HTMLInputElement} */ ($('m-title')).focus();
}

async function saveModal() {
  const title = /** @type {HTMLInputElement} */ ($('m-title')).value.trim();
  if (!title) {
    $('me-title').textContent = 'A task needs a title.';
    $('me-title').hidden = false;
    return;
  }
  const description = /** @type {HTMLTextAreaElement} */ ($('m-desc')).value;
  const dueDate = /** @type {HTMLInputElement} */ ($('m-due')).value || null;

  if (state.editingId) {
    await updateTask(state.editingId, { title, description, priority: state.draftPriority, dueDate });
    toast('Saved.');
  } else {
    const created = await createTask({ title, description, priority: state.draftPriority, dueDate }, state.defaultPriority);
    state.selectedId = created.id;
    toast('Task added.');
  }
  modal.close();
}

function syncCounters() {
  /** @param {string} id @param {HTMLInputElement | HTMLTextAreaElement} input @param {number} max */
  const set = (id, input, max) => {
    const node = $(id);
    node.textContent = input.value.length > max * 0.8 ? `${input.value.length}/${max}` : '';
    node.classList.toggle('over', input.value.length >= max);
  };
  set('mc-title', /** @type {HTMLInputElement} */ ($('m-title')), TITLE_MAX);
  set('mc-desc', /** @type {HTMLTextAreaElement} */ ($('m-desc')), DESC_MAX);
}

/* ------------------------------------------------------------------- wire */

function wire() {
  $('b-add').addEventListener('click', () => openModal(null));
  $('b-settings').addEventListener('click', () => void chrome.runtime.openOptionsPage());
  $('m-save').addEventListener('click', () => void saveModal());
  $('m-cancel').addEventListener('click', () => modal.close());
  $('m-title').addEventListener('input', () => { syncCounters(); $('me-title').hidden = true; });
  $('m-desc').addEventListener('input', syncCounters);

  const q = /** @type {HTMLInputElement} */ ($('q'));
  q.addEventListener('input', () => { state.query = q.value; state.selectedId = null; render(); });

  const pf = /** @type {HTMLSelectElement} */ ($('pfilter'));
  pf.addEventListener('change', () => {
    state.priority = /** @type {Priority | 'all'} */ (pf.value);
    render();
  });

  document.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;

    if (modal.open) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void saveModal(); }
      return;
    }
    if (e.key === '/' && !typing) { e.preventDefault(); q.focus(); return; }
    if (e.key === 'Escape' && typing && e.target === q) { q.value = ''; state.query = ''; render(); return; }
    if (typing) return;

    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); openModal(null); }
  });
}

void boot();
