# dsh-approval-card

[![npm version](https://img.shields.io/npm/v/dsh-approval-card.svg)](https://www.npmjs.com/package/dsh-approval-card)
[![license](https://img.shields.io/npm/l/dsh-approval-card.svg)](https://github.com/Ystian2k/dsh-approval-card/blob/main/LICENSE)

![Approvals from other sessions, on the right](https://cdn.jsdelivr.net/npm/dsh-approval-card@latest/docs/screenshot.png)

Surface pending **tool approvals, plan reviews and user questions from any session** as a card on
the right side of the DSH web UI — and **answer them in place**, without switching back to the
session that asked.

Unlike reminder-only plugins, the buttons here actually answer the request: they call the official
`pendingInteraction.answer('allowed-once' | 'rejected')`.

**Design note — it does not hijack the approval waterfall.** The plugin only *reads*
`uiSession.sessionStatus` and calls the official `answer()`. It never registers its own
`approval/request` listener, so if it fails to load, throws, or its overlay is torn down by an SPA
route change, the built-in approval card keeps working. Approvals can never be stranded.

- Compatible with `@deepseek-ai/dsh-desktop` `>=0.2.1-rc.3 <0.3.0` — verified on `0.2.1-rc.5`, earlier `0.2.1-rc.*` declared but untested
- Client-side only — the host half (`index.js`) is intentionally near-empty
- Five color themes, seven tunable parameters, named presets, usage stats
- MIT

中文文档见 [README.md](README.md)。

---

## How it works (the important part)

The plugin **does not intercept** the `approval/request` waterfall.

The official `@deepseek-ai/dsh-client-ui-approval` registers every pending approval as a
`PendingApproval` object inside the client-side `uiSession` service's `sessionStatus` snapshot:

```
uiSession.sessionStatus.getSnapshot() → Map<sessionId, { running, pendingInteraction, completionUnread }>
```

`pendingInteraction` already carries `answer('allowed-once' | 'rejected')` — the same method the
official buttons call. This plugin subscribes to that snapshot, renders each pending item as a card
on the right, and calls `answer()` when you click.

Consequently:

- the official approval card still appears; the current session behaves exactly as before;
- if this plugin fails to load, the service name changes, or rendering throws — the only result is
  that the card doesn't appear. **The approval itself is still handled by the official UI**, so it
  can never get stuck.

> Historical note: an early version did `remote.$on('approval/request', ...)` and resolved the
> request itself. A waterfall is "first answer wins", so the official card never received the
> request — and if our overlay failed to render, that approval had **no UI at all**.

## Appearance

Registered into the official `shell.overlay` slot (a full-frame overlay; you choose the position):

```
position: fixed; right: 16px; top: 50%; transform: translateY(-50%)
flex-direction: column; gap: 8px; max-height: 80vh; overflow-y: auto
```

- **Right side, vertically centered**: multiple approvals stack as one card each, and the center of
  the whole stack sits on the viewport's vertical midline.
- Card width defaults to 320px (adjustable). Light theme (off-white background, amber border, solid
  dark "Allow once" button) — the same visual language as the official approval card.
- Contents: `● Waiting for approval` + session name / tool name / reason (up to 3 lines) /
  `Reject` `Allow once`.

### All three kinds of pending items

Branching on `pendingInteraction.kind`, so a snapshot containing a mix of them renders together:

| kind | Card | Submitted payload |
| --- | --- | --- |
| `approval` | waiting for approval / tool / reason / reject·allow once | `answer('allowed-once' \| 'rejected')` |
| `plan-review` | needs an answer / plan body (scrollable) / approve·reject | `{ answers: [{ id, selected: [label] }] }` |
| `question` | needs an answer / question + options (single·multi) + free-text input | same, optionally with `custom` |

Free-text input is assembled by the official rule:

- nothing typed → `{ id, selected: [labels…] }`
- typed + single select → `{ id, selected: [], custom: "…" }`
- typed + multi select → `{ id, selected: [labels…], custom: "…" }`

`plan-review` is not a separate type: it is a `PendingQuestion` whose `kind` is decided by
`planReviewOf(questions)` (single question, single select, `options ≤ 2`, matching
`intent.approve`). `questions[0].detail` holds the plan body.

The question pane is created **once** (`createQuestionPane()` outside render). Creating a new
component function on every render makes React treat it as a changed type, unmount and remount it,
which wipes the `useState` selections every 800ms poll — the symptom is "clicking several times
never selects anything".

### Known limitations

Within a single session the official UI keeps only **one** `pendingInteraction` slot
(`publishPendingInteractions` merges by `sessionId`), so concurrent approvals in the *same* session
show only the most recent one. Multiple *sessions* can show multiple cards simultaneously.

## Scope

- Only tested on **Windows + `@deepseek-ai/dsh-desktop 0.2.1-rc.5`**. `peerDependencies` declares
  `>=0.2.1-rc.3 <0.3.0`; `rc.3` / `rc.4` are untested — if the card does not appear, the built-in
  approval UI still works (the plugin does not take over the waterfall). For a wider version gap,
  check that the official API is unchanged (`uiSession.sessionStatus` and the `shell.overlay` slot).
- This is a browser-side plugin: **if the DSH window is minimized there is no visible card**
  (approvals are not lost — they are still there when you restore the window).
- Same-session concurrency shows only the latest item (see above).

## Why it does not measure the DOM

An early version used `position: fixed` plus `composer.getBoundingClientRect()` to line itself up.
While an approval takes over the composer it measures `0×0` — the official shell *covers* the
default composer rather than unmounting it — so the bar got pinned to a cached value. The official
docs forbid this approach outright:

> Do not read another plugin's DOM, stylesheet, or component source to estimate placement;
> choose a slot that already allocates space.
> — `dsh-agent-preset/skills/cordis-plugin-development/references/ui-plugin.md`

The current implementation simply chooses a slot that already allocates space.

## Installation

### As a user

```bash
cd ~/.dsh/profiles/desktop
npm i dsh-approval-card
```

Then edit `package.json` in the same directory and add it to `dsh.profile.bundles`:

```json
"dsh": {
  "profile": {
    "bundles": ["...", "dsh-approval-card"]
  }
}
```

Fully quit and restart DSH (changing `package.json` requires a restart, not a reload).

Nothing sits on the right side by default — **the card only appears while there is something to
approve or answer**, and disappears once handled. Parameters live under
**Settings → Approval card**.

### As a developer

The four files:

```
package.json          # dsh.client.inject / dsh.bundle.patch
cordis.patch.yml      # id must equal __ModuleLoader__.load({ id }) in client.js
index.js              # host half: empty by default
client.js             # client half: the React component registered into shell.overlay
```

When linking local sources with `link:`, deploy to both locations (md5 must match):

```
~/.dsh/plugins/dsh-approval-card/client.js
~/.dsh/profiles/desktop/node_modules/dsh-approval-card/client.js
```

After changing client code, **Ctrl+R is enough** (the console prints
`[dsh-approval-card] mounted mode-ready build=<version>`). Only changes to `index.js` /
`package.json` require quitting and restarting the app.

### Debugging

By default the plugin writes no files and makes no network requests. To inspect internal state:

1. In the browser console run `localStorage.setItem('dsh-approval-card:debug', '1')` and reload —
   the card then POSTs self-check data to the host;
2. Start DSH with `DSH_APPROVAL_CARD_DEBUG=1`; only then does the host register
   `/dsh-approval-card/report` and append the reports to `~/.dsh/approval-card-debug.log`.

With both switches off, the plugin has no side effects beyond rendering the card.

## Tunable parameters (Settings → Approval card)

![Settings panel](https://cdn.jsdelivr.net/npm/dsh-approval-card@latest/docs/settings.png)

Default values can't cover every screen size, so everything is adjustable:

| Parameter | Default | Range | Effect |
|---|---|---|---|
| Card width | 320px | 240–560 | How wide the card is (right-aligned, grows leftwards) |
| Top padding | 50px | 0–200 | Inner padding at the top of the card |
| Bottom padding | 280px | 0–400 | Gap between the last item and the window bottom when scrolled to the end (keeps clear of floating controls in the bottom-right corner) |
| Max height | 75vh | 40–100 | Beyond this, a scrollbar appears |
| Top fade | 50px | 0–80 | Fade-out at the top edge (only when scrollable) |
| Bottom fade | 50px | 0–80 | Fade-out at the bottom edge |
| Font size | 14px | 10–18 | Body baseline; small labels −1, tiny text −2 |

Each parameter has a draggable slider (takes effect immediately) and a number input (saved on blur
or Enter). Values are stored in `localStorage['dsh-approval-card:settings']`; the component re-reads
them every 800ms, so no reload is needed (the bottom of the section shows
"✓ Saved" / "Unsaved changes").

## Usage stats

The bottom of the settings section shows "Handled by this plugin: allow N · reject M · answer K"
plus the timestamp of the most recent action.

Only actions completed **through this plugin** are counted (clicking a card button, submitting an
answer); handling something via the official card is not counted. Stored in
`localStorage['dsh-approval-card:stats']` with fields `allowed / rejected / answers / lastAt`.

## Color themes

Five themes: amber (default, matching the official approval card), indigo, pine, wisteria, sakura.
Pick one in settings and the card background, border, selected state and primary button all follow.
Stored in the `hue` field.

## Card detail level

Two levels: `full` (session name + tool name + reason) and `compact` (a single line
`session name · tool name`). Stored in the `detail` field, default `full`.

## Parameter presets

The settings section can save the whole parameter set (including theme and detail level) under a
name; click Apply to restore it or Delete to remove it. Stored in
`localStorage['dsh-approval-card:templates']` as `{ name: { ...settings } }`.
"Restore defaults" returns to the `DEFAULTS` in code; "Show current parameters" prints a one-line
JSON string that is easy to copy and back up.
