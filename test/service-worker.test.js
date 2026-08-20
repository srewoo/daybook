/**
 * Service-worker smoke tests.
 *
 * An MV3 worker that throws while evaluating fails silently — no reminder ever
 * fires and nothing in the UI says why. These tests load the real module graph
 * and drive the events Chrome would, which is the cheapest way to catch a bad
 * import or a mistyped event name before it ships.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './helpers/chrome-stub.js';

const ctx = installChromeStub();
const { defaultSettings } = await import('../src/lib/schema.js');
const { toISODate, addDays } = await import('../src/lib/dates.js');

await ctx.chrome.storage.sync.set({ settings: { ...defaultSettings(), days: [0, 1, 2, 3, 4, 5, 6] } });

// Importing for side effects: this is what Chrome does when it starts the worker.
await import('../src/background/service-worker.js');

/**
 * Chrome's event listeners are fire-and-forget: the worker starts async work and
 * returns synchronously. Awaiting the call therefore proves nothing — we have to
 * let the microtask queue drain before asserting on what it did.
 */
const settle = async (ticks = 20) => { for (let i = 0; i < ticks; i++) await Promise.resolve(); };

const fired = async (name, ...args) => {
  for (const fn of ctx.log.listeners[name] ?? []) await fn(...args);
  await settle();
};

test('the worker registers every event Chrome will route to it', () => {
  for (const name of [
    'runtime.onInstalled', 'runtime.onStartup', 'runtime.onMessage',
    'alarms.onAlarm', 'notifications.onClicked', 'commands.onCommand',
    'windows.onRemoved', 'tabs.onRemoved', 'storage.onChanged',
  ]) {
    assert.ok((ctx.log.listeners[name] ?? []).length > 0, `no listener for ${name}`);
  }
});

test('install schedules alarms and opens the welcome tab exactly once', async () => {
  ctx.log.alarms.clear();
  ctx.log.tabsCreated.length = 0;

  await fired('runtime.onInstalled', { reason: 'install' });
  assert.equal(ctx.log.alarms.size, 2, 'both reminders scheduled');
  assert.equal(ctx.log.tabsCreated.length, 1);
  assert.match(ctx.log.tabsCreated[0].url, /app\.html\?welcome=1/);

  ctx.log.tabsCreated.length = 0;
  await fired('runtime.onInstalled', { reason: 'update' });
  assert.equal(ctx.log.tabsCreated.length, 0, 'an update must not hijack a tab');
});

test('an alarm fire chains the next one-shot rather than leaving the slot dead', async () => {
  await ctx.chrome.storage.local.set({ reminderState: { morningLastShown: toISODate(), eveningLastShown: null, snoozeUntil: null } });
  ctx.log.alarms.clear();

  await fired('alarms.onAlarm', { name: 'daybook:morning' });

  const next = ctx.log.alarms.get('daybook:morning');
  assert.ok(next, 'the morning slot rescheduled itself');
  assert.ok(next.when > Date.now());
});

test('an unknown alarm name is ignored without throwing', async () => {
  await fired('alarms.onAlarm', { name: 'something:else' });
});

test('the badge reports today load and turns red only when something is late', async () => {
  const today = toISODate();
  const mk = (o) => ({ id: 'x' + Math.random(), title: 't', description: '', priority: 'medium',
                       dueDate: null, status: 'open', createdAt: 1, updatedAt: 1, completedAt: null, ...o });

  await ctx.chrome.storage.local.set({ tasks: [mk({ dueDate: today }), mk({ dueDate: today })], schemaVersion: 1 });
  await fired('storage.onChanged', { tasks: {} }, 'local');
  assert.equal(ctx.log.badge.text, '2');
  assert.equal(ctx.log.badge.color, '#63696E', 'no colour when nothing is late');

  await ctx.chrome.storage.local.set({ tasks: [mk({ dueDate: addDays(today, -1) })], schemaVersion: 1 });
  await fired('storage.onChanged', { tasks: {} }, 'local');
  assert.equal(ctx.log.badge.text, '1');
  assert.equal(ctx.log.badge.color, '#97231F', 'late is the one colour in the product');

  await ctx.chrome.storage.local.set({ tasks: [], schemaVersion: 1 });
  await fired('storage.onChanged', { tasks: {} }, 'local');
  assert.equal(ctx.log.badge.text, '', 'an empty badge, not a zero');
});

test('the open-app message reuses the remembered tab instead of stacking new ones', async () => {
  ctx.log.tabsCreated.length = 0;
  ctx.log.tabsUpdated.length = 0;

  const send = (msg) => new Promise((resolve) => {
    for (const fn of ctx.log.listeners['runtime.onMessage'] ?? []) {
      if (fn(msg, {}, resolve) === true) return;
    }
    resolve(undefined);
  });

  await send({ type: 'open-app' });
  await settle();
  assert.equal(ctx.log.tabsCreated.length, 1, 'first call opens the tab');

  await send({ type: 'open-app' });
  await settle();
  assert.equal(ctx.log.tabsCreated.length, 1, 'second call must not open a duplicate');
  assert.equal(ctx.log.tabsUpdated.at(-1).active, true, 'it focuses the existing tab');
});

test('a preview message opens the reminder window without marking the slot shown', async () => {
  await ctx.chrome.storage.local.set({ reminderState: { morningLastShown: null, eveningLastShown: null, snoozeUntil: null } });
  ctx.log.windowsCreated.length = 0;

  await new Promise((resolve) => {
    for (const fn of ctx.log.listeners['runtime.onMessage'] ?? []) {
      if (fn({ type: 'preview-reminder', slot: 'evening' }, {}, resolve) === true) return;
    }
    resolve(undefined);
  });
  await settle();

  assert.equal(ctx.log.windowsCreated.length, 1);
  const { reminderState } = await ctx.chrome.storage.local.get('reminderState');
  assert.equal(reminderState.eveningLastShown, null, 'a preview must not consume the real slot');
});

test('an unrecognised message is declined so other listeners can handle it', () => {
  const results = (ctx.log.listeners['runtime.onMessage'] ?? []).map((fn) => fn({ type: 'nope' }, {}, () => {}));
  assert.ok(results.every((r) => r !== true), 'returning true would leak the response port');
});
