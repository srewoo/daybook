/**
 * The reminder decision matrix — the core loop, and the part that is most
 * expensive to verify by hand because each case takes a real day to reproduce.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './helpers/chrome-stub.js';

const ctx = installChromeStub();

const { fire, catchUp, rescheduleAll, buildPayload, ALARM, isReminderDay, clearOrphanAlarms } = await import('../src/lib/reminders.js');
const { defaultSettings, coerceTask } = await import('../src/lib/schema.js');
const { toISODate, addDays } = await import('../src/lib/dates.js');

const TODAY = toISODate();
const YESTERDAY = addDays(TODAY, -1);

/** @param {object} patch */
const task = (patch) => coerceTask({ title: 'a task', ...patch });

/** @param {object} [settingsPatch] @param {object[]} [tasks] @param {object} [reminderState] */
async function seed(settingsPatch = {}, tasks = [], reminderState = {}) {
  for (const k of Object.keys(ctx.stores.local)) delete ctx.stores.local[k];
  for (const k of Object.keys(ctx.stores.sync)) delete ctx.stores.sync[k];
  for (const k of Object.keys(ctx.stores.session)) delete ctx.stores.session[k];
  ctx.log.windowsCreated.length = 0;
  ctx.log.windowsUpdated.length = 0;
  ctx.log.notifications.length = 0;
  ctx.log.alarms.clear();

  // Every weekday enabled, so day-of-week never accidentally decides a test.
  await ctx.chrome.storage.sync.set({
    settings: { ...defaultSettings(), days: [0, 1, 2, 3, 4, 5, 6], ...settingsPatch },
  });
  await ctx.chrome.storage.local.set({ tasks: tasks.map(task), schemaVersion: 1 });
  await ctx.chrome.storage.local.set({ reminderState: { morningLastShown: null, eveningLastShown: null, snoozeUntil: null, ...reminderState } });
}

/* ------------------------------------------------------------------ payload */

test('morning payload is everything due today plus everything overdue', async () => {
  await seed({}, [
    { id: 'late', dueDate: YESTERDAY },
    { id: 'due', dueDate: TODAY },
    { id: 'ahead', dueDate: addDays(TODAY, 3) },
    { id: 'none' },
    { id: 'done', dueDate: TODAY, status: 'done', completedAt: Date.now() },
  ]);
  const p = await buildPayload('morning');
  assert.deepEqual(p.tasks.map((t) => t.id), ['late', 'due']);
  assert.equal(p.overdueCount, 1);
  assert.equal(p.closedToday, 1);
  assert.equal(p.empty, false);
});

test('undated tasks never enter a reminder', async () => {
  await seed({}, [{ id: 'none' }, { id: 'none2' }]);
  const p = await buildPayload('morning');
  assert.equal(p.empty, true, 'an undated task was never claimed for today');
});

/* ------------------------------------------------------------------- firing */

test('a normal morning fires and opens exactly one window', async () => {
  await seed({}, [{ dueDate: TODAY }]);
  assert.equal(await fire('morning'), 'shown');
  assert.equal(ctx.log.windowsCreated.length, 1);
  assert.equal(ctx.log.windowsCreated[0].type, 'popup');
  assert.match(ctx.log.windowsCreated[0].url, /slot=morning/);
  assert.equal(ctx.log.notifications.length, 1, 'system notification is on by default');
});

test('the morning brief is skipped when there is nothing to report, and marked shown', async () => {
  await seed({}, []);
  assert.equal(await fire('morning'), 'skipped-empty');
  assert.equal(ctx.log.windowsCreated.length, 0);

  const { reminderState } = await ctx.chrome.storage.local.get('reminderState');
  assert.equal(reminderState.morningLastShown, TODAY,
    'marking it shown is what stops catch-up re-evaluating it all day');
});

test('the evening check always shows, including the all-clear', async () => {
  await seed({}, []);
  assert.equal(await fire('evening'), 'shown');
  assert.equal(ctx.log.windowsCreated.length, 1);
  assert.match(ctx.log.windowsCreated[0].url, /slot=evening/);
});

test('a slot fires at most once per day', async () => {
  await seed({}, [{ dueDate: TODAY }]);
  assert.equal(await fire('morning'), 'shown');
  assert.equal(await fire('morning'), 'skipped-shown');
  assert.equal(ctx.log.windowsCreated.length, 1, 'no second window');
});

test('a disabled slot does not fire', async () => {
  await seed({ morning: { enabled: false, time: '09:00' } }, [{ dueDate: TODAY }]);
  assert.equal(await fire('morning'), 'skipped-disabled');
  assert.equal(ctx.log.windowsCreated.length, 0);
});

test('an excluded weekday does not fire', async () => {
  await seed({ days: [] }, [{ dueDate: TODAY }]);
  assert.equal(await fire('morning'), 'skipped-day');
  assert.equal(ctx.log.windowsCreated.length, 0);
});

test('force overrides every guard, so Preview works on a weekend', async () => {
  await seed({ days: [], morning: { enabled: false, time: '09:00' } }, []);
  assert.equal(await fire('morning', { force: true }), 'shown');
});

test('the system notification can be turned off independently of the window', async () => {
  await seed({ systemNotification: false }, [{ dueDate: TODAY }]);
  await fire('morning');
  assert.equal(ctx.log.windowsCreated.length, 1);
  assert.equal(ctx.log.notifications.length, 0);
});

/* ------------------------------------------------------- one window, reused */

test('a second reminder reuses the open window instead of stacking a new one', async () => {
  await seed({}, [{ dueDate: TODAY }]);
  await fire('morning');
  await fire('evening');

  assert.equal(ctx.log.windowsCreated.length, 1, 'still one OS window');
  assert.equal(ctx.log.windowsUpdated.length, 1, 'the existing one is focused');
  assert.match(ctx.log.tabsUpdated.at(-1).url, /slot=evening/, 'and navigated to the new slot');
});

/* ----------------------------------------------------------------- catch-up */

test('catch-up delivers a slot whose time has already passed today', async () => {
  await seed({ morning: { enabled: true, time: '00:01' }, evening: { enabled: false, time: '18:00' } },
    [{ dueDate: TODAY }]);
  await catchUp();
  assert.equal(ctx.log.windowsCreated.length, 1);
});

test('catch-up does not fire a slot that is still ahead of now', async () => {
  await seed({ morning: { enabled: true, time: '23:59' }, evening: { enabled: false, time: '18:00' } },
    [{ dueDate: TODAY }]);
  await catchUp();
  assert.equal(ctx.log.windowsCreated.length, 0);
});

test('catch-up cannot double-fire a slot already shown today', async () => {
  await seed(
    { morning: { enabled: true, time: '00:01' }, evening: { enabled: false, time: '18:00' } },
    [{ dueDate: TODAY }],
    { morningLastShown: TODAY },
  );
  await catchUp();
  assert.equal(ctx.log.windowsCreated.length, 0);
});

test('catch-up respects its own setting', async () => {
  await seed({ catchUpOnStartup: false, morning: { enabled: true, time: '00:01' } }, [{ dueDate: TODAY }]);
  await catchUp();
  assert.equal(ctx.log.windowsCreated.length, 0);
});

/* --------------------------------------------------------------- scheduling */

test('rescheduleAll creates one-shot alarms in the future, never a 24h period', async () => {
  await seed({});
  await rescheduleAll();

  const morning = ctx.log.alarms.get(ALARM.morning);
  const evening = ctx.log.alarms.get(ALARM.evening);
  assert.ok(morning && evening);
  assert.ok(morning.when > Date.now(), 'an alarm in the past fires immediately in a loop');
  assert.equal(morning.periodInMinutes, undefined, 'a fixed period drifts across DST');
  assert.equal(new Date(morning.when).getHours(), 9);
  assert.equal(new Date(evening.when).getHours(), 18);
});

test('rescheduleAll omits a disabled slot and clears its old alarm', async () => {
  await seed({});
  await rescheduleAll();
  assert.ok(ctx.log.alarms.has(ALARM.evening));

  await ctx.chrome.storage.sync.set({
    settings: { ...defaultSettings(), days: [0, 1, 2, 3, 4, 5, 6], evening: { enabled: false, time: '18:00' } },
  });
  await rescheduleAll();
  assert.ok(!ctx.log.alarms.has(ALARM.evening), 'a stale alarm would keep firing after the toggle');
  assert.ok(ctx.log.alarms.has(ALARM.morning));
});

test('isReminderDay reads the settings.days convention', () => {
  const s = { ...defaultSettings(), days: [1, 2, 3, 4, 5] };
  assert.equal(isReminderDay('morning', s, '2026-08-20'), true,  'Thursday');
  assert.equal(isReminderDay('morning', s, '2026-08-22'), false, 'Saturday');
  assert.equal(isReminderDay('morning', s, '2026-08-23'), false, 'Sunday');
});

test('orphan alarms from a previous name are cleared, ours are left alone', async () => {
  await seed({});
  await rescheduleAll();

  // What a rename leaves behind: alarms persist across an extension reload and
  // are keyed by name, so the old slot names survive with nothing to handle them.
  ctx.chrome.alarms.create('spine:morning', { when: Date.now() + 60_000 });
  ctx.chrome.alarms.create('spine:evening', { when: Date.now() + 60_000 });
  ctx.chrome.alarms.create(ALARM.snooze, { when: Date.now() + 60_000 });

  const cleared = await clearOrphanAlarms();

  assert.deepEqual(cleared.sort(), ['spine:evening', 'spine:morning']);
  assert.ok(ctx.log.alarms.has(ALARM.morning), 'the live morning alarm survives');
  assert.ok(ctx.log.alarms.has(ALARM.evening), 'the live evening alarm survives');
  assert.ok(ctx.log.alarms.has(ALARM.snooze), 'a pending snooze is not collateral damage');
  assert.ok(!ctx.log.alarms.has('spine:morning'));
});

test('clearing orphans is a no-op when there are none', async () => {
  await seed({});
  await rescheduleAll();
  assert.deepEqual(await clearOrphanAlarms(), []);
  assert.equal(ctx.log.alarms.size, 2);
});
