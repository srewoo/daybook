/**
 * The only module that talks to chrome.storage.
 *
 * Every write to the task list is a read-modify-write of a single array. The
 * popup, the full tab, the reminder window and the service worker can all issue
 * one at the same instant — the evening alarm firing while you tick a checkbox
 * is the ordinary case, not the exotic one. Two naive callers interleave as
 * read(A) read(B) write(A) write(B) and B silently discards A's change.
 *
 * `mutate()` serialises every task write through one promise chain per context,
 * so a caller always reads state that includes the write before it. Cross-
 * context races are then narrowed to the interval between read and write of a
 * single queued operation, and are closed by making every mutation a pure
 * function of the freshly-read list rather than of a stale snapshot.
 */

import { migrate, coerceSettings, coerceReminderState, coerceUiState, defaultSettings, defaultReminderState, SCHEMA_VERSION } from './schema.js';

/** @typedef {import('./schema.js').Task} Task */
/** @typedef {import('./schema.js').Settings} Settings */
/** @typedef {import('./schema.js').ReminderState} ReminderState */
/** @typedef {import('./schema.js').UiState} UiState */

const LOCAL_KEY_TASKS = 'tasks';
const LOCAL_KEY_VERSION = 'schemaVersion';
const LOCAL_KEY_REMINDER = 'reminderState';
const LOCAL_KEY_UI = 'uiState';
const SYNC_KEY_SETTINGS = 'settings';

/** @type {Promise<unknown>} Serialises task mutations within this context. */
let queue = Promise.resolve();

/* ------------------------------------------------------------------ tasks */

/**
 * @returns {Promise<Task[]>}
 */
export async function getTasks() {
  const blob = await chrome.storage.local.get([LOCAL_KEY_TASKS, LOCAL_KEY_VERSION]);
  const { tasks, changed } = migrate(blob);
  if (changed) {
    await chrome.storage.local.set({ [LOCAL_KEY_TASKS]: tasks, [LOCAL_KEY_VERSION]: SCHEMA_VERSION });
  }
  return tasks;
}

/**
 * Serialised read-modify-write. `fn` receives the current list and returns the
 * next one; it must be pure and must not close over a list read earlier.
 *
 * @template T
 * @param {(tasks: Task[]) => { tasks: Task[], result: T }} fn
 * @returns {Promise<T>}
 */
export function mutate(fn) {
  const run = queue.then(async () => {
    const current = await getTasks();
    const { tasks, result } = fn(current);
    await chrome.storage.local.set({ [LOCAL_KEY_TASKS]: tasks, [LOCAL_KEY_VERSION]: SCHEMA_VERSION });
    return result;
  });
  // Keep the chain alive even if one mutation throws, or every later write dies with it.
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Wholesale replacement, used by import and by "delete all".
 * @param {Task[]} tasks
 * @returns {Promise<void>}
 */
export async function replaceTasks(tasks) {
  await mutate(() => ({ tasks, result: undefined }));
}

/* --------------------------------------------------------------- settings */

/** @returns {Promise<Settings>} */
export async function getSettings() {
  try {
    const blob = await chrome.storage.sync.get(SYNC_KEY_SETTINGS);
    return coerceSettings(blob[SYNC_KEY_SETTINGS]);
  } catch {
    // sync is unavailable when the profile has sync disabled or is over quota.
    // Reminders matter more than persistence of preferences: fall back loudly
    // in the console but keep the product usable.
    console.warn('[daybook] storage.sync unavailable; using default settings');
    return defaultSettings();
  }
}

/**
 * @param {Partial<Settings>} patch
 * @returns {Promise<Settings>}
 */
export async function updateSettings(patch) {
  const next = coerceSettings({ ...(await getSettings()), ...patch });
  await chrome.storage.sync.set({ [SYNC_KEY_SETTINGS]: next });
  return next;
}

/* --------------------------------------------------------------- ui state */

/**
 * Which day bands the popup has open. Local rather than sync: this is a
 * per-machine presentation detail, and it must not compete with settings for
 * the 100KB sync quota.
 *
 * @returns {Promise<UiState>}
 */
export async function getUiState() {
  const blob = await chrome.storage.local.get(LOCAL_KEY_UI);
  return coerceUiState(blob[LOCAL_KEY_UI]);
}

/**
 * @param {Partial<UiState>} patch
 * @returns {Promise<UiState>}
 */
export async function updateUiState(patch) {
  const next = coerceUiState({ ...(await getUiState()), ...patch });
  await chrome.storage.local.set({ [LOCAL_KEY_UI]: next });
  return next;
}

/* --------------------------------------------------------- reminder state */

/** @returns {Promise<ReminderState>} */
export async function getReminderState() {
  const blob = await chrome.storage.local.get(LOCAL_KEY_REMINDER);
  return coerceReminderState(blob[LOCAL_KEY_REMINDER]);
}

/**
 * @param {Partial<ReminderState>} patch
 * @returns {Promise<ReminderState>}
 */
export async function updateReminderState(patch) {
  const next = coerceReminderState({ ...(await getReminderState()), ...patch });
  await chrome.storage.local.set({ [LOCAL_KEY_REMINDER]: next });
  return next;
}

/** @returns {Promise<void>} */
export async function resetReminderState() {
  await chrome.storage.local.set({ [LOCAL_KEY_REMINDER]: defaultReminderState() });
}

/* ------------------------------------------------------------ change feed */

/**
 * Subscribe to task changes made by *any* context, so an open popup or tab
 * re-renders when the evening window moves everything to tomorrow.
 *
 * @param {(tasks: Task[]) => void} onChange
 * @returns {() => void} unsubscribe
 */
export function onTasksChanged(onChange) {
  /** @type {Parameters<typeof chrome.storage.onChanged.addListener>[0]} */
  const listener = (changes, area) => {
    if (area !== 'local' || !(LOCAL_KEY_TASKS in changes)) return;
    const { tasks } = migrate({ tasks: changes[LOCAL_KEY_TASKS]?.newValue, schemaVersion: SCHEMA_VERSION });
    onChange(tasks);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

/**
 * @param {(settings: Settings) => void} onChange
 * @returns {() => void} unsubscribe
 */
export function onSettingsChanged(onChange) {
  /** @type {Parameters<typeof chrome.storage.onChanged.addListener>[0]} */
  const listener = (changes, area) => {
    if (area !== 'sync' || !(SYNC_KEY_SETTINGS in changes)) return;
    onChange(coerceSettings(changes[SYNC_KEY_SETTINGS]?.newValue));
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
