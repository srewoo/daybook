# Daybook

A local-first task manager for Chrome (Manifest V3). No account, no server, no
network access. Tasks live in `chrome.storage.local`; settings follow your Chrome
profile through `chrome.storage.sync`.

Built from `PRD.md`, with the visual language of `mockups.html`.

---

## Install (unpacked)

```
1. chrome://extensions
2. Turn on Developer mode
3. Load unpacked → select this directory
```

No build step. The source is ES modules that Chrome loads directly.

## Develop

```bash
npm install        # typescript + @types/chrome, for checking only
npm test           # 102 tests, run under two timezones
npm run typecheck  # tsc --strict over the JSDoc-typed sources
npm run package    # daybook.zip, ready for the Web Store
npm run preview    # renders the four UI surfaces in an ordinary tab
npm run icons      # regenerates icons/*.png from design/make-icons.py
```

`npm run preview` serves the extension with an in-memory `chrome.*` shim and
demo data, so you can iterate on the UI without reloading the extension. The
`dev/` directory is excluded from `npm run package`.

---

## Layout

```
manifest.json
src/lib/           domain — no DOM, no chrome.* beyond storage
  dates.js         local-calendar arithmetic (never UTC)
  schema.js        shapes, validation, migration
  storage.js       the only module that talks to chrome.storage
  tasks.js         CRUD + the derived views the UI renders
  reminders.js     alarm scheduling and delivery
  portability.js   export / import
src/background/    the MV3 service worker
src/ui/            popup · full tab · reminder window · settings
test/              node:test, no browser required
```

Two rules keep this honest: `lib/` never touches the DOM, and `ui/` never
touches `chrome.storage` directly.

---

## What changed from the PRD, and why

The PRD's platform analysis (§5) was right and is implemented as written. Seven
things needed fixing before the product met its own goals.

**1. Serialised writes.** Four surfaces read-modify-write one `tasks` array.
Ticking a checkbox while the evening alarm fires would drop one of the two
changes. All task writes go through `storage.mutate()`, a promise-chain mutex,
and every view re-renders from `storage.onChanged` rather than patching the DOM.

**2. One-shot alarms, not `periodInMinutes: 1440`.** A 24-hour period is 24
hours of elapsed time, not "09:00 tomorrow". Across a DST boundary the brief
starts arriving an hour off and never corrects. Each fire now schedules exactly
one successor, recomputed from the local calendar. Tested against a real DST
transition.

**3. One reminder window.** The alarm path and the startup catch-up path can both
decide a slot is due in the same second, and `lastShown` is written *after* the
window opens — so it cannot prevent a duplicate on its own. The window id is the
interlock; a second reminder reuses and refocuses the existing window.

**4. Migration is wired up.** `schemaVersion` existed in the spec with nothing
reading it. `migrate()` now runs on every load, with an explicit v0 → v1 branch.

**5. Undo is a real control.** F2 says a completed row "stays visible for the
session", but a popup is destroyed on blur, so there is no session. Completed
rows carry an explicit `Undo`, backed by a toast and `⌘Z`.

**6. The popup opens on the week, not the day.** `Today` answers "what now";
it does not answer "is Friday already full", which is the question that decides
whether you say yes to something. The popup gains a `Today · Week · All` switch
and defaults to `Week`: a rolling seven days from today, each a collapsible
band, today open and the rest closed. Rolling rather than Mon–Sun — a calendar
week answers less every day until Sunday, when it answers nothing.

The seven day bands are the one place a band is kept when empty. Everywhere
else an empty band is dropped rather than drawn as a heading over nothing; here
the shape of the week *is* the information, and a week that hides its clear days
stops showing you that Friday is free — only that Friday is gone.

Which bands you opened or closed lives in `uiState` in `storage.local`, holding
overrides only: an absent day means "whatever the view says by default", so a
day never has to be re-collapsed twice and the default can change later without
migrating anything. Keys before today are pruned on every read, or the map would
grow seven entries a week for the life of the profile.

**7. Carry-over is built.** It was open question #2, but `mockups.html` already
shipped `Move to tomorrow` and `Move all to tomorrow`. It is the load-bearing
action of the evening loop.

**Deliberately not done:** the full tab is untouched. It already has `Upcoming`
and a left rail; a week view there is a different question.

**Open questions, resolved:** recurring tasks — out. Carry-over — in. Tags — out.
Snooze — evening only. Times on due dates — out, date-only.

---

## The icon

`design/make-icons.py` is the source of the icon; `icons/*.png` are generated
from it and should never be edited by hand. The mark is a page, ruled at the top
in the one accent the product allows, with three lines of a list — the last cut
short, so it reads as still in progress.

Two rules govern how it rasterises:

- **Positions** come from a 16-unit grid, and every shipped size is an integer
  multiple of it (16/32/48/128 = 1× / 2× / 3× / 8×). At integer scale every edge
  lands on a pixel boundary, so nothing needs anti-aliasing and the 16px toolbar
  icon is exactly as crisp as the 128px one.
- **Weights do not scale linearly.** A 1-unit border is 1px at 16 and 8px at
  128, where it stops reading as a page edge and becomes a heavy frame. Stroke
  weights are therefore set per size, in pixels, in the `WEIGHTS` table — the
  usual optical-sizing trade, and the reason the 128px icon is not just a big
  16px one.

The directions that were considered, and why this one won, are in
`design/` (Main + Variants artboards).

## Deliberate constraints

**Permissions stay at four.** `storage`, `alarms`, `notifications`, `downloads`.
No host permissions, no content scripts. This is why `openApp()` remembers its
own tab id instead of calling `chrome.tabs.query({ url })` — the url filter
requires the `tabs` permission, which installs as *"read your browsing history"*
and would break the store promise that Daybook cannot see any page you visit.

**No `innerHTML` anywhere in the UI.** Every node is built with `textContent`. A
task title is user input, and an imported JSON file is the one path where it
could be attacker-controlled.

**Dates are never parsed as UTC.** `new Date("2026-08-20")` is UTC midnight and
shifts a day backwards west of Greenwich — which would make a task look overdue
the moment you created it. Everything goes through `lib/dates.js`.

---

## Known limitations (inherited from the platform, not bugs)

- **Reminders only fire while Chrome is running.** `chrome.alarms` cannot wake a
  closed browser. Mitigated by catch-up on startup (default on).
- **The reminder window may not come to the front.** If you are focused in
  another app, most operating systems will not let a background app steal focus —
  you get a dock or taskbar bounce instead. macOS is permissive here; Windows 11
  usually just flashes the taskbar. There is no API that overrides this, which is
  why the system notification (default on) runs alongside it.
- **Tasks do not sync across machines.** Deliberate: `chrome.storage.sync` caps at
  100 KB and a year of tasks would exceed it mid-write. Use export/import.

## Not yet done

- **Fonts are not bundled.** The design calls for IBM Plex, and MV3's CSP blocks
  remote font loading, so the files must ship in the package. Drop the woff2
  files into `fonts/` and uncomment the `@font-face` block at the top of
  `src/ui/theme.css`. Until then the stacks fall back to the closest system
  faces, which preserves the typographic contrast but not the exact letterforms.
