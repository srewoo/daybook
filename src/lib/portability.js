/**
 * Export and import.
 *
 * With no server and no task sync, this file *is* the cross-device story and
 * the backup story. It gets a versioned envelope rather than a bare array so a
 * future schema change has somewhere to branch, and every imported record goes
 * through the same coercion as anything else that crosses a trust boundary.
 */

import { getTasks, replaceTasks, mutate } from './storage.js';
import { coerceTaskList, SCHEMA_VERSION } from './schema.js';
import { toISODate } from './dates.js';

/** @typedef {import('./schema.js').Task} Task */

const FORMAT = 'daybook.tasks';

/**
 * @typedef {object} Envelope
 * @property {string} format
 * @property {number} schemaVersion
 * @property {string} exportedAt
 * @property {Task[]} tasks
 */

/**
 * Write a timestamped .json through chrome.downloads.
 * @returns {Promise<{ filename: string, count: number }>}
 */
export async function exportTasks() {
  const tasks = await getTasks();
  /** @type {Envelope} */
  const envelope = {
    format: FORMAT,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    tasks,
  };

  const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const filename = `daybook-${toISODate()}.json`;

  try {
    await chrome.downloads.download({ url, filename, saveAs: true });
  } finally {
    // Chrome copies the blob into the download before this resolves; revoking
    // immediately would truncate a large file, so give it a beat.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  return { filename, count: tasks.length };
}

/**
 * @typedef {object} ParsedImport
 * @property {Task[]} tasks
 * @property {number} dropped      records with no usable title
 * @property {number} duplicates   repeated ids within the file
 * @property {boolean} recognised  carried the Daybook envelope
 */

/**
 * Parse and validate an import file. Never throws on bad *content* — only on
 * input that is not JSON at all, which is the one case worth reporting verbatim.
 *
 * @param {string} text
 * @returns {ParsedImport}
 */
export function parseImport(text) {
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That file isn't valid JSON.");
  }

  const isEnvelope =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) &&
    /** @type {Record<string, unknown>} */ (raw)['format'] === FORMAT;

  // A bare array is accepted too: it is what a user gets from a hand-rolled
  // script, and refusing it would be pedantry rather than safety.
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null
      ? /** @type {Record<string, unknown>} */ (raw)['tasks']
      : null;

  const { tasks, dropped, duplicates } = coerceTaskList(list);
  if (!tasks.length && !dropped) throw new Error("That file has no tasks in it.");

  return { tasks, dropped, duplicates, recognised: isEnvelope };
}

/**
 * Merge: existing ids win, so re-importing a backup can never overwrite work
 * done since the export.
 * @param {Task[]} incoming
 * @returns {Promise<{ added: number, skipped: number }>}
 */
export async function mergeTasks(incoming) {
  return mutate((current) => {
    const have = new Set(current.map((t) => t.id));
    const add = incoming.filter((t) => !have.has(t.id));
    return {
      tasks: [...current, ...add],
      result: { added: add.length, skipped: incoming.length - add.length },
    };
  });
}

/**
 * @param {Task[]} incoming
 * @returns {Promise<{ added: number, removed: number }>}
 */
export async function replaceAll(incoming) {
  const before = (await getTasks()).length;
  await replaceTasks(incoming);
  return { added: incoming.length, removed: before };
}

/** @returns {Promise<number>} how many were deleted */
export async function deleteEverything() {
  const before = (await getTasks()).length;
  await replaceTasks([]);
  return before;
}
