/**
 * MV3 service worker: the only thing in Daybook that outlives a window.
 *
 * It is not persistent. Every listener is registered synchronously at the top
 * level so Chrome can restart the worker and route the event correctly; nothing
 * here may rely on module state surviving between events.
 */

import { rescheduleAll, slotForAlarm, fire, catchUp, ALARM, forgetWindowIfClosed, openReminderWindow, clearOrphanAlarms } from '../lib/reminders.js';
import { onSettingsChanged } from '../lib/storage.js';
import { getTasks, isOverdue, isDueToday } from '../lib/tasks.js';
import { today } from '../lib/dates.js';

const APP_URL = 'src/ui/app.html';

/* ---------------------------------------------------------------- lifecycle */

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    const orphans = await clearOrphanAlarms();
    if (orphans.length) console.info(`[daybook] cleared stale alarms: ${orphans.join(', ')}`);
    await rescheduleAll();
    await refreshBadge();
    if (details.reason === 'install') {
      await chrome.tabs.create({ url: chrome.runtime.getURL(APP_URL + '?welcome=1') });
    }
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await rescheduleAll();
    await refreshBadge();
    await catchUp();
  })();
});

/* ------------------------------------------------------------------- alarms */

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    if (alarm.name === ALARM.snooze) {
      // A snoozed evening check has already been marked shown for today, so it
      // needs an explicit force to come back.
      await fire('evening', { force: true });
      return;
    }

    const slot = slotForAlarm(alarm.name);
    if (!slot) return;

    const outcome = await fire(slot);
    console.info(`[daybook] ${slot} reminder: ${outcome}`);

    // Chain the next one-shot rather than relying on a periodic alarm, so the
    // fire time tracks the local clock across DST and sleep.
    await rescheduleAll();
    await refreshBadge();
  })();
});

/* ----------------------------------------------------------------- settings */

onSettingsChanged(() => {
  void rescheduleAll();
});

/* -------------------------------------------------------------- interaction */

chrome.notifications.onClicked.addListener((id) => {
  void (async () => {
    if (!id.startsWith('daybook:remind:')) return;
    const slot = id.endsWith('morning') ? 'morning' : 'evening';
    await chrome.notifications.clear(id);
    await openReminderWindow(slot);
  })();
});

chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    if (command === 'open-full-list') await openApp();
  })();
});

chrome.windows.onRemoved.addListener((windowId) => {
  void forgetWindowIfClosed(windowId);
});

/**
 * Messages from extension pages. Kept to actions that genuinely need worker
 * privileges — everything else talks to chrome.storage directly.
 */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const type = /** @type {{type?: string}} */ (msg)?.type;

  if (type === 'open-app') {
    void openApp().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (type === 'reschedule-alarms') {
    void rescheduleAll().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (type === 'refresh-badge') {
    void refreshBadge().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (type === 'preview-reminder') {
    const slot = /** @type {{slot?: string}} */ (msg).slot === 'evening' ? 'evening' : 'morning';
    void openReminderWindow(slot).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

/* -------------------------------------------------------------------- badge */

/**
 * The toolbar badge carries today's load: total due, red when any are late.
 * Recomputed whenever the task list changes in any context.
 * @returns {Promise<void>}
 */
async function refreshBadge() {
  try {
    const tasks = await getTasks();
    const ref = today();
    const late = tasks.filter((t) => isOverdue(t, ref)).length;
    const due = tasks.filter((t) => isDueToday(t, ref)).length;
    const total = late + due;

    await chrome.action.setBadgeText({ text: total ? String(Math.min(total, 99)) : '' });
    await chrome.action.setBadgeBackgroundColor({ color: late ? '#97231F' : '#63696E' });
    await chrome.action.setTitle({
      title: total ? `Daybook — ${total} due today${late ? `, ${late} late` : ''}` : 'Daybook',
    });
  } catch (err) {
    console.warn('[daybook] badge refresh failed', err);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'tasks' in changes) void refreshBadge();
});

const APP_TAB_KEY = 'appTabId';

/**
 * Focus the full list if it is already open rather than stacking duplicate tabs.
 *
 * Deliberately does NOT use `chrome.tabs.query({ url })`: the url filter requires
 * the "tabs" permission, which shows as "read your browsing history" at install
 * and would break the store promise that Daybook cannot see any page you visit.
 * Remembering our own tab id needs no permission at all.
 *
 * @returns {Promise<void>}
 */
async function openApp() {
  const url = chrome.runtime.getURL(APP_URL);
  const stored = (await chrome.storage.session.get(APP_TAB_KEY))[APP_TAB_KEY];

  if (typeof stored === 'number') {
    /** @type {chrome.tabs.Tab | null} */
    let tab = null;
    try {
      tab = await chrome.tabs.update(stored, { active: true });
    } catch {
      // The user closed it since we last looked.
      await chrome.storage.session.remove(APP_TAB_KEY);
    }
    if (tab) {
      // Raising the window is best-effort and must stay outside the try above:
      // if it fails we have already focused the tab, and falling through would
      // open a second copy of a list that is now in front of the user.
      if (tab.windowId !== undefined) {
        try { await chrome.windows.update(tab.windowId, { focused: true }); } catch { /* not fatal */ }
      }
      return;
    }
  }

  const tab = await chrome.tabs.create({ url });
  if (tab.id !== undefined) await chrome.storage.session.set({ [APP_TAB_KEY]: tab.id });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const stored = (await chrome.storage.session.get(APP_TAB_KEY))[APP_TAB_KEY];
    if (stored === tabId) await chrome.storage.session.remove(APP_TAB_KEY);
  })();
});

// A cold worker start (after Chrome evicted it) should still leave the badge honest.
void refreshBadge();
