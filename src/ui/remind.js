/**
 * The reminder window — the surface that makes G2 and G3 real.
 *
 * It renders read-only rows on purpose. The morning brief is a briefing, not a
 * work surface; the only mutations offered are the two that belong to the loop
 * itself (carry over, close the day), and anything else routes to the full list.
 */

import { getTasks, reschedule, isOverdue } from '../lib/tasks.js';
import { buildPayload, snooze } from '../lib/reminders.js';
import { today, stampDate, tomorrow } from '../lib/dates.js';
import { renderSections, toast, el } from './components.js';

/** @typedef {import('../lib/schema.js').Task} Task */
/** @typedef {'morning' | 'evening'} Slot */

const $ = /** @type {<T extends HTMLElement>(id: string) => T} */ (
  (id) => /** @type {any} */ (document.getElementById(id))
);

const slot = /** @type {Slot} */ (
  new URLSearchParams(location.search).get('slot') === 'evening' ? 'evening' : 'morning'
);

async function boot() {
  const tasks = await getTasks();
  const payload = await buildPayload(slot, tasks);
  const ref = today();

  if (slot === 'evening') $('shell').classList.add('evening');

  $('eyebrow').textContent = slot === 'morning'
    ? `Morning · ${stampDate(ref)}`
    : `End of day · ${stampDate(ref)}`;
  if (slot === 'evening') $('eyebrow').classList.add('flagged');

  $('headline').textContent = headline(payload);
  renderSub(payload);

  if (payload.empty) {
    $('body').replaceChildren(el('div', {
      class: 'allclear',
      text: `You closed ${payload.closedToday} today and nothing rolled over.`,
    }));
  } else {
    renderSections($('body'), [
      ...(payload.overdueCount
        ? [{ label: 'Carried over', flagged: true, tasks: payload.tasks.filter((t) => isOverdue(t, ref)) }]
        : []),
      ...(() => {
        const dueToday = payload.tasks.filter((t) => !isOverdue(t, ref));
        return dueToday.length ? [{ label: 'Today', flagged: false, tasks: dueToday }] : [];
      })(),
    ], { interactive: false, meta: 'date', ref });
  }

  renderFoot(payload);
}

/**
 * @param {import('../lib/reminders.js').ReminderPayload} p
 * @returns {string}
 */
function headline(p) {
  const n = p.tasks.length;
  if (p.slot === 'morning') {
    return n === 1 ? 'One thing due today.' : `${count(n)} things due today.`;
  }
  if (p.empty) return 'Nothing left open.';
  return n === 1 ? 'One still open.' : `${count(n)} still open.`;
}

/** @param {number} n @returns {string} */
function count(n) {
  const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
  return words[n] ?? String(n);
}

/** @param {import('../lib/reminders.js').ReminderPayload} p */
function renderSub(p) {
  const sub = $('sub');
  sub.replaceChildren();

  if (p.slot === 'morning') {
    if (!p.overdueCount) { sub.textContent = 'Nothing carried over.'; return; }
    sub.append(
      `${count(p.overdueCount)} carried over — `,
      el('span', { class: 'late', text: p.overdueCount === 1 ? 'late.' : 'all late.' }),
    );
    return;
  }
  sub.textContent = p.closedToday === 1 ? 'You closed 1 today.' : `You closed ${p.closedToday} today.`;
}

/** @param {import('../lib/reminders.js').ReminderPayload} p */
function renderFoot(p) {
  const foot = $('foot');
  foot.replaceChildren();

  /** @param {string} label @param {string} cls @param {() => void} fn */
  const act = (label, cls, fn) => {
    const b = el('button', { class: `btn ${cls}`, text: label, attrs: { type: 'button' } });
    b.addEventListener('click', fn);
    foot.appendChild(b);
    return b;
  };

  if (!p.empty) {
    // The single most-used action in the evening loop, per the PRD's own
    // recommendation on carry-over. Offered in the morning too, but secondary.
    if (p.slot === 'evening') {
      act('Move all to tomorrow', 'primary', () => void moveAll(p.tasks));
      act('Open full list', 'solid', openApp);
    } else {
      act('Open full list', 'primary', openApp);
      if (p.overdueCount) {
        act('Carry over the late ones', 'solid',
          () => void moveAll(p.tasks.filter((t) => isOverdue(t, today()))));
      }
    }
  } else {
    foot.appendChild(el('div', { class: 'spacer' }));
  }

  foot.appendChild(el('div', { class: 'spacer' }));
  if (p.slot === 'evening' && !p.empty) act('Snooze 1h', '', () => void doSnooze());
  act('Dismiss', p.empty ? 'primary' : '', () => window.close());
}

/** @param {Task[]} tasks */
async function moveAll(tasks) {
  const ids = tasks.filter((t) => t.status === 'open').map((t) => t.id);
  if (!ids.length) return;

  const before = new Map(tasks.map((t) => [t.id, t.dueDate]));
  const moved = await reschedule(ids, tomorrow());

  toast(`${moved} moved to tomorrow.`, {
    label: 'Undo',
    onClick: () => void Promise.all(
      [...before].map(([id, due]) => (due ? reschedule([id], due) : Promise.resolve(0))),
    ),
  });
  setTimeout(() => window.close(), 1800);
}

async function doSnooze() {
  await snooze(60);
  window.close();
}

function openApp() {
  void chrome.runtime.sendMessage({ type: 'open-app' }).then(() => window.close());
}

void boot();
