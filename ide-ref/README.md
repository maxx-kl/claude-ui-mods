# ide-ref

A Claude Code mod that shows the file and lines selected in your JetBrains IDE above the prompt, and inserts them as a reference.

```
[WebStorm]  intelliflow  text-renderer.component.ts:55-62          [Insert ref]
```

- **Insert ref** inserts `[src/app/x.ts:55-62]` at the cursor: relative to the session's folder when the file is inside it, absolute otherwise. Lines only when something is selected.
- In the desktop app, **⌥i then Space** in the prompt (US/ABC layout) does the same. The shortcut doesn't work in the CLI; use **Insert ref** there.
- **WebStorm** (the IDE's name) brings the IDE forward.
- The project name shows unless the session runs in that project's folder (or one inside it).
- Follows every project window of every running JetBrains IDE: the band shows the window you used last.
- `/ide-ref [on|off]` shows or hides the band; no argument toggles. Off also disconnects from the IDE.
- `/ide-ref settings` chooses where ide-ref runs: the desktop app, the CLI, or both (see [Settings](#settings)).

## Requirements

- macOS (window tracking and the IDE button use macOS; elsewhere the band follows selections only)
- A JetBrains IDE with the [Claude Code plugin](https://code.claude.com/docs/en/jetbrains) (tested with 0.1.14-beta, WebStorm 2026.2)
- Node.js 18 or later, found through your login shell
- Claude Code with function hooks (mods); tested with 2.1.286

## Install

```bash
claude plugin marketplace add maxx-kl/claude-ui-mods
```
```bash
claude plugin install ide-ref@claude-ui-mods
```

On first use macOS asks to let Claude control your computer (Accessibility): that lets the band follow the IDE window you switch to. Without it the band shows the latest selection from any window.

## Settings

ide-ref runs in both the desktop app and the CLI. To turn it off in one of them:

- `/ide-ref settings` opens a pane with a checkbox per host.
- `/ide-ref desktop on|off` and `/ide-ref cli on|off` change one directly.

Both write `~/.claude/ide-ref.json`, which you can also edit yourself; a missing file or host counts as on:

```json
{ "desktop": true, "cli": false }
```

A change applies to every open session within a few seconds. Where it's off, ide-ref shows no band, handles no shortcut and doesn't connect to the IDE; `/ide-ref settings` is still there to turn it back on. The CLI setting also covers other non-desktop hosts, such as IDE extensions.

## How it works

The IDE plugin runs a local WebSocket server per project window (`~/.claude/ide/<port>.lock`) and pushes `selection_changed` events to connected clients; the CLI's `/ide` uses the same channel. `bin/ide-bridge.mjs` connects to every window, keeps each one's last selection, picks the IDE's front window, and prints one JSON line per change; `hooks/register.tsx` draws the band from those lines.

## Known limitations

- **The IDE plugin's Claude Code button and shortcut do nothing while any client is connected to it**, ide-ref included: they then only try to focus an existing Claude terminal. Run `/ide-ref off` first, or open the Claude terminal before turning ide-ref on. If you use the IDE's Claude terminal, `/ide-ref cli off` keeps those sessions from connecting at all. If the button stays inert with nothing connected, restart the IDE: an Air session killed without closing its connection can leave the plugin counting it.
- The prompt reports no selection to mods, so **Insert ref** inserts before selected prompt text; ⌥i (desktop app) replaces it.
- VS Code and editors built on it (Cursor, Windsurf, VSCodium) aren't supported, and ide-ref leaves them alone: their Claude Code extension keeps one client per window, so ide-ref would take it from Claude Code running in their terminal.
- The plugin's protocol is undocumented and the mod API is early access; either may change.

## Development

Load it from a checkout with `claude --plugin-dir ./ide-ref`; `claude plugin validate ./ide-ref` checks it. Edits to `hooks/` hot-reload; the bridge restarts itself when `bin/ide-bridge.mjs` changes.
