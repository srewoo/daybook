/**
 * Task CRUD and the derived views the UI renders.
 *
 * Overdue is computed here at read time and never stored, per the spec: a task
 * due yesterday becomes overdue when the clock rolls past midnight, with nobody
 * around to write a flag.
 */

import { mutate, getTasks } from './storage.js';

// Re-exported so callers have one import site for the task domain rather than
// reaching past it into the storage layer for reads and back for writes.
export { getTasks };
import { newId, TITLE_MAX, DESC_MAX, PRIORITY_RANK, PRIORITIES, UNDATED_KEY } from './schema.js';
import { today, tomorrow, isValidISODate, daysBetween, addDays, stampDate } from './dates.js';

/** @typedef {import('./schema.js').Task} Task */
/** @typedef {import('./schema.js').Priority} Priority */

/** @typedef {'today' | 'week' | 'upcoming' | 'open' | 'completed' | 'overdue'} ViewId */

/**
 * Days the week view spans, counting today. Rolling rather than Mon–Sun: the
 * question a task list answers is "what is coming", and a calendar week
 * answers less of it every day until Sunday, when it answers nothing.
 */
export const WEEK_SPAN = 7;

/* ------------------------------------------------------------- derivation */

/** @param {Task} t @param {string} [ref] @returns {boolean} */
export const isOverdue = (t, ref = today()) =>
  t.status === 'open' && t.dueDate !== null && daysBetween(ref, t.dueDate) < 0;

/** @param {Task} t @param {string} [ref] @returns {boolean} */
export const isDueToday = (t, ref = today()) => t.status === 'open' && t.dueDate === ref;

/** @param {Task} t @param {string} [ref] @returns {boolean} */
export const isUpcoming = (t, ref = today()) =>
  t.status === 'open' && t.dueDate !== null && daysBetween(ref, t.dueDate) > 0;

/** @param {Task} t @returns {boolean} */
export const isUndated = (t) => t.status === 'open' && t.dueDate === null;

/** Open, dated, and falling inside the rolling window. @param {Task} t @param {string} [ref] @returns {boolean} */
export const isInWeek = (t, ref = today()) => {
  if (t.status !== 'open' || t.dueDate === null) return false;
  const n = daysBetween(ref, t.dueDate);
  return n >= 0 && n < WEEK_SPAN;
};

/* ------------------------------------------------------------------ order */

/**
 * Due date, then priority, then creation. Undated tasks sort after dated ones —
 * an explicit date is a stronger signal than none at all.
 * @param {Task} a @param {Task} b @returns {number}
 */
export function byDueThenPriority(a, b) {
  if (a.dueDate !== b.dueDate) {
    if (a.dueDate === null) return 1;
    if (b.dueDate === null) return -1;
    return a.dueDate < b.dueDate ? -1 : 1;
  }
  const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  return p !== 0 ? p : a.createdAt - b.createdAt;
}

/** @param {Task} a @param {Task} b @returns {number} */
export const byCompletedDesc = (a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt);

/* ------------------------------------------------------------------ views */

/**
 * @typedef {object} Section
 * @property {string} label
 * @property {boolean} flagged
 * @property {Task[]} tasks
 * @property {string} [key]           stable id for a collapsible band: ISO date, or 'undated'
 * @property {boolean} [collapsible]  whether the heading is a disclosure control
 * @property {boolean} [defaultOpen]  its state before the user has touched it
 */

/**
 * Group a list into the labelled bands the design draws down the spine.
 * Empty bands are dropped rather than rendered as a heading over nothing.
 *
 * @param {Task[]} tasks
 * @param {ViewId} view
 * @param {string} [ref]
 * @returns {Section[]}
 */
export function sectionsFor(tasks, view, ref = today()) {
  /** @param {string} label @param {Task[]} list @param {boolean} [flagged] @returns {Section[]} */
  const band = (label, list, flagged = false) => (list.length ? [{ label, flagged, tasks: list }] : []);

  const overdue = tasks.filter((t) => isOverdue(t, ref)).sort(byDueThenPriority);
  const due = tasks.filter((t) => isDueToday(t, ref)).sort(byDueThenPriority);

  switch (view) {
    case 'today': {
      // Completed-today stays visible so a tick is reversible without hunting.
      const closed = tasks
        .filter((t) => t.status === 'done' && t.completedAt !== null && sameDay(t.completedAt, ref))
        .sort(byCompletedDesc);
      return [...band('Overdue', overdue, true), ...band('Today', due), ...band('Closed today', closed)];
    }
    case 'week': {
      // The seven day bands are kept even when empty. Dropping them would be
      // consistent with every other view and wrong here: a week that hides its
      // clear days no longer shows you that Friday is free, only that Friday is
      // gone. The shape of the week *is* the information.
      /** @type {Section[]} */
      const out = [...band('Overdue', overdue, true)];
      for (let i = 0; i < WEEK_SPAN; i++) {
        const iso = addDays(ref, i);
        out.push({
          label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : stampDate(iso),
          flagged: false,
          tasks: tasks.filter((t) => t.status === 'open' && t.dueDate === iso).sort(byDueThenPriority),
          key: iso,
          collapsible: true,
          defaultOpen: i === 0,
        });
      }
      const loose = tasks.filter(isUndated).sort(byDueThenPriority);
      if (loose.length) {
        out.push({ label: 'No date', flagged: false, tasks: loose,
                   key: UNDATED_KEY, collapsible: true, defaultOpen: false });
      }
      return out;
    }
    case 'overdue':
      return band('Overdue', overdue, true);
    case 'upcoming': {
      const up = tasks.filter((t) => isUpcoming(t, ref)).sort(byDueThenPriority);
      return band('Upcoming', up);
    }
    case 'open': {
      const undated = tasks.filter(isUndated).sort(byDueThenPriority);
      const dated = tasks.filter((t) => t.status === 'open' && t.dueDate !== null).sort(byDueThenPriority);
      return [...band('Overdue', overdue, true),
              ...band('Today', due),
              ...band('Upcoming', dated.filter((t) => isUpcoming(t, ref))),
              ...band('No date', undated)];
    }
    case 'completed': {
      const done = tasks.filter((t) => t.status === 'done').sort(byCompletedDesc);
      return band('Completed', done);
    }
    default:
      return [];
  }
}

/** @param {number} ts @param {string} iso @returns {boolean} */
function sameDay(ts, iso) {
  const d = new Date(ts);
  const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return local === iso;
}

/**
 * @param {Task[]} tasks
 * @param {string} [ref]
 * @returns {Record<ViewId, number>}
 */
export function viewCounts(tasks, ref = today()) {
  return {
    today: tasks.filter((t) => isOverdue(t, ref) || isDueToday(t, ref)).length,
    week: tasks.filter((t) => isOverdue(t, ref) || isInWeek(t, ref)).length,
    overdue: tasks.filter((t) => isOverdue(t, ref)).length,
    upcoming: tasks.filter((t) => isUpcoming(t, ref)).length,
    open: tasks.filter((t) => t.status === 'open').length,
    completed: tasks.filter((t) => t.status === 'done').length,
  };
}

/**
 * Case-insensitive substring match across title and description.
 * @param {Task[]} tasks @param {string} query @returns {Task[]}
 */
export function search(tasks, query) {
  const q = query.trim().toLowerCase();
  if (!q) return tasks;
  return tasks.filter(
    (t) => t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
  );
}

/** @param {Task[]} tasks @param {Priority | 'all'} p @returns {Task[]} */
export const filterPriority = (tasks, p) => (p === 'all' ? tasks : tasks.filter((t) => t.priority === p));

/* ------------------------------------------------------------------- CRUD */

/**
 * @typedef {object} TaskDraft
 * @property {string} title
 * @property {string} [description]
 * @property {Priority} [priority]
 * @property {string | null} [dueDate]
 */

/**
 * @param {TaskDraft} draft
 * @param {Priority} [fallbackPriority]
 * @returns {Promise<Task>}
 */
export async function createTask(draft, fallbackPriority = 'medium') {
  const title = draft.title.trim().slice(0, TITLE_MAX);
  if (!title) throw new Error('A task needs a title.');

  const now = Date.now();
  /** @type {Task} */
  const task = {
    id: newId(),
    title,
    description: (draft.description ?? '').slice(0, DESC_MAX),
    priority: draft.priority && PRIORITIES.includes(draft.priority) ? draft.priority : fallbackPriority,
    dueDate: draft.dueDate && isValidISODate(draft.dueDate) ? draft.dueDate : null,
    status: 'open',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  await mutate((tasks) => ({ tasks: [...tasks, task], result: undefined }));
  return task;
}

/**
 * @param {string} id
 * @param {Partial<Pick<Task, 'title' | 'description' | 'priority' | 'dueDate'>>} patch
 * @returns {Promise<Task | null>}
 */
export async function updateTask(id, patch) {
  return mutate((tasks) => {
    /** @type {Task | null} */
    let updated = null;
    const next = tasks.map((t) => {
      if (t.id !== id) return t;
      const title = patch.title !== undefined ? patch.title.trim().slice(0, TITLE_MAX) : t.title;
      updated = {
        ...t,
        title: title || t.title,
        description: patch.description !== undefined ? patch.description.slice(0, DESC_MAX) : t.description,
        priority: patch.priority ?? t.priority,
        dueDate: patch.dueDate === undefined ? t.dueDate
          : patch.dueDate && isValidISODate(patch.dueDate) ? patch.dueDate : null,
        updatedAt: Date.now(),
      };
      return updated;
    });
    return { tasks: next, result: updated };
  });
}

/**
 * @param {string} id
 * @param {boolean} done
 * @returns {Promise<Task | null>}
 */
export async function setDone(id, done) {
  return mutate((tasks) => {
    /** @type {Task | null} */
    let updated = null;
    const next = tasks.map((t) => {
      if (t.id !== id) return t;
      const now = Date.now();
      updated = {
        ...t,
        status: done ? 'done' : 'open',
        completedAt: done ? now : null,
        updatedAt: now,
      };
      return updated;
    });
    return { tasks: next, result: updated };
  });
}

/** @param {string} id @returns {Promise<Task | null>} */
export async function toggleDone(id) {
  const all = await getTasks();
  const t = all.find((x) => x.id === id);
  if (!t) return null;
  return setDone(id, t.status === 'open');
}

/** @param {string} id @returns {Promise<boolean>} */
export async function deleteTask(id) {
  return mutate((tasks) => {
    const next = tasks.filter((t) => t.id !== id);
    return { tasks: next, result: next.length !== tasks.length };
  });
}

/**
 * The load-bearing action of the evening loop.
 * @param {string[]} ids
 * @param {string} [date]
 * @returns {Promise<number>} how many moved
 */
export async function reschedule(ids, date = tomorrow()) {
  const set = new Set(ids);
  return mutate((tasks) => {
    let moved = 0;
    const next = tasks.map((t) => {
      if (!set.has(t.id) || t.status !== 'open') return t;
      moved++;
      return { ...t, dueDate: date, updatedAt: Date.now() };
    });
    return { tasks: next, result: moved };
  });
}
