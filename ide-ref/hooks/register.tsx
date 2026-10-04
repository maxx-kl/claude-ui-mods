import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { IdeRef } from '../types'

const current = atom({ plugin: 'ide-ref', key: 'current' } as const, null)
const isHidden = atom({ plugin: 'ide-ref', key: 'isHidden' } as const, false)
// The settings file turns this session's host off.
const isHostOff = atom({ plugin: 'ide-ref', key: 'isHostOff' } as const, false)

const COMMAND = 'ide-ref'
const SETTINGS_PANE = 'ide-ref-settings'
const HOSTS = [
  { field: 'desktop', label: 'Desktop app' },
  { field: 'cli', label: 'CLI' },
] as const
type Host = (typeof HOSTS)[number]['field']
const RESTART_MS = 3000
// "on" or "off", shared by every session and its bridge, which leaves the IDE
// on "off". The Claude Code plugin's button and shortcut open a Claude
// terminal only while no client at all is connected to it; otherwise they try
// to focus one, and do nothing.
const STATE_FILE = '.claude/ide-ref.state'
// Where ide-ref runs, { "desktop": bool, "cli": bool }, shared the same way:
// a bridge leaves the IDE when its host is turned off. Not userConfig: a mod
// cannot change its own options from a session (no /config rows reach it).
const SETTINGS_FILE = '.claude/ide-ref.json'
// Option+I: the desktop app keeps Cmd/Ctrl chords that type nothing, so only
// typed text reaches prompt.edit. On the US and ABC layouts Option+I is the
// circumflex dead key ('ˆ', U+02C6, committed by the next key); other layouts
// type something else there and keep their own Option+I.
const TRIGGER = 'ˆ'
// The desktop composer finishes the dead key after our answer and drops the
// trailing space; check the box again this long after.
const SETTLE_MS = 80

type BridgeLine = Partial<IdeRef> & { file?: string | null; status?: string | null }

const wait = ($: EngineInterface, ms: number) => new Promise<void>(resolve => $.clock.after(ms, resolve))

const stateFile = async ($: EngineInterface) => `${await $.env.get('HOME')}/${STATE_FILE}`

const isOff = async ($: EngineInterface) => {
  try {
    return (await $.fs.read(await stateFile($))).trim() === 'off'
  } catch {
    return false
  }
}

// Brings this session's band in line with the shared state.
const syncHidden = async ($: EngineInterface) => {
  const off = await isOff($)
  if (off !== (await read($, isHidden))) await update($, isHidden, () => off)
  return off
}

const setHidden = async ($: EngineInterface, hide: boolean) => {
  await $.fs.write(await stateFile($), hide ? 'off' : 'on')
  await update($, isHidden, () => hide)
}

// The desktop app starts its sessions with this entrypoint; the CLI, IDE
// extensions and SDK hosts use others, and count as the CLI.
const hostOf = async ($: EngineInterface): Promise<Host> =>
  (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop' ? 'desktop' : 'cli'

const labelOf = (host: Host) => HOSTS.find(one => one.field === host)?.label ?? host

const settingsFile = async ($: EngineInterface) => `${await $.env.get('HOME')}/${SETTINGS_FILE}`

// A host that is unset, or a file that is missing or unreadable, counts as on.
const readSettings = async ($: EngineInterface): Promise<Record<Host, boolean>> => {
  try {
    const saved = JSON.parse(await $.fs.read(await settingsFile($)))
    return { desktop: saved?.desktop !== false, cli: saved?.cli !== false }
  } catch {
    return { desktop: true, cli: true }
  }
}

// Brings this session in line with the settings file.
const syncHostOff = async ($: EngineInterface) => {
  const off = !(await readSettings($))[await hostOf($)]
  if (off !== (await read($, isHostOff))) await update($, isHostOff, () => off)
  return off
}

// Returns the reply to show.
const setHost = async ($: EngineInterface, host: Host, on: boolean) => {
  const settings = { ...(await readSettings($)), [host]: on }
  await $.fs.write(await settingsFile($), `${JSON.stringify(settings, null, 2)}\n`)
  await syncHostOff($)
  return `${labelOf(host)}: ${on ? 'on' : 'off'}.`
}

// The desktop app's PATH may lack nvm or Homebrew; ask a login shell.
const findNode = async ($: EngineInterface) => {
  try {
    const { exitCode, stdout } = await $.process.run(['/bin/zsh', '-lc', 'command -v node'])
    const path = stdout.trim().split('\n').pop()
    if (exitCode === 0 && path) return path
  } catch {}
  return 'node'
}

// Runs bin/ide-bridge.mjs while ide-ref is on and its host is, restarting it
// when it ends; a change from another session is picked up within RESTART_MS.
const runBridge = async ($: EngineInterface) => {
  const node = await findNode($)
  const bridge = `${$.plugin.root}/bin/ide-bridge.mjs`
  const argv = [node, bridge, await stateFile($), await settingsFile($), await hostOf($)]
  let isError = false
  const fail = (message: string) => {
    isError = true
    $.ui.status(`ide-ref: ${message.slice(0, 80)}`)
  }

  for (;;) {
    // Both run each time: the band follows either file.
    const [isOffHere, isOffEverywhere] = [await syncHostOff($), await syncHidden($)]
    if (isOffHere || isOffEverywhere) {
      await wait($, RESTART_MS)
      continue
    }
    let buffer = ''
    try {
      for await (const { stream, text } of $.process.spawn({ argv })) {
        if (stream === 'stderr') {
          fail(text.trim().split('\n').pop() ?? '')
          continue
        }
        buffer += text
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          let msg: BridgeLine
          try {
            msg = JSON.parse(line)
          } catch {
            continue
          }
          if ('status' in msg) {
            isError = false
            $.ui.status(msg.status ? `ide-ref: ${msg.status}` : undefined)
            continue
          }
          if (isError) {
            isError = false
            $.ui.status(undefined)
          }
          const { ide, app, project, file, start, end } = msg
          await update($, current, () => (file ? { ide, app, project, file, start, end } : null))
        }
      }
    } catch (err) {
      fail(String(err))
    }
    await update($, current, () => null)
    await wait($, RESTART_MS)
  }
}

const lineRange = (sel: IdeRef) =>
  !sel.start ? '' : sel.end && sel.end !== sel.start ? `${sel.start}-${sel.end}` : `${sel.start}`

const under = (path: string, dir?: string) =>
  dir && path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : undefined

// [path:lines], the path relative to the session's directory when inside it.
const reference = (sel: IdeRef, cwd: string) => {
  const lines = lineRange(sel)
  return `[${under(sel.file, cwd) ?? sel.file}${lines ? `:${lines}` : ''}]`
}

// The reference with the spaces it needs between `before` and `after`.
const spaced = (ref: string, before: string, after: string) => {
  const lead = before === '' || /\s$/.test(before) ? '' : ' '
  const trail = after === '' || !/^\s/.test(after) ? ' ' : ''
  return `${lead}${ref}${trail}`
}

// At the cursor. The box reports no selection, only a cursor at its start, so
// selected text stays (Option+I replaces it: the box itself types over it).
const insert = async ($: EngineInterface, sel: IdeRef) => {
  const ref = reference(sel, await $.session.cwd())
  const { text, cursor } = await $.prompt.read()
  await $.prompt.fill({ text: spaced(ref, text.slice(0, cursor), text.slice(cursor)), mode: 'insert' })
}

const ensureSpaceAfter = async ($: EngineInterface, ref: string) => {
  const { text, cursor } = await $.prompt.read()
  if (text.slice(Math.max(0, cursor - ref.length), cursor) !== ref || /^\s/.test(text.slice(cursor))) return
  await $.prompt.fill({ text: ' ', mode: 'insert' })
}

// Brings the IDE forward (macOS shows its last used window).
const activate = async ($: EngineInterface, sel: IdeRef) => {
  const ide = sel.ide ?? 'IDE'
  try {
    const { exitCode, stderr } = await $.process.run(sel.app ? ['open', sel.app] : ['open', '-a', ide])
    if (exitCode !== 0) $.ui.toast(`Could not open ${ide}: ${stderr.trim().slice(0, 80)}`)
  } catch (err) {
    $.ui.toast(`Could not open ${ide}: ${String(err).slice(0, 80)}`)
  }
}

export const register: Register = on => {
  // A host turned off in the settings file gets no band, shortcut or IDE
  // connection; /ide-ref stays, so its settings can turn it back on.
  on('session.start', async ($, e, next) => {
    const host = await hostOf($)
    await syncHostOff($)
    await syncHidden($)
    // One line: the typeahead shows a paragraph break as a space. ⌥i, Space
    // works in the desktop app only, so the tip is shown there alone.
    await $.command.register({
      name: COMMAND,
      description: `Show or hide the JetBrains IDE file reference band (on | off; no argument toggles), or choose where it runs (settings)${host === 'desktop' ? '. Tip: ⌥i, Space inserts ref (US/ABC layout)' : ''}`,
      argumentHint: '[on|off|settings]',
      immediate: true,
    })
    void runBridge($)

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'settings') {
      // The pane is the whole answer: no transcript line.
      await $.ui.open({ id: SETTINGS_PANE, title: 'ide-ref settings' })
      return {}
    }
    const [field, value] = arg.split(/\s+/)
    if ((field === 'desktop' || field === 'cli') && (value === 'on' || value === 'off')) {
      return { text: await setHost($, field, value === 'on') }
    }
    if (await syncHostOff($)) {
      return { text: `Off in the ${labelOf(await hostOf($))}. /ide-ref settings to turn it on.` }
    }
    if (!['', 'on', 'off', 'show', 'hide'].includes(arg)) {
      return { text: 'Usage: /ide-ref [on|off|settings], /ide-ref desktop|cli on|off' }
    }
    const hide = arg === 'off' || arg === 'hide' || (arg === '' && !(await isOff($)))
    await setHidden($, hide)

    return {
      text: hide
        ? 'IDE reference band off, disconnected from the IDE (its Claude Code button works again). /ide-ref to turn it on.'
        : 'IDE reference band on.',
    }
  })

  on('prompt.edit', async ($, e, next) => {
    if (e.inputText !== TRIGGER || (await read($, isHostOff))) return next(e)
    const sel = await read($, current)
    if (sel === null) return next(e)

    const ref = reference(sel, await $.session.cwd())
    const before = e.text.slice(0, e.start)
    const after = e.text.slice(e.end)
    const piece = spaced(ref, before, after)
    $.clock.after(SETTLE_MS, () => void ensureSpaceAfter($, ref))

    return { text: before + piece + after, cursor: before.length + piece.length }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const sel = await read($, current)
    if (e.props.hasSurvey || sel === null || (await read($, isHidden)) || (await read($, isHostOff))) return next(e)

    const lines = lineRange(sel)
    // The project shows unless the session works inside it: a session in a
    // parent folder (~) holds every project, and the file alone is ambiguous.
    const cwd = await $.session.cwd()
    const isInProject = sel.project === cwd || under(cwd, sel.project) !== undefined
    const project = sel.project && !isInProject ? sel.project.split('/').pop() : undefined
    const name = sel.file.split('/').pop() ?? sel.file
    // Non-breaking: the desktop collapses ordinary runs of spaces.
    const gap = '  '
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="row" width="100%">
        <Box flexShrink={0}>
          <Button key="ide" label={sel.ide ?? 'IDE'} onPress={() => void activate($, sel)} />
        </Box>
        <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          {project ? (
            <Box flexShrink={0}>
              <Text color="suggestion">
                {gap}
                {project}
              </Text>
            </Box>
          ) : null}
          <Text wrap="truncate">
            {gap}
            {name}
            {lines ? `:${lines}` : ''}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Button key="insert" label="Insert ref" onPress={() => void insert($, sel)} />
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: SETTINGS_PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const settings = await readSettings($)
    const here = labelOf(await hostOf($))

    return (
      <Box flexDirection="column">
        <Text dimColor>Where ide-ref runs. This session: {here}.</Text>
        {/* No surface draws a checkbox; a button with a box glyph stands in. */}
        {HOSTS.map(({ field, label }) => (
          <Button
            key={field}
            label={`${settings[field] ? '☑' : '☐'} ${label}`}
            onPress={() => void setHost($, field, !settings[field]).then(() => $.ui.invalidate('ui.render'))}
          />
        ))}
        <Box marginTop={1}>
          <Button key="close" label="Close" role="dismiss" onPress={() => void $.ui.close({ id: SETTINGS_PANE })} />
        </Box>
      </Box>
    )
  })
}
