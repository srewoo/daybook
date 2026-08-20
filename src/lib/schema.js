/**
 * The shape of everything Daybook persists, plus validation and migration.
 *
 * Anything crossing a trust boundary — an imported JSON file, a settings blob
 * that arrived over Chrome profile sync from a future version — goes through
 * `coerce*` before it is allowed near the UI.
 */

import { isValidISODate, isValidTime, daysBetween, today as todayISO } from './dates.js';

/** The key the trailing "No date" band collapses under. It has no date to age out. */
export const UNDATED_KEY = 'undated';

export const SCHEMA_VERSION = 1;

/** @typedef {'high' | 'medium' | 'low'} Priority */
/** @typedef {'open' | 'done'} Status */

/**
 * @typedef {object} Task
 * @property {string} id
 * @property {string} title
 * @property {string} description
 * @property {Priority} priority
 * @property {string | null} dueDate      ISO local date, or null
 * @property {Status} status
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} completedAt
 */

/**
 * @typedef {object} Settings
 * @property {{ enabled: boolean, time: string }} morning
 * @property {{ enabled: boolean, time: string }} evening
 * @property {number[]} days                 0=Sun … 6=Sat
 * @property {boolean} systemNotification
 * @property {boolean} catchUpOnStartup
 * @property {Priority} defaultPriority
 * @property {'today' | 'week' | 'all'} defaultPopupView
 */

/**
 * Popup presentation state: which collapsible day bands the user has opened
 * or closed. Absent keys mean "whatever the view says by default", so the
 * map only ever holds deliberate overrides.
 *
 * @typedef {object} UiState
 * @property {Record<string, 'open' | 'closed'>} dayState  keyed by ISO date, or 'undated'
 */

/**
 * @typedef {object} ReminderState
 * @property {string | null} morningLastShown
 * @property {string | null} eveningLastShown
 * @property {number | null} snoozeUntil
 */

export const POPUP_VIEWS = /** @type {const} */ (['today', 'week', 'all']);

export const PRIORITIES = /** @type {const} */ (['high', 'medium', 'low']);
export const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
export const PRIORITY_LABEL = { high: 'High', medium: 'Medium', low: 'Low' };

export const TITLE_MAX = 200;
export const DESC_MAX = 2000;

/** @returns {Settings} */
export const defaultSettings = () => ({
  morning: { enabled: true, time: '09:00' },
  evening: { enabled: true, time: '18:00' },
  days: [1, 2, 3, 4, 5],
  systemNotification: true,
  catchUpOnStartup: true,
  defaultPriority: 'medium',
  defaultPopupView: 'week',
});

/** @returns {UiState} */
export const defaultUiState = () => ({ dayState: {} });

/** @returns {ReminderState} */
export const defaultReminderState = () => ({
  morningLastShown: null,
  eveningLastShown: null,
  snoozeUntil: null,
});

/**
 * Collision-resistant local id. `crypto.getRandomValues` is available in the
 * service worker and every extension page, so there is no Math.random fallback.
 * @returns {string}
 */
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = '';
  for (const b of bytes) out += b.toString(36).padStart(2, '0');
  return `t_${out.slice(0, 12)}`;
}

const isObj = /** @param {unknown} v @returns {v is Record<string, unknown>} */ (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} v @param {number} max @returns {string} */
const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);

/** @param {unknown} v @param {number} fallback @returns {number} */
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** @param {unknown} v @param {boolean} fallback @returns {boolean} */
const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

/** @param {unknown} v @returns {Priority | null} */
const priority = (v) =>
  typeof v === 'string' && PRIORITIES.includes(/** @type {Priority} */ (v.toLowerCase()))
    ? /** @type {Priority} */ (v.toLowerCase())
    : null;

/**
 * Coerce one untrusted record into a Task, or reject it.
 * A record with no usable title is not a task and is dropped rather than
 * repaired — a blank row is worse than a missing one.
 *
 * @param {unknown} raw
 * @returns {Task | null}
 */
export function coerceTask(raw) {
  if (!isObj(raw)) return null;
  const title = str(raw['title'], TITLE_MAX).trim();
  if (!title) return null;

  const now = Date.now();
  const createdAt = num(raw['createdAt'], now);
  const status = raw['status'] === 'done' ? 'done' : 'open';
  const due = typeof raw['dueDate'] === 'string' && isValidISODate(raw['dueDate']) ? raw['dueDate'] : null;

  return {
    id: typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim().slice(0, 64) : newId(),
    title,
    description: str(raw['description'], DESC_MAX),
    priority: priority(raw['priority']) ?? 'medium',
    dueDate: due,
    status,
    createdAt,
    updatedAt: num(raw['updatedAt'], createdAt),
    completedAt: status === 'done' ? num(raw['completedAt'], createdAt) : null,
  };
}

/**
 * @param {unknown} raw
 * @returns {{ tasks: Task[], dropped: number, duplicates: number }}
 */
export function coerceTaskList(raw) {
  if (!Array.isArray(raw)) return { tasks: [], dropped: 0, duplicates: 0 };
  /** @type {Task[]} */
  const tasks = [];
  const seen = new Set();
  let dropped = 0, duplicates = 0;
  for (const item of raw) {
    const t = coerceTask(item);
    if (!t) { dropped++; continue; }
    if (seen.has(t.id)) { duplicates++; continue; }
    seen.add(t.id);
    tasks.push(t);
  }
  return { tasks, dropped, duplicates };
}

/**
 * Merge an untrusted settings blob over the defaults. Never throws: a settings
 * object that fails to parse must not be able to lock a user out of their tasks.
 * @param {unknown} raw
 * @returns {Settings}
 */
export function coerceSettings(raw) {
  const d = defaultSettings();
  if (!isObj(raw)) return d;

  /** @param {unknown} slot @param {{enabled: boolean, time: string}} def */
  const reminder = (slot, def) => {
    if (!isObj(slot)) return def;
    const time = typeof slot['time'] === 'string' && isValidTime(slot['time']) ? slot['time'] : def.time;
    return { enabled: bool(slot['enabled'], def.enabled), time };
  };

  const days = Array.isArray(raw['days'])
    ? [...new Set(raw['days'].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
    : d.days;

  return {
    morning: reminder(raw['morning'], d.morning),
    evening: reminder(raw['evening'], d.evening),
    days,
    systemNotification: bool(raw['systemNotification'], d.systemNotification),
    catchUpOnStartup: bool(raw['catchUpOnStartup'], d.catchUpOnStartup),
    defaultPriority: priority(raw['defaultPriority']) ?? d.defaultPriority,
    defaultPopupView: POPUP_VIEWS.includes(/** @type {any} */ (raw['defaultPopupView']))
      ? /** @type {Settings['defaultPopupView']} */ (raw['defaultPopupView'])
      : d.defaultPopupView,
  };
}

/**
 * Coerce a stored UI-state blob, dropping day overrides that have aged out.
 *
 * Pruning happens on every read rather than on a schedule: the popup opens
 * often and nothing else would ever get round to it, and without it the map
 * grows by up to seven keys a week for the life of the profile.
 *
 * @param {unknown} raw
 * @param {string} [ref] today, as an ISO local date
 * @returns {UiState}
 */
export function coerceUiState(raw, ref = todayISO()) {
  const d = defaultUiState();
  if (!isObj(raw) || !isObj(raw['dayState'])) return d;

  /** @type {Record<string, 'open' | 'closed'>} */
  const dayState = {};
  for (const [key, value] of Object.entries(raw['dayState'])) {
    if (value !== 'open' && value !== 'closed') continue;
    if (key === UNDATED_KEY) { dayState[key] = value; continue; }
    if (!isValidISODate(key) || daysBetween(ref, key) < 0) continue;
    dayState[key] = value;
  }
  return { dayState };
}

/**
 * @param {unknown} raw
 * @returns {ReminderState}
 */
export function coerceReminderState(raw) {
  const d = defaultReminderState();
  if (!isObj(raw)) return d;
  /** @param {unknown} v @returns {string | null} */
  const day = (v) => (typeof v === 'string' && isValidISODate(v) ? v : null);
  return {
    morningLastShown: day(raw['morningLastShown']),
    eveningLastShown: day(raw['eveningLastShown']),
    snoozeUntil: typeof raw['snoozeUntil'] === 'number' && Number.isFinite(raw['snoozeUntil'])
      ? raw['snoozeUntil']
      : null,
  };
}

/**
 * Bring a stored blob up to the current schema version.
 *
 * v0 → v1: pre-versioned data. Everything runs through `coerceTaskList`, which
 * backfills ids and timestamps, so v0 needs no bespoke transform — but the
 * branch stays explicit so v1 → v2 has an obvious place to live.
 *
 * @param {unknown} raw
 * @returns {{ tasks: Task[], schemaVersion: number, changed: boolean }}
 */
export function migrate(raw) {
  const blob = isObj(raw) ? raw : {};
  const from = num(blob['schemaVersion'], 0);
  const { tasks } = coerceTaskList(blob['tasks']);
  return { tasks, schemaVersion: SCHEMA_VERSION, changed: from !== SCHEMA_VERSION };
}
