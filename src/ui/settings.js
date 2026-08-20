/**
 * Settings page (also the options page).
 *
 * Every control writes through immediately — there is no Save button, because a
 * settings screen with unsaved state is a settings screen that silently loses
 * your reminder time. Alarm rescheduling is triggered by the service worker's
 * own storage.onChanged listener, so it stays correct even if this page is
 * closed mid-edit.
 */

import { getSettings, updateSettings, resetReminderState } from '../lib/storage.js';
import { getTasks } from '../lib/tasks.js';
import { exportTasks, parseImport, mergeTasks, replaceAll, deleteEverything } from '../lib/portability.js';
import { isValidTime } from '../lib/dates.js';
import { POPUP_VIEWS } from '../lib/schema.js';
import { priorityPicker, toast, el } from './components.js';

/** @typedef {import('../lib/schema.js').Settings} Settings */
/** @typedef {import('../lib/schema.js').Priority} Priority */
/** @typedef {import('../lib/schema.js').Task} Task */

const $ = /** @type {<T extends HTMLElement>(id: string) => T} */ (
  (id) => /** @type {any} */ (document.getElementById(id))
);

const DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** @type {Settings} */
let settings;
/** @type {Task[]} */
let pendingImport = [];

async function boot() {
  settings = await getSettings();
  buildDays();
  buildPriority();
  paint();
  wire();
  void refreshStat();
}

/* ------------------------------------------------------------------ paint */

function paint() {
  /** @type {HTMLInputElement} */ ($('morning-time')).value = settings.morning.time;
  /** @type {HTMLInputElement} */ ($('evening-time')).value = settings.evening.time;
  setSwitch('morning-on', settings.morning.enabled);
  setSwitch('evening-on', settings.evening.enabled);
  setSwitch('notif', settings.systemNotification);
  setSwitch('catchup', settings.catchUpOnStartup);
  /** @type {HTMLSelectElement} */ ($('def-view')).value = settings.defaultPopupView;

  for (const btn of $('days').querySelectorAll('button')) {
    const d = Number(btn.dataset['day']);
    btn.setAttribute('aria-pressed', String(settings.days.includes(d)));
  }
}

/** @param {string} id @param {boolean} on */
function setSwitch(id, on) {
  $(id).setAttribute('aria-checked', String(on));
}

async function refreshStat() {
  const tasks = await getTasks();
  const open = tasks.filter((t) => t.status === 'open').length;
  $('data-stat').textContent =
    `${tasks.length} task${tasks.length === 1 ? '' : 's'} on this computer, ${open} open. ` +
    'No account, no server. Export a copy before you switch machines.';
}

/* ------------------------------------------------------------------ build */

function buildDays() {
  const host = $('days');
  host.replaceChildren();
  for (let d = 0; d < 7; d++) {
    const btn = el('button', {
      class: 'day',
      text: DAY_LABELS[d],
      attrs: { type: 'button', 'aria-pressed': 'false', 'aria-label': DAY_NAMES[d] ?? '', 'data-day': String(d) },
    });
    btn.addEventListener('click', () => void toggleDay(d, btn));
    host.appendChild(btn);
  }
}

/** @param {number} d @param {HTMLElement} btn */
async function toggleDay(d, btn) {
  const on = btn.getAttribute('aria-pressed') !== 'true';
  const days = on ? [...settings.days, d] : settings.days.filter((x) => x !== d);
  settings = await updateSettings({ days });
  paint();
  if (!settings.days.length) toast('No reminder days left — reminders are effectively off.');
}

function buildPriority() {
  const { node } = priorityPicker(settings.defaultPriority, (p) => void save({ defaultPriority: p }));
  $('def-pri').replaceChildren(node);
}

/* ------------------------------------------------------------------- save */

/** @param {Partial<Settings>} patch */
async function save(patch) {
  settings = await updateSettings(patch);
}

/* ------------------------------------------------------------------- wire */

function wire() {
  /** @param {string} id @param {(on: boolean) => Partial<Settings>} toPatch */
  const sw = (id, toPatch) => {
    const btn = $(id);
    const flip = () => {
      const on = btn.getAttribute('aria-checked') !== 'true';
      btn.setAttribute('aria-checked', String(on));
      void save(toPatch(on));
    };
    btn.addEventListener('click', flip);
  };

  sw('morning-on', (on) => ({ morning: { ...settings.morning, enabled: on } }));
  sw('evening-on', (on) => ({ evening: { ...settings.evening, enabled: on } }));
  sw('notif', (on) => ({ systemNotification: on }));
  sw('catchup', (on) => ({ catchUpOnStartup: on }));

  /** @param {string} id @param {'morning' | 'evening'} slot */
  const time = (id, slot) => {
    const input = /** @type {HTMLInputElement} */ ($(id));
    input.addEventListener('change', () => {
      if (!isValidTime(input.value)) { input.value = settings[slot].time; return; }
      void save({ [slot]: { ...settings[slot], time: input.value } });
    });
  };
  time('morning-time', 'morning');
  time('evening-time', 'evening');

  const view = /** @type {HTMLSelectElement} */ ($('def-view'));
  view.addEventListener('change', () => void save({
    defaultPopupView: POPUP_VIEWS.includes(/** @type {any} */ (view.value))
      ? /** @type {import('../lib/schema.js').Settings['defaultPopupView']} */ (view.value)
      : 'week',
  }));

  $('prev-morning').addEventListener('click', () => preview('morning'));
  $('prev-evening').addEventListener('click', () => preview('evening'));

  $('b-export').addEventListener('click', () => void doExport());
  $('b-import').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => void onFile(e));
  $('b-wipe').addEventListener('click', () => void confirmWipe());

  $('imp-cancel').addEventListener('click', () => closeDialog('importer'));
  $('imp-merge').addEventListener('click', () => void applyImport('merge'));
  $('imp-replace').addEventListener('click', () => void applyImport('replace'));
}

/** @param {'morning' | 'evening'} slot */
function preview(slot) {
  void chrome.runtime.sendMessage({ type: 'preview-reminder', slot });
}

/* --------------------------------------------------------- export/import */

async function doExport() {
  try {
    const { count } = await exportTasks();
    toast(`Exported ${count} task${count === 1 ? '' : 's'}.`);
  } catch (err) {
    toast(`Export failed: ${message(err)}`);
  }
}

/** @param {Event} e */
async function onFile(e) {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const file = input.files?.[0];
  input.value = ''; // so re-picking the same file fires change again
  if (!file) return;

  if (file.size > 20 * 1024 * 1024) { toast('That file is too large to be a task export.'); return; }

  try {
    const parsed = parseImport(await file.text());
    pendingImport = parsed.tasks;

    $('imp-summary').textContent =
      `${parsed.tasks.length} task${parsed.tasks.length === 1 ? '' : 's'} in ${file.name}.`;

    const notes = [];
    if (!parsed.recognised) notes.push("This isn't a Daybook export, but the records read cleanly.");
    if (parsed.dropped) notes.push(`${parsed.dropped} record${parsed.dropped === 1 ? '' : 's'} had no title and will be skipped.`);
    if (parsed.duplicates) notes.push(`${parsed.duplicates} duplicate id${parsed.duplicates === 1 ? '' : 's'} inside the file were collapsed.`);
    notes.push('Merge keeps everything you have and adds only tasks with new ids. Replace deletes your current list first.');
    $('imp-detail').textContent = notes.join(' ');

    /** @type {HTMLDialogElement} */ ($('importer')).showModal();
  } catch (err) {
    toast(message(err));
  }
}

/** @param {'merge' | 'replace'} mode */
async function applyImport(mode) {
  closeDialog('importer');
  if (mode === 'merge') {
    const { added, skipped } = await mergeTasks(pendingImport);
    toast(`Merged. ${added} added, ${skipped} already here.`);
    void refreshStat();
    return;
  }
  // Replace is destructive, so it earns the typed confirmation.
  askConfirm({
    eyebrow: 'Replace everything',
    question: `Replace your list with ${pendingImport.length} imported task${pendingImport.length === 1 ? '' : 's'}?`,
    detail: 'Your current tasks are deleted. This cannot be undone — export a copy first if you are unsure.',
    phrase: 'replace',
    onGo: async () => {
      const { removed, added } = await replaceAll(pendingImport);
      toast(`Replaced ${removed} with ${added}.`);
      void refreshStat();
    },
  });
}

async function confirmWipe() {
  const tasks = await getTasks();
  askConfirm({
    eyebrow: 'Delete all data',
    question: `Delete all ${tasks.length} task${tasks.length === 1 ? '' : 's'}?`,
    detail: 'Every task on this computer is removed, along with the record of which reminders have fired today. Settings are kept. This cannot be undone.',
    phrase: 'delete',
    onGo: async () => {
      const n = await deleteEverything();
      await resetReminderState();
      toast(`Deleted ${n} task${n === 1 ? '' : 's'}.`);
      void refreshStat();
    },
  });
}

/**
 * Typed confirmation, as the spec requires for destructive actions.
 * @param {{eyebrow: string, question: string, detail: string, phrase: string, onGo: () => Promise<void>}} opts
 */
function askConfirm(opts) {
  const dlg = /** @type {HTMLDialogElement} */ ($('confirm'));
  const input = /** @type {HTMLInputElement} */ ($('confirm-input'));
  const go = /** @type {HTMLButtonElement} */ ($('confirm-go'));

  $('confirm-eyebrow').textContent = opts.eyebrow;
  $('confirm-q').textContent = opts.question;
  $('confirm-d').textContent = opts.detail;
  $('confirm-label').textContent = `Type “${opts.phrase}” to confirm`;
  input.value = '';
  input.placeholder = opts.phrase;
  go.disabled = true;

  const check = () => { go.disabled = input.value.trim().toLowerCase() !== opts.phrase; };
  const cleanup = () => {
    input.removeEventListener('input', check);
    go.removeEventListener('click', run);
    $('confirm-no').removeEventListener('click', cancel);
  };
  const cancel = () => { cleanup(); dlg.close(); };
  const run = () => {
    cleanup();
    dlg.close();
    void opts.onGo();
  };

  input.addEventListener('input', check);
  go.addEventListener('click', run);
  $('confirm-no').addEventListener('click', cancel);
  dlg.showModal();
  input.focus();
}

/** @param {string} id */
function closeDialog(id) {
  /** @type {HTMLDialogElement} */ ($(id)).close();
}

/** @param {unknown} err @returns {string} */
const message = (err) => (err instanceof Error ? err.message : 'Something went wrong.');

void boot();
