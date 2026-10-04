import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { IdeRef } from '../types'

const current = atom({ plugin: 'ide-ref', key: 'current' } as const, null)
const isHidden = atom({ plugin: 'ide-ref', key: 'isHidden' } as const, false)

const COMMAND = 'ide-ref'
const RESTART_MS = 3000
// "on" or "off", shared by every session and its bridge, which leaves the IDE
// on "off". The Claude Code plugin's button and shortcut open a Claude
// terminal only while no client at all is connected to it; otherwise they try
// to focus one, and do nothing.
const STATE_FILE = '.claude/ide-ref.state'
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
// extensions and SDK hosts use others. Known at session.start, before any
// surface attaches.
const isDesktop = async ($: EngineInterface) => (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop'

// The desktop app's PATH may lack nvm or Homebrew; ask a login shell.
const findNode = async ($: EngineInterface) => {
  try {
    const { exitCode, stdout } = await $.process.run(['/bin/zsh', '-lc', 'command -v node'])
    const path = stdout.trim().split('\n').pop()
    if (exitCode === 0 && path) return path
  } catch {}
  return 'node'
}

// Runs bin/ide-bridge.mjs while ide-ref is on, restarting it when it ends; a
// change from another session is picked up within RESTART_MS.
const runBridge = async ($: EngineInterface) => {
  const node = await findNode($)
  const bridge = `${$.plugin.root}/bin/ide-bridge.mjs`
  let isError = false
  const fail = (message: string) => {
    isError = true
    $.ui.status(`ide-ref: ${message.slice(0, 80)}`)
  }

  for (;;) {
    if (await syncHidden($)) {
      await wait($, RESTART_MS)
      continue
    }
    let buffer = ''
    try {
      for await (const { stream, text } of $.process.spawn({ argv: [node, bridge, await stateFile($)] })) {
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

export const register: Register = (on, options) => {
  // Off for this kind of session (the desktop and cli options): no command,
  // band, shortcut or IDE connection. Unset counts as on.
  let isEnabled = false

  on('session.start', async ($, e, next) => {
    const desktop = await isDesktop($)
    isEnabled = (desktop ? options.desktop : options.cli) !== false
    if (!isEnabled) return next(e)

    await syncHidden($)
    // One line: the typeahead shows a paragraph break as a space. ⌥i, Space
    // works in the desktop app only, so the tip is shown there alone.
    await $.command.register({
      name: COMMAND,
      description: `Show or hide the JetBrains IDE file reference band (on | off; no argument toggles)${desktop ? '. Tip: ⌥i, Space inserts ref (US/ABC layout)' : ''}`,
      argumentHint: '[on|off]',
      immediate: true,
    })
    void runBridge($)

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (!['', 'on', 'off', 'show', 'hide'].includes(arg)) return { text: 'Usage: /ide-ref [on|off]' }
    const hide = arg === 'off' || arg === 'hide' || (arg === '' && !(await isOff($)))
    await setHidden($, hide)

    return {
      text: hide
        ? 'IDE reference band off, disconnected from the IDE (its Claude Code button works again). /ide-ref to turn it on.'
        : 'IDE reference band on.',
    }
  })

  on('prompt.edit', async ($, e, next) => {
    if (!isEnabled || e.inputText !== TRIGGER) return next(e)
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
    if (!isEnabled || e.props.hasSurvey || sel === null || (await read($, isHidden))) return next(e)

    const lines = lineRange(sel)
    // The project shows only when the file is outside the session's directory.
    const project = under(sel.file, await $.session.cwd()) === undefined ? sel.project?.split('/').pop() : undefined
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
}
