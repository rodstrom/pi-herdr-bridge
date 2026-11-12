# pi-herdr-bridge

User-owned [pi](https://pi.dev) ↔ [herdr](https://herdr.dev) glue, installed as a
pi extension next to herdr's own managed `herdr-agent-state.ts` integration
(do not edit that one — herdr overwrites it on updates).

## What it does

1. **Blocked state** — while pi waits on a blocking UI prompt (e.g. the
   pi-permission-system "Permission Required" dialog), tells herdr the pane
   is blocked. Uses pi core events only (`ui_prompt_start` / `ui_prompt_end`)
   and the `herdr:blocked` event consumed by `herdr-agent-state.ts`.
2. **Compacting label** — while pi is compacting, shows a display-only
   `compacting` state label in the herdr sidebar (`pane report-metadata`),
   cleared when compaction ends or fails. The semantic state is untouched:
   the managed `herdr:pi` integration has exclusive lifecycle authority over
   pi panes (the bridge holds that authority in a pi-bolt pane whose built-in
   reporter is disabled, see item 5), so metadata is the only sanctioned channel.
3. **Auto-naming + name sync** — the pane label is the source of truth; a
   10s loop reconciles the herdr agent name with it (derives a short label
   from the cwd + workspace/pane numbers when both are unnamed).
4. **Terminal title** — strips pi's `π - ` / `Pi-Bolt - ` prefix from the OSC title written to the terminal (stdout write filter), and re-asserts `"<name> - <cwd>"` when a session is renamed programmatically (`session_info_changed`) or on session start — pi only repaints the title on core-initiated renames, so auto-generated session names otherwise never appear in it.

5. **Session identity + lifecycle** — herdr records a pane's agent session (`pane.agent_session`, what session-backed UIs read) **only** from a report under its reserved pi source/agent pair (`herdr:pi` / `pi`), and pane state follows whichever reporter last held authority. pi-bolt's built-in reporter writes state *and* a session path under `pi-bolt`, and herdr honours that reporter over any report naming a different agent (measured: our anchored reports with strictly newer seq are refused), so the pane shows `pi-bolt` and session-backed UIs lose the session. The bridge therefore reports the official pair itself, and it only wins once that built-in reporter is switched off: `"extensions": ["-builtin:herdr"]` in `~/.pi/agent/settings.json` — Pi-Bolt's own documented switch, and the global file is the right place, since a project `.pi/settings.json` needs `--approve` or pi-bolt waits at a trust prompt. It records the session file on session start/first turn, and `working` / `idle` / `blocked` from pi's own events, all on one seq counter of its own. Both must travel together: herdr keeps a single strictly-increasing seq per source (`accept_hook_report` in its `src/terminal/state.rs`) and drops anything not newer, so a lone session report used to steal pi authority and leave the pane stuck at idle. When herdr's pi integration *is* loaded (stock pi), the bridge sees its `herdr:pi` socket requests and stays out of that stream. Restore argv is a bare `pi` (herdr validates it as a command name and types it into the pane's shell), so your own PATH and aliases decide what restarts after a herdr restart.

## Install

pi install git:github.com/rodstrom/pi-herdr-bridge

pi list shows configured packages. After pushing changes, run
pi update --extensions to reconcile the checkout, then reload your pi
session. pi remove git:github.com/rodstrom/pi-herdr-bridge uninstalls.

Important: in ~/.pi/agent/settings.json, this package must be listed BEFORE the BetterCompaction package in the "packages" array. Pi runs session_before_compact handlers sequentially in load order, and BetterCompaction performs its entire LLM summarization inside its handler; if it loads first, the compacting label is only set in the milliseconds before compaction finishes.

## Requirements

- Runs only inside herdr (`HERDR_ENV=1` + `HERDR_PANE_ID` set); no-ops elsewhere.
- `herdr` CLI on `PATH` (or `HERDR_BIN_PATH` set).
- The official herdr pi integration installed (`herdr integration install pi`).

All herdr calls are fire-and-forget with a 3s timeout; failures never affect
the pi session.
