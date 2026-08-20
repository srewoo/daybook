/**
 * Alarm scheduling and reminder delivery.
 *
 * Two deliberate departures from the drafted spec:
 *
 * 1. No `periodInMinutes: 1440`. A 24-hour period is 24 hours of elapsed time,
 *    not "the same wall-clock time tomorrow". Across a DST boundary the 09:00
 *    brief starts arriving at 08:00 or 10:00 and never corrects itself; a laptop
 *    asleep past the fire time compounds the drift. Each fire instead schedules
 *    exactly one successor, recomputed from the local calendar.
 *
 * 2. One reminder window, reused. The alarm path and the startup catch-up path
 *    can both decide a slot is due within the same second. `lastShown` is
 *    written after the window opens, so it cannot prevent the second window on
 *    its own — the window id is the interlock.
 */

import { getSettings, getReminderState, updateReminderState } from './storage.js';
import { getTasks, isOverdue, isDueToday, byDueThenPriority } from './tasks.js';
import { today, weekday, nextOccurrence, todayAt, toISODate } from './dates.js';

/** @typedef {import('./schema.js').Task} Task */
/** @typedef {import('./schema.js').Settings} Settings */
/** @typedef {'morning' | 'evening'} Slot */

export const ALARM = /** @type {const} */ ({
  morning: 'daybook:morning',
  evening: 'daybook:evening',
  snooze: 'daybook:snooze',
});

const WINDOW_KEY = 'reminderWindowId';
const NOTIFICATION_PREFIX = 'daybook:remind:';

// Wide enough that the evening footer — the busiest one, with carry-over,
// snooze and dismiss — stays on a single line.
const WINDOW_SIZE = { width: 512, height: 540 };

/* -------------------------------------------------------------- scheduling */

/**
 * Rebuild every alarm from current settings. Safe to call repeatedly — it is
 * the single entry point used by install, startup, settings change and each fire.
 * @returns {Promise<void>}
 */
export async function rescheduleAll() {
  const settings = await getSettings();
  await Promise.all([chrome.alarms.clear(ALARM.morning), chrome.alarms.clear(ALARM.evening)]);

  /** @type {[Slot, typeof settings.morning][]} */
  const slots = [['morning', settings.morning], ['evening', settings.evening]];
  for (const [slot, cfg] of slots) {
    if (!cfg.enabled) continue;
    chrome.alarms.create(ALARM[slot], { when: nextOccurrence(cfg.time) });
  }
}

/**
 * Drop any alarm that is no longer one of ours.
 *
 * Alarms outlive the code that created them: they survive an extension reload
 * and are keyed by name, so renaming a slot strands the old alarm, which then
 * wakes the service worker on a schedule nothing acts on. Called on install and
 * update. Deliberately keyed off the known-good set rather than a hardcoded list
 * of dead names, so it self-heals from any future rename too.
 *
 * @returns {Promise<string[]>} the names it cleared
 */
export async function clearOrphanAlarms() {
  /** @type {Set<string>} */
  const known = new Set(Object.values(ALARM));
  const all = await chrome.alarms.getAll();
  const orphans = all.map((a) => a.name).filter((name) => !known.has(name));
  await Promise.all(orphans.map((name) => chrome.alarms.clear(name)));
  return orphans;
}

/**
 * @param {string} alarmName
 * @returns {Slot | null}
 */
export function slotForAlarm(alarmName) {
  if (alarmName === ALARM.morning) return 'morning';
  if (alarmName === ALARM.evening) return 'evening';
  return null;
}

/* ----------------------------------------------------------------- payload */

/**
 * @typedef {object} ReminderPayload
 * @property {Slot} slot
 * @property {string} date
 * @property {Task[]} tasks
 * @property {number} overdueCount
 * @property {number} closedToday
 * @property {boolean} empty
 */

/**
 * Morning: everything due today plus anything overdue.
 * Evening: everything due today or earlier that is still open.
 *
 * Both windows exclude undated tasks — an undated task was never claimed for
 * today, and surfacing it every morning is how a reminder becomes noise.
 *
 * @param {Slot} slot
 * @param {Task[]} [allTasks]
 * @returns {Promise<ReminderPayload>}
 */
export async function buildPayload(slot, allTasks) {
  const tasks = allTasks ?? (await getTasks());
  const ref = today();

  const relevant = tasks
    .filter((t) => isOverdue(t, ref) || isDueToday(t, ref))
    .sort(byDueThenPriority);

  const closedToday = tasks.filter(
    (t) => t.status === 'done' && t.completedAt !== null && toISODate(new Date(t.completedAt)) === ref,
  ).length;

  return {
    slot,
    date: ref,
    tasks: relevant,
    overdueCount: relevant.filter((t) => isOverdue(t, ref)).length,
    closedToday,
    empty: relevant.length === 0,
  };
}

/* ----------------------------------------------------------------- firing */

/**
 * @param {Slot} slot
 * @param {Settings} settings
 * @param {string} [ref]
 * @returns {boolean}
 */
export function isReminderDay(slot, settings, ref = today()) {
  return settings.days.includes(weekday(ref));
}

/**
 * Decide whether a slot should be delivered right now, and deliver it.
 * Returns what it decided, which is what makes this testable and what the
 * service worker logs.
 *
 * @param {Slot} slot
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<'shown' | 'skipped-day' | 'skipped-shown' | 'skipped-empty' | 'skipped-disabled'>}
 */
export async function fire(slot, opts = {}) {
  const settings = await getSettings();
  if (!settings[slot].enabled && !opts.force) return 'skipped-disabled';

  const ref = today();
  if (!isReminderDay(slot, settings, ref) && !opts.force) return 'skipped-day';

  const state = await getReminderState();
  /** @type {'morningLastShown' | 'eveningLastShown'} */
  const key = slot === 'morning' ? 'morningLastShown' : 'eveningLastShown';
  if (state[key] === ref && !opts.force) return 'skipped-shown';

  const payload = await buildPayload(slot);

  // The morning brief is skipped when there is nothing to report; the evening
  // check always shows, because "all clear" is the confirmation it exists for.
  // `force` overrides this too — a caller that asked for the window explicitly
  // (preview, a snoozed check) must never get a silent no-op.
  if (slot === 'morning' && payload.empty && !opts.force) {
    await updateReminderState({ [key]: ref });
    return 'skipped-empty';
  }

  await openReminderWindow(slot);
  if (settings.systemNotification) await showNotification(payload);
  await updateReminderState({ [key]: ref, snoozeUntil: null });
  return 'shown';
}

/**
 * Catch-up on browser startup. Alarms do not wake a closed browser, so opening
 * the laptop at 10:40 must still deliver the 09:00 brief.
 * @returns {Promise<void>}
 */
export async function catchUp() {
  const settings = await getSettings();
  if (!settings.catchUpOnStartup) return;

  const now = Date.now();
  // Morning first, so if both are overdue the evening window is the one left on screen.
  for (const slot of /** @type {Slot[]} */ (['morning', 'evening'])) {
    const cfg = settings[slot];
    if (!cfg.enabled) continue;
    if (now <= todayAt(cfg.time)) continue;
    await fire(slot);
  }
}

/* ------------------------------------------------------------ presentation */

/**
 * Open — or focus, if already open — the reminder window.
 * @param {Slot} slot
 * @returns {Promise<void>}
 */
export async function openReminderWindow(slot) {
  const url = chrome.runtime.getURL(`src/ui/remind.html?slot=${slot}`);
  const existing = await getStoredWindowId();

  if (existing !== null) {
    try {
      await chrome.windows.update(existing, { focused: true, drawAttention: true });
      // No url filter here, so this needs no "tabs" permission; we only read the id.
      const [tab] = await chrome.tabs.query({ windowId: existing });
      if (tab?.id !== undefined) await chrome.tabs.update(tab.id, { url });
      return;
    } catch {
      // The user closed it; fall through and make a new one.
      await setStoredWindowId(null);
    }
  }

  const win = await chrome.windows.create({
    url,
    type: 'popup',
    focused: true,
    width: WINDOW_SIZE.width,
    height: WINDOW_SIZE.height,
  });
  await setStoredWindowId(win.id ?? null);
}

/**
 * The reliable path when Chrome is not the front application. A Chrome popup
 * window cannot steal focus from Slack or a terminal on most systems; an OS
 * notification can.
 * @param {ReminderPayload} payload
 * @returns {Promise<void>}
 */
export async function showNotification(payload) {
  const { slot, tasks, overdueCount, closedToday, empty } = payload;

  const title = slot === 'morning'
    ? plural(tasks.length, 'thing', 'things') + ' due today'
    : empty ? 'Nothing left open' : plural(tasks.length, 'task', 'tasks') + ' still open';

  const message = slot === 'morning'
    ? (overdueCount ? `${overdueCount} carried over from earlier.` : 'Nothing carried over.')
    : (empty ? `You closed ${closedToday} today and nothing rolled over.` : `You closed ${closedToday} today.`);

  try {
    await chrome.notifications.create(NOTIFICATION_PREFIX + slot, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      requireInteraction: true,
      silent: false,
    });
  } catch (err) {
    console.warn('[daybook] notification failed', err);
  }
}

/** @param {number} n @param {string} one @param {string} many @returns {string} */
function plural(n, one, many) {
  const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
  return `${words[n] ?? n} ${n === 1 ? one : many}`;
}

/* ----------------------------------------------------------- window handle */

/** @returns {Promise<number | null>} */
async function getStoredWindowId() {
  const blob = await chrome.storage.session.get(WINDOW_KEY);
  const id = blob[WINDOW_KEY];
  return typeof id === 'number' ? id : null;
}

/** @param {number | null} id @returns {Promise<void>} */
export async function setStoredWindowId(id) {
  if (id === null) await chrome.storage.session.remove(WINDOW_KEY);
  else await chrome.storage.session.set({ [WINDOW_KEY]: id });
}

/** @param {number} closedId @returns {Promise<void>} */
export async function forgetWindowIfClosed(closedId) {
  if ((await getStoredWindowId()) === closedId) await setStoredWindowId(null);
}

/* ------------------------------------------------------------------ snooze */

/**
 * @param {number} minutes
 * @returns {Promise<void>}
 */
export async function snooze(minutes = 60) {
  const when = Date.now() + minutes * 60_000;
  await updateReminderState({ snoozeUntil: when });
  chrome.alarms.create(ALARM.snooze, { when });
}
