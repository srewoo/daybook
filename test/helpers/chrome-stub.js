/**
 * A minimal in-memory chrome.* for testing the reminder engine.
 *
 * Only the surface Daybook actually touches is implemented. Anything the code
 * calls that is not modelled here throws, which is the point: it keeps the
 * stub honest as the code grows.
 */

import { webcrypto } from 'node:crypto';

/** @param {Record<string, unknown>} store */
function area(store) {
  return {
    async get(keys) {
      if (keys === undefined || keys === null) return { ...store };
      const list = Array.isArray(keys) ? keys : [keys];
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) store[k] = structuredClone(v);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
  };
}

export function installChromeStub() {
  const local = {};
  const sync = {};
  const session = {};

  const log = {
    windowsCreated: [],
    windowsUpdated: [],
    tabsUpdated: [],
    tabsCreated: [],
    notifications: [],
    alarms: /** @type {Map<string, {when: number}>} */ (new Map()),
    badge: {},
    /** Event listeners registered, keyed by event path. */
    listeners: /** @type {Record<string, Function[]>} */ ({}),
  };

  /** A chrome.events.Event that records what registered against it. */
  const event = (name) => ({
    addListener: (fn) => { (log.listeners[name] ??= []).push(fn); },
    removeListener: (fn) => {
      const list = log.listeners[name] ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    hasListener: (fn) => (log.listeners[name] ?? []).includes(fn),
  });

  const chrome = {
    storage: {
      local: area(local),
      sync: area(sync),
      session: area(session),
      onChanged: event('storage.onChanged'),
    },
    runtime: {
      getURL: (p) => `chrome-extension://daybook/${p}`,
      sendMessage: async () => ({ ok: true }),
      openOptionsPage: async () => {},
      onInstalled: event('runtime.onInstalled'),
      onStartup: event('runtime.onStartup'),
      onMessage: event('runtime.onMessage'),
    },
    alarms: {
      async clear(name) { return log.alarms.delete(name); },
      create(name, info) { log.alarms.set(name, info); },
      async getAll() { return [...log.alarms].map(([name, info]) => ({ name, ...info })); },
      onAlarm: event('alarms.onAlarm'),
    },
    windows: {
      async create(opts) {
        const id = log.windowsCreated.length + 1;
        log.windowsCreated.push({ id, ...opts });
        return { id };
      },
      async update(id, opts) {
        if (!log.windowsCreated.some((w) => w.id === id)) throw new Error('No window with id ' + id);
        log.windowsUpdated.push({ id, ...opts });
        return { id };
      },
      onRemoved: event('windows.onRemoved'),
    },
    tabs: {
      async query() { return [{ id: 99 }]; },
      async update(id, opts) { log.tabsUpdated.push({ id, ...opts }); return { id, windowId: 1 }; },
      async create(opts) { log.tabsCreated.push(opts); return { id: 100, windowId: 1, ...opts }; },
      onRemoved: event('tabs.onRemoved'),
    },
    notifications: {
      async create(id, opts) { log.notifications.push({ id, ...opts }); return id; },
      async clear() { return true; },
      onClicked: event('notifications.onClicked'),
    },
    commands: { onCommand: event('commands.onCommand') },
    action: {
      async setBadgeText(o) { log.badge.text = o.text; },
      async setBadgeBackgroundColor(o) { log.badge.color = o.color; },
      async setTitle(o) { log.badge.title = o.title; },
    },
  };

  globalThis.crypto ??= webcrypto;
  globalThis.chrome = chrome;
  globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));

  return { chrome, log, stores: { local, sync, session } };
}
