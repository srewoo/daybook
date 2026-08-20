/**
 * Shared DOM builders.
 *
 * Everything here constructs nodes and sets `.textContent`. No `innerHTML`
 * anywhere in the UI: a task title is user input, and the one place it would
 * ever be attacker-controlled — an imported JSON file from someone else — is
 * exactly the path that must not be able to inject markup.
 */

import { relativeLabel, shortDate, clockTime } from '../lib/dates.js';
import { isOverdue } from '../lib/tasks.js';
import { PRIORITY_LABEL } from '../lib/schema.js';

/** @typedef {import('../lib/schema.js').Task} Task */
/** @typedef {import('../lib/tasks.js').Section} Section */

/**
 * @param {string} tag
 * @param {{ class?: string, text?: string, attrs?: Record<string, string> }} [opts]
 * @param {Node[]} [children]
 * @returns {HTMLElement}
 */
export function el(tag, opts = {}, children = []) {
  const node = document.createElement(tag);
  if (opts.class) node.className = opts.class;
  if (opts.text !== undefined) node.textContent = opts.text;
  for (const [k, v] of Object.entries(opts.attrs ?? {})) node.setAttribute(k, v);
  for (const c of children) node.appendChild(c);
  return node;
}

/**
 * @typedef {object} RowOptions
 * @property {boolean} [showDescription]  render the description inline for every row
 * @property {Set<string>} [expanded]      ids whose description is expanded (tap to expand)
 * @property {boolean} [interactive]      checkbox + click-to-select
 * @property {boolean} [selected]
 * @property {'date' | 'priority' | 'both'} [meta]
 * @property {(task: Task) => void} [onToggle]
 * @property {(task: Task) => void} [onSelect]
 * @property {(task: Task) => void} [onUndo]
 * @property {string} [ref] today, for overdue computation
 */

/**
 * One task row: the checkbox, the title, the meta line, and the priority mark
 * that the ::before pseudo-element draws in the gutter.
 *
 * @param {Task} task
 * @param {RowOptions} [opts]
 * @returns {HTMLElement}
 */
export function taskRow(task, opts = {}) {
  const { interactive = true, meta = 'date', showDescription = false, ref } = opts;
  const late = isOverdue(task, ref);
  const open = showDescription || (opts.expanded?.has(task.id) ?? false);
  // The expand marker is only honest where the row actually expands — the
  // reminder windows render read-only rows and must not imply otherwise.
  const hasDesc = task.description.length > 0 && interactive && !!opts.onSelect && !showDescription;

  const row = el('div', {
    class: [
      'row',
      `p-${task.priority}`,
      task.status === 'done' ? 'is-done' : '',
      opts.selected ? 'sel' : '',
      hasDesc ? 'has-desc' : '',
      open && hasDesc ? 'is-open' : '',
    ].filter(Boolean).join(' '),
    attrs: { 'data-id': task.id },
  });

  if (interactive) {
    const box = el('button', {
      class: 'box',
      attrs: {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(task.status === 'done'),
        'aria-label': task.status === 'done' ? `Reopen ${task.title}` : `Complete ${task.title}`,
      },
    });
    box.addEventListener('click', (e) => {
      e.stopPropagation();
      opts.onToggle?.(task);
    });
    row.appendChild(box);
  } else {
    row.style.cursor = 'default';
  }

  // The title block is its own control when it does something, so the checkbox
  // is never nested inside a button — one action, one focusable element.
  const main = opts.onSelect && interactive
    ? el('button', { class: 't-main t-open', attrs: { type: 'button' } })
    : el('div', { class: 't-main' });

  main.appendChild(el('div', { class: 't-title', text: task.title }));
  main.appendChild(metaLine(task, meta, late, ref));
  if (open && task.description) {
    main.appendChild(el('p', { class: 't-desc', text: task.description }));
  }
  if (opts.onSelect && interactive) {
    if (hasDesc) main.setAttribute('aria-expanded', String(open));
    main.addEventListener('click', () => opts.onSelect?.(task));
  }
  row.appendChild(main);

  // Undo is an explicit control, not a hover secret. A popup is destroyed the
  // moment it loses focus, so "it stays struck through for the session" is not
  // a recovery path a user can rely on.
  if (interactive && task.status === 'done' && opts.onUndo) {
    const undo = el('button', { class: 'row-act', text: 'Undo', attrs: { type: 'button' } });
    undo.addEventListener('click', (e) => { e.stopPropagation(); opts.onUndo?.(task); });
    row.appendChild(undo);
  }

  return row;
}

/**
 * @param {Task} task
 * @param {'date' | 'priority' | 'both'} mode
 * @param {boolean} late
 * @param {string} [ref]
 * @returns {HTMLElement}
 */
function metaLine(task, mode, late, ref) {
  const line = el('div', { class: 't-meta' });
  /** @param {string} text @param {boolean} [flag] */
  const part = (text, flag = false) => line.appendChild(el('span', { class: flag ? 'late' : '', text }));
  /** */
  const dot = () => line.appendChild(el('span', { text: '·' }));

  if (task.status === 'done' && task.completedAt) {
    part(`Done ${clockTime(task.completedAt)}`);
    return line;
  }

  if (mode === 'date' || mode === 'both') {
    if (task.dueDate) {
      part(relativeLabel(task.dueDate, ref), late);
      if (late) { dot(); part(shortDate(task.dueDate)); }
    } else {
      part('No date');
    }
  }
  if (mode === 'priority' || mode === 'both') {
    if (line.childNodes.length) dot();
    part(PRIORITY_LABEL[task.priority]);
  }
  return line;
}

/**
 * Render labelled bands down a spine into `host`.
 *
 * A section without a `key` renders exactly as it always has — a plain heading
 * over its rows. A collapsible one renders the heading as a disclosure button
 * and omits the rows from the DOM entirely when closed, so a closed day costs
 * nothing to keep on screen.
 *
 * @param {HTMLElement} host
 * @param {Section[]} sections
 * @param {RowOptions} [rowOpts]
 * @param {{ isOpen?: (section: Section) => boolean, onBandToggle?: (key: string) => void }} [bands]
 * @returns {void}
 */
export function renderSections(host, sections, rowOpts = {}, bands = {}) {
  host.replaceChildren();
  for (const section of sections) {
    const collapsible = Boolean(section.collapsible && section.key);
    const open = !collapsible || (bands.isOpen?.(section) ?? section.defaultOpen ?? true);

    host.appendChild(collapsible
      ? bandButton(section, open, () => bands.onBandToggle?.(/** @type {string} */ (section.key)))
      : el('div', { class: section.flagged ? 'band flagged' : 'band', text: section.label }));

    if (!open) continue;
    const spine = el('div', { class: 'spine' });
    for (const task of section.tasks) spine.appendChild(taskRow(task, rowOpts));
    host.appendChild(spine);
  }
}

/**
 * A band heading that is also a disclosure control.
 *
 * The count is drawn for closed bands only. Open ones already show their rows,
 * and a number repeating what is directly beneath it is noise; an em dash marks
 * a day that is genuinely clear, which is the thing worth seeing at a glance.
 *
 * @param {Section} section
 * @param {boolean} open
 * @param {() => void} onToggle
 * @returns {HTMLElement}
 */
function bandButton(section, open, onToggle) {
  const btn = el('button', {
    class: section.flagged ? 'band band-toggle flagged' : 'band band-toggle',
    attrs: { type: 'button', 'aria-expanded': String(open) },
  }, [
    el('span', { class: 'caret', attrs: { 'aria-hidden': 'true' } }),
    el('span', { class: 'band-label', text: section.label }),
  ]);
  if (!open) {
    btn.appendChild(el('span', {
      class: section.tasks.length ? 'band-count' : 'band-count clear',
      text: section.tasks.length ? String(section.tasks.length) : '—',
    }));
  }
  btn.addEventListener('click', onToggle);
  return btn;
}

/**
 * @param {HTMLElement} host
 * @param {string} message
 * @param {{ label: string, onClick: () => void } | null} [action]
 * @returns {void}
 */
export function renderEmpty(host, message, action = null) {
  const box = el('div', { class: 'empty' }, [el('p', { text: message })]);
  if (action) {
    const btn = el('button', { class: 'btn primary', text: action.label, attrs: { type: 'button' } });
    btn.addEventListener('click', action.onClick);
    box.appendChild(btn);
  }
  host.replaceChildren(box);
}

/**
 * Transient confirmation with an optional undo. Replaces any toast already up.
 * @param {string} message
 * @param {{ label: string, onClick: () => void } | null} [action]
 * @param {number} [ms]
 * @returns {void}
 */
export function toast(message, action = null, ms = 6000) {
  document.querySelector('.toast')?.remove();
  const node = el('div', { class: 'toast', attrs: { role: 'status', 'aria-live': 'polite' } },
    [el('span', { text: message })]);
  if (action) {
    const btn = el('button', { text: action.label, attrs: { type: 'button' } });
    btn.addEventListener('click', () => { node.remove(); action.onClick(); });
    node.appendChild(btn);
  }
  document.body.appendChild(node);
  setTimeout(() => node.remove(), ms);
}

/**
 * The three-mark priority picker. The control teaches the notation used in the
 * list, which is the whole reason it is a mark and not a dropdown.
 *
 * @param {import('../lib/schema.js').Priority} value
 * @param {(p: import('../lib/schema.js').Priority) => void} onChange
 * @returns {{ node: HTMLElement, set: (p: import('../lib/schema.js').Priority) => void }}
 */
export function priorityPicker(value, onChange) {
  const node = el('div', { class: 'pri-set', attrs: { role: 'group', 'aria-label': 'Priority' } });
  /** @type {Record<string, HTMLElement>} */
  const buttons = {};

  /** @type {[import('../lib/schema.js').Priority, string, string][]} */
  const defs = [['high', 'h', 'High'], ['medium', 'm', 'Med'], ['low', 'l', 'Low']];

  let current = value;
  const set = (/** @type {import('../lib/schema.js').Priority} */ p) => {
    current = p;
    for (const [key, btn] of Object.entries(buttons)) btn.setAttribute('aria-pressed', String(key === p));
  };

  for (const [p, cls, label] of defs) {
    const btn = el('button', { class: `pri ${cls}`, attrs: { type: 'button', 'aria-pressed': 'false' } },
      [el('i'), document.createTextNode(label)]);
    btn.addEventListener('click', () => { set(p); onChange(p); });
    buttons[p] = btn;
    node.appendChild(btn);
  }
  set(current);
  return { node, set };
}

/** @param {string} text @returns {HTMLElement} */
export const textNode = (text) => el('span', { text });
