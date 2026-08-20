/**
 * The right-hand detail pane of the full tab.
 *
 * Split out of app.js so the list controller stays focused on view state; this
 * module only knows how to draw one task and which callbacks to fire.
 */

import { today, toISODate, shortDate, relativeLabel, clockTime } from '../lib/dates.js';
import { isOverdue } from '../lib/tasks.js';
import { PRIORITY_LABEL } from '../lib/schema.js';
import { el } from './components.js';

/** @typedef {import('../lib/schema.js').Task} Task */

/**
 * @typedef {object} DetailActions
 * @property {(task: Task) => void} onToggle
 * @property {(task: Task) => void} onMoveToTomorrow
 * @property {(task: Task) => void} onEdit
 * @property {(task: Task) => void} onDelete
 */

/**
 * @param {HTMLElement} side
 * @param {Task | null} task
 * @param {DetailActions} actions
 * @returns {void}
 */
export function renderDetail(side, task, actions) {
  if (!task) {
    side.replaceChildren(
      el('div', { class: 'side-label', text: 'Selected' }),
      el('p', { class: 'side-empty', text: 'Pick a task to see the detail.' }),
    );
    return;
  }

  const late = isOverdue(task, today());
  const dueText = task.dueDate
    ? (late ? `${shortDate(task.dueDate)} — ${relativeLabel(task.dueDate)}` : shortDate(task.dueDate))
    : 'No date';

  const attrs = el('dl', { class: 'attrs' });
  /** @param {string} k @param {Node | string} v @param {boolean} [flag] */
  const attr = (k, v, flag = false) => {
    const dd = el('dd', { class: flag ? 'late' : '' });
    dd.append(v);
    attrs.appendChild(el('div', { class: 'attr' }, [el('dt', { text: k }), dd]));
  };

  const tick = el('span', { class: 'tick' });
  tick.style.width = task.priority === 'high' ? '5px' : task.priority === 'medium' ? '3px' : '1px';
  const priCell = el('span');
  priCell.append(tick, PRIORITY_LABEL[task.priority]);

  attr('Priority', priCell);
  attr('Due', dueText, late);
  attr('Status', task.status === 'done'
    ? `Done ${task.completedAt ? clockTime(task.completedAt) : ''}`.trim()
    : 'Open');
  attr('Created', shortDate(toISODate(new Date(task.createdAt))));

  side.replaceChildren(
    el('div', { class: 'side-label', text: 'Selected' }),
    el('h2', { class: 'side-title', text: task.title }),
    attrs,
  );
  if (task.description) side.appendChild(el('p', { class: 'side-desc', text: task.description }));

  const foot = el('div', { class: 'side-foot' });
  /** @param {string} label @param {string} cls @param {() => void} fn */
  const act = (label, cls, fn) => {
    const b = el('button', { class: `btn ${cls}`, text: label, attrs: { type: 'button' } });
    b.addEventListener('click', fn);
    foot.appendChild(b);
  };

  act(task.status === 'done' ? 'Reopen' : 'Mark done', 'primary', () => actions.onToggle(task));
  if (task.status === 'open') act('Move to tomorrow', 'solid', () => actions.onMoveToTomorrow(task));
  act('Edit', 'solid', () => actions.onEdit(task));
  act('Delete', 'warn', () => actions.onDelete(task));
  side.appendChild(foot);
}
