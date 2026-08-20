/* Dev-only: an in-memory chrome.* so the extension pages render in a plain tab.
   Never shipped — dev/ is excluded from the package script. */
(function () {
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
  const now = Date.now();
  let seq = 0;
  const t = (o) => ({
    id: 't_demo' + (++seq), title: '', description: '', priority: 'medium',
    dueDate: null, status: 'open', createdAt: now - seq * 86400000, updatedAt: now, completedAt: null, ...o,
  });

  const stores = {
    local: {
      schemaVersion: 1,
      tasks: [
        t({ title: 'Ship the dataset sync fix', priority: 'high', dueDate: day(-2),
            description: 'Row-append path silently drops entries when the spec directory has an odd number of files. Reproduces on the 11-row fixture. Needs a regression test before it goes out.' }),
        t({ title: 'Reply to Ishaan on the RCA thread', priority: 'medium', dueDate: day(-1) }),
        t({ title: 'Fix flaky login spec in the QA suite', priority: 'high', dueDate: day(0),
            description: 'Fails ~1 in 6 runs on CI, passes locally every time. Suspect the auth redirect races the assertion.' }),
        t({ title: 'Review the evaluator prompt diff', priority: 'medium', dueDate: day(0) }),
        t({ title: 'Book the Class 2 parent slot', priority: 'low', dueDate: day(0),
            status: 'done', completedAt: new Date().setHours(9, 14, 0, 0) }),
        t({ title: 'Draft the Q3 platform plan', priority: 'high', dueDate: day(3) }),
        t({ title: 'Renew the signing certificate', priority: 'medium', dueDate: day(6) }),
        t({ title: 'Read the Raft paper properly', priority: 'low' }),
      ],
      reminderState: { morningLastShown: null, eveningLastShown: null, snoozeUntil: null },
    },
    sync: {},
    session: {},
  };

  const listeners = [];
  const area = (name) => ({
    get: async (keys) => {
      const s = stores[name];
      if (keys == null) return structuredClone(s);
      const out = {};
      for (const k of [].concat(keys)) if (k in s) out[k] = structuredClone(s[k]);
      return out;
    },
    set: async (items) => {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: stores[name][k], newValue: structuredClone(v) };
        stores[name][k] = structuredClone(v);
      }
      listeners.forEach((fn) => fn(changes, name));
    },
    remove: async (keys) => { for (const k of [].concat(keys)) delete stores[name][k]; },
  });

  window.chrome = {
    storage: {
      local: area('local'), sync: area('sync'), session: area('session'),
      onChanged: { addListener: (fn) => listeners.push(fn), removeListener: () => {} },
    },
    runtime: {
      getURL: (p) => '/' + p,
      sendMessage: async (m) => { console.log('[shim] message', m); return { ok: true }; },
      openOptionsPage: async () => { location.href = '/src/ui/settings.html'; },
      onMessage: { addListener: () => {} },
    },
    downloads: { download: async (o) => console.log('[shim] download', o.filename) },
    notifications: { create: async () => 'x', clear: async () => true, onClicked: { addListener: () => {} } },
    alarms: { create: () => {}, clear: async () => true, onAlarm: { addListener: () => {} } },
    windows: { create: async () => ({ id: 1 }), update: async () => ({ id: 1 }), onRemoved: { addListener: () => {} } },
    tabs: { query: async () => [], update: async () => ({}), create: async (o) => { location.href = o.url; return {}; } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    commands: { onCommand: { addListener: () => {} } },
  };
})();
