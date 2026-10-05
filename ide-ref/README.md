# ide-ref

A Claude Code mod that shows the file and lines selected in your JetBrains IDE above the prompt, and inserts them as a reference.

```
[WebStorm]  intelliflow  text-renderer.component.ts:55-62          [Insert ref]
```

- **Insert ref** inserts `[src/app/x.ts:55-62]` at the cursor: relative to the session's folder when the file is inside it, absolute otherwise. Lines only when something is selected.
- In the desktop app, **⌥i then Space** in the prompt (US/ABC layout) does the same. The shortcut doesn't work in the CLI; use **Insert ref** there.
- **WebStorm** (the IDE's name) brings the IDE forward.
- In the desktop app, the menu (**⌄**) next to it lists the open editor tabs of every connected IDE window, by IDE, project and file: `WS | claude-mods | ide-bridge.mjs`, with ✓ on the file the band shows. IDEs are abbreviated (WS WebStorm, IJ IntelliJ IDEA, PC PyCharm, PS PhpStorm, GL GoLand, RM RubyMine, RR RustRover, CL CLion, RD Rider, DG DataGrip, DS DataSpell, AS Android Studio, AQ Aqua; others by name), and a file name two tabs share shows its path in the project. Picking one switches that window to the tab and brings the window to the front. The list follows tabs you open and close within a few seconds. The CLI doesn't show it: the terminal draws the open list inline, a few rows at a time. Nor does Windows, where the menu has no way to reach ide-ref's bridge.
- The project name shows unless the session runs in that project's folder (or one inside it).
- Follows every project window of every running JetBrains IDE: the band shows the window you used last.
- Before anything is selected, the band says which IDE is connected and waits: `[WebStorm]  2 windows connected · click into an editor to reference it`, or names the window's project when ide-ref knows which one is in front. The plugin sends nothing until the caret moves, so a session that just opened, or an IDE that just started, waits for a click in an editor. With no JetBrains IDE connected there's no band.
- `/ide-ref [on|off]` shows or hides the band; no argument toggles. Off also disconnects from the IDE.
- `/ide-ref status` says why the band isn't showing: whether ide-ref is on here, the Node.js it runs on, and each IDE window it's connected to, or why none is (no JetBrains IDE with the plugin running, only VS Code-based editors, a connection refused).
- `/ide-ref settings` chooses where ide-ref runs: the desktop app, the CLI, IDE terminals (see [Settings](#settings)).

## Requirements

- macOS (window tracking and the IDE button use macOS; elsewhere the band follows selections only)
- A JetBrains IDE with the [Claude Code plugin](https://code.claude.com/docs/en/jetbrains) (tested with 0.1.14-beta, WebStorm 2026.2)
- Node.js 18 or later. ide-ref looks on the session's `PATH`, then asks your shell (`$SHELL -lc`, then `-ilc` so nvm, fnm or Volta set up in `.zshrc` count), then tries `~/.volta/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, the newest nvm version, fnm's default alias, and asdf and mise shims. It takes the first 18+ it finds (an older one only if that's all there is). Without Node.js the status line says so, and ide-ref looks again every 30 seconds.
- Claude Code with function hooks (mods); tested with 2.1.286

## Install

```bash
claude plugin marketplace add maxx-kl/claude-ui-mods
```
```bash
claude plugin install ide-ref@claude-ui-mods
```

## Permissions (macOS)

To follow the IDE window you switch to, ide-ref asks System Events for the IDE's front window title, and to bring a window picked from the tab menu to the front, it asks System Events to raise it. macOS checks two permissions for that, both given to the app that runs Claude Code:

| Where you run Claude Code | The app to allow |
| --- | --- |
| Desktop app | Claude |
| CLI | your terminal app: Terminal, iTerm, Ghostty…, or the JetBrains IDE when you turn ide-ref on in its own terminal |

- **Automation**: System Settings > Privacy & Security > Automation > *that app* > System Events.
- **Accessibility**: System Settings > Privacy & Security > Accessibility > *that app*.

macOS asks for each on first use. While one is missing, the status line names the setting and the app (in the CLI, the terminal when it can tell which), and ide-ref checks again every 30 seconds; the hint goes away once it works. Without them the band shows the latest selection from any window, and the tab menu still switches the tab but brings the IDE forward on its last used window instead.

## Settings

ide-ref runs in the desktop app and the CLI, and not in IDE terminals: Claude Code there is already connected to its IDE, and ide-ref would only add a second client (see [Known limitations](#known-limitations)). To change where it runs:

- `/ide-ref settings` opens a pane with a checkbox per host.
- `/ide-ref desktop on|off`, `/ide-ref cli on|off` and `/ide-ref ide on|off` change one directly.

Each writes `~/.claude/ide-ref.json`, which you can also edit yourself; a missing file or host takes its default (`desktop` and `cli` on, `ideTerminal` off):

```json
{ "desktop": true, "cli": false, "ideTerminal": false }
```

A change applies to every open session within a few seconds. Where it's off, ide-ref shows no band, handles no shortcut and doesn't connect to the IDE; `/ide-ref settings` is still there to turn it back on.

- **IDE terminal** is a session in a JetBrains IDE's terminal (`TERMINAL_EMULATOR=JetBrains-JediTerm`), one the JetBrains plugin's button opened (`CLAUDE_CODE_SSE_PORT`), one in a VS Code-based editor's terminal (`TERM_PROGRAM=vscode`), or the VS Code extension. A desktop app session always counts as the desktop app.
- **CLI** is any other session that isn't the desktop app.

Whatever the settings, ide-ref doesn't connect where nothing shows the session: `claude -p` runs and Agent SDK hosts (agents). A desktop session connects once a window shows it, so sessions left in the background don't hold a connection.

## How it works

The IDE plugin runs a local WebSocket server per project window (`~/.claude/ide/<port>.lock`) and pushes `selection_changed` events to connected clients; the CLI's `/ide` uses the same channel. `bin/ide-bridge.mjs` connects to every window, keeps each one's last selection, picks the IDE's front window, and prints one JSON line per change, plus a line describing its connections whenever they change, each window's open tabs included (the plugin's `get_all_opened_file_paths`, asked every few seconds and after each selection or window title change); `hooks/register.tsx` draws the band from those lines and answers `/ide-ref status` from the last one. A pick from the tab menu goes back to the bridge over a Unix socket in a private temp folder; the bridge asks the window's plugin to open the file (`openFile`) and raises the window.

The status line stays quiet when no IDE is running: that's usually just the IDE being closed. It speaks up only when every IDE window found has refused the connection for 10 seconds.

## Known limitations

- **The IDE plugin's Claude Code button and shortcut do nothing while any client is connected to it**, ide-ref included: they then only try to focus an existing Claude terminal. Run `/ide-ref off` first, or open the Claude terminal before turning ide-ref on. IDE terminal sessions don't connect unless you turn them on in [Settings](#settings). If the button stays inert with nothing connected, restart the IDE: an Air session killed without closing its connection can leave the plugin counting it.
- The IDE plugin has no way to ask for the current selection, only events when it changes: a session waits for the next click in an editor (or, on macOS with the permissions above, reads the file from the window title, without lines).
- The prompt reports no selection to mods, so **Insert ref** inserts before selected prompt text; ⌥i (desktop app) replaces it.
- VS Code and editors built on it (Cursor, Windsurf, VSCodium) aren't supported, and ide-ref leaves them alone: their Claude Code extension keeps one client per window, so ide-ref would take it from Claude Code running in their terminal.
- The desktop app draws the tab menu's list at most 320px wide and cuts longer entries short with "…"; mods can't widen it.
- The band above the prompt is one area for all mods. ide-ref draws its row below whatever the mods after it draw there, but a mod before it that draws its own band without including the others' still hides ide-ref's row.
- The plugin's protocol is undocumented and the mod API is early access; either may change.

## Development

Load it from a checkout with `claude --plugin-dir ./ide-ref`; `claude plugin validate ./ide-ref` checks it. Edits to `hooks/` hot-reload; the bridge restarts itself when `bin/ide-bridge.mjs` changes, and the band keeps its last selection across the restart.
