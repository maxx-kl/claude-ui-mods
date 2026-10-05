import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderInput, RenderNode } from 'claude-code'

import type { BridgeState, IdeConnections, IdeRef, IdeWindow } from '../types'

const current = atom({ plugin: 'ide-ref', key: 'current' } as const, null)
// The IDE window shown, when it has nothing selected yet.
const frontWindow = atom({ plugin: 'ide-ref', key: 'frontWindow' } as const, null)
const isHidden = atom({ plugin: 'ide-ref', key: 'isHidden' } as const, false)
// The settings file turns this session's host off.
const isHostOff = atom({ plugin: 'ide-ref', key: 'isHostOff' } as const, false)
// For /ide-ref status: the bridge's last connections report, and the bridge.
const connections = atom({ plugin: 'ide-ref', key: 'connections' } as const, null)
const bridgeState = atom({ plugin: 'ide-ref', key: 'bridge' } as const, { state: 'starting' } as BridgeState)

const COMMAND = 'ide-ref'
const SETTINGS_PANE = 'ide-ref-settings'
// ideTerminal is off unless turned on: such a session is already connected to
// its IDE, which then has a second client (see STATE_FILE), and the IDE shows
// its own selection to it.
const HOSTS = [
  { field: 'desktop', label: 'Desktop app', arg: 'desktop', isOnByDefault: true },
  { field: 'cli', label: 'CLI', arg: 'cli', isOnByDefault: true },
  { field: 'ideTerminal', label: 'IDE terminal', arg: 'ide', isOnByDefault: false },
] as const
type Host = (typeof HOSTS)[number]['field']
const RESTART_MS = 3000
const MIN_NODE_MAJOR = 18
// A Node.js lookup that found nothing is tried again this long after: it may
// run the person's shell twice.
const NODE_RETRY_MS = 30000
const NODE_MISSING = 'Node.js 18+ not found. Install it (e.g. brew install node)'
// The status line mentions connections only after every one has failed for
// this long: connecting takes a moment, and an IDE writes its lock file before
// it listens. No IDE at all, or only VS Code, gets no hint: that is someone who
// hasn't opened the IDE, and /ide-ref status says it when asked.
const CONNECT_GRACE_MS = 10000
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

type BridgeLine = Omit<Partial<IdeRef>, 'file'> & {
  file?: string | null
  fromTitle?: boolean
  status?: string | null
  control?: string
} & Partial<IdeConnections>
type NodeFound = { path: string; version: string }

// The running bridge's control socket (see bin/ide-bridge.mjs), for the tab menu.
let control: string | undefined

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

// The desktop app starts its sessions with this entrypoint. Otherwise a
// JetBrains terminal sets TERMINAL_EMULATOR, the JetBrains plugin's button
// sets CLAUDE_CODE_SSE_PORT, and VS Code-based terminals TERM_PROGRAM; the VS
// Code extension has its own entrypoint. Anything else counts as the CLI.
// Desktop is checked first: the app may have been started from such a terminal.
const hostOf = async ($: EngineInterface): Promise<Host> => {
  const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
  if (entrypoint === 'claude-desktop') return 'desktop'
  const isIdeTerminal =
    entrypoint === 'claude-vscode' ||
    (await $.env.get('TERMINAL_EMULATOR')) === 'JetBrains-JediTerm' ||
    !!(await $.env.get('CLAUDE_CODE_SSE_PORT')) ||
    (await $.env.get('TERM_PROGRAM')) === 'vscode'
  return isIdeTerminal ? 'ideTerminal' : 'cli'
}

// Nobody to show the band to: a -p run or an SDK host (an agent) draws
// nowhere. A -p started from a desktop session inherits its entrypoint, so the
// host alone can't tell. The REPL always draws on `terminal`; the desktop app,
// an SDK host too, draws once a window shows the session, so one in the
// background waits for that. Not session.start's isInteractive: a hot reload
// would lose it.
const isHeadless = async ($: EngineInterface) => (await $.session.surfaces()).length === 0

const labelOf = (host: Host) => HOSTS.find(one => one.field === host)?.label ?? host

const settingsFile = async ($: EngineInterface) => `${await $.env.get('HOME')}/${SETTINGS_FILE}`

// A host that is unset, or a file that is missing or unreadable, gets its
// default.
const readSettings = async ($: EngineInterface): Promise<Record<Host, boolean>> => {
  let saved: Partial<Record<Host, unknown>> | undefined
  try {
    saved = JSON.parse(await $.fs.read(await settingsFile($)))
  } catch {}
  const valueOf = ({ field, isOnByDefault }: (typeof HOSTS)[number]) =>
    typeof saved?.[field] === 'boolean' ? (saved[field] as boolean) : isOnByDefault
  return Object.fromEntries(HOSTS.map(host => [host.field, valueOf(host)])) as Record<Host, boolean>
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

const majorOf = (version: string) => Number(version.split('.')[0])

// Its version, and the executable's own path: a bare `node` resolves to one.
const probe = async ($: EngineInterface, path: string): Promise<NodeFound | undefined> => {
  try {
    const { exitCode, stdout } = await $.process.run([path, '-p', 'process.versions.node + " " + process.execPath'], {
      timeoutMs: 5000,
    })
    const [, version, execPath] = stdout.trim().match(/^(\d+\.\d+\S*) (.+)$/) ?? []
    return exitCode === 0 && version && execPath ? { path: execPath, version } : undefined
  } catch {
    return undefined
  }
}

// -lc reads the login files (.zprofile); -ilc the interactive ones too
// (.zshrc), where nvm, fnm and Volta usually set up. Either may print on its
// own (a greeting, an instant prompt): the path is what follows our mark.
const MARK = 'ide-ref-node:'
const fromShell = async ($: EngineInterface, flags: string) => {
  const shell = (await $.env.get('SHELL')) || '/bin/zsh'
  try {
    const { stdout } = await $.process.run([shell, flags, `echo ${MARK}; command -v node`], { timeoutMs: 10000 })
    const after = stdout.split(MARK)[1] ?? ''
    // A lazy-loading nvm makes node a shell function: `command -v` then prints
    // its name, not a path, and the nvm folder below finds it instead.
    return after
      .split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('/'))
  } catch {
    return undefined
  }
}

const newest = (names: string[]) =>
  names
    .filter(name => /^v\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.slice(1).localeCompare(a.slice(1), 'en', { numeric: true }))[0]

// Where Node.js usually lives, cheapest first: the desktop app's PATH may lack
// nvm or Homebrew, so after PATH ask the person's shell, then look ourselves.
// On Windows PATH alone: the rest are Unix shells and folders.
async function* nodeCandidates($: EngineInterface) {
  // Bare, for the launcher to find on PATH (node.exe on Windows).
  yield 'node'
  if ((await $.env.get('OS')) === 'Windows_NT') return
  const home = (await $.env.get('HOME')) ?? ''
  yield await fromShell($, '-lc')
  yield await fromShell($, '-ilc')
  yield `${home}/.volta/bin/node`
  yield '/opt/homebrew/bin/node'
  yield '/usr/local/bin/node'
  const nvm = (await $.env.get('NVM_DIR')) || `${home}/.nvm`
  try {
    const version = newest((await $.fs.list(`${nvm}/versions/node`)).map(entry => entry.name))
    if (version) yield `${nvm}/versions/node/${version}/bin/node`
  } catch {}
  for (const fnm of [await $.env.get('FNM_DIR'), `${home}/.local/share/fnm`, `${home}/Library/Application Support/fnm`, `${home}/.fnm`]) {
    if (fnm) yield `${fnm}/aliases/default/bin/node`
  }
  yield `${home}/.asdf/shims/node`
  yield `${home}/.local/share/mise/shims/node`
}

// The first Node.js 18+, else the first older one (the bridge may still run).
const findNode = async ($: EngineInterface) => {
  const tried = new Set<string>()
  const resolved = new Set<string>()
  let older: NodeFound | undefined
  for await (const path of nodeCandidates($)) {
    if (!path || tried.has(path)) continue
    tried.add(path)
    if (path.includes('/') && !(await $.fs.exists(path).catch(() => false))) continue
    const found = await probe($, path)
    // Several candidates can be one executable (bare node and its PATH entry).
    if (!found || resolved.has(found.path)) continue
    resolved.add(found.path)
    if (majorOf(found.version) >= MIN_NODE_MAJOR) return found
    older ??= found
  }
  return older
}

// A status-line hint when every IDE window found refuses us.
const connectHint = (report: IdeConnections | null) => {
  const all = report?.connections ?? []
  const [first] = all
  if (!first || all.some(c => c.state !== 'failed')) return undefined
  return `couldn't connect to ${first.ide ?? 'the IDE'} (${first.error ?? 'no answer'}); /ide-ref status`
}

// Runs bin/ide-bridge.mjs while ide-ref is on and its host is, restarting it
// when it ends; a change from another session is picked up within RESTART_MS.
const runBridge = async ($: EngineInterface) => {
  const bridge = `${$.plugin.root}/bin/ide-bridge.mjs`
  const args = [bridge, await stateFile($), await settingsFile($), await hostOf($)]
  // A mod has one status line: an error wins over a failing connection, which
  // wins over the bridge's own hint (a macOS permission).
  const slots: { error?: string; connect?: string; hint?: string } = {}
  const setStatus = (slot: keyof typeof slots, text: string | undefined) => {
    if (slots[slot] === text) return
    slots[slot] = text
    const shown = slots.error ?? slots.connect ?? slots.hint
    $.ui.status(shown ? `ide-ref: ${shown}` : undefined)
  }
  const setBridge = (patch: Partial<BridgeState>) => update($, bridgeState, state => ({ ...state, ...patch }))
  const fail = async (message: string) => {
    setStatus('error', message.slice(0, 80))
    await setBridge({ state: 'failed', error: message })
  }
  // What the band shows goes with the bridge only when it can't come back
  // (off, no Node.js); a restart keeps it, see `kept`.
  const forget = async () => {
    await update($, current, () => null)
    await update($, frontWindow, () => null)
    await update($, connections, () => null)
  }
  // Found once and kept: the shells may take a second. Looked up again when
  // starting it fails.
  let node: NodeFound | undefined
  let isNodeSuspect = false

  for (;;) {
    // Both run each time: the band follows either file.
    const [isOffHere, isOffEverywhere] = [await syncHostOff($), await syncHidden($)]
    const isAway = await isHeadless($)
    if (isOffHere || isOffEverywhere || isAway) {
      setStatus('error', undefined)
      await setBridge({ state: isAway ? 'headless' : 'off', error: undefined })
      await forget()
      await wait($, RESTART_MS)
      continue
    }
    node ??= await findNode($)
    if (!node) {
      await fail(NODE_MISSING)
      await setBridge({ node: undefined, nodeVersion: undefined })
      await forget()
      await wait($, NODE_RETRY_MS)
      continue
    }
    await setBridge({ state: 'running', node: node.path, nodeVersion: node.version, error: undefined })
    let buffer = ''
    let isStarted = false
    // The selection a previous bridge showed (this file changed, or a hot
    // reload): the plugin resends nothing on connect, so a new bridge knows
    // less. Kept until the IDE says something new.
    let kept = await read($, current)
    // Runs while every window found is failing; cancelled once one isn't.
    let failing: { cancel: () => void } | undefined
    let report: IdeConnections | null = null
    const watchFailures = () => {
      if (!connectHint(report)) {
        failing?.cancel()
        failing = undefined
        setStatus('connect', undefined)
      } else if (!failing) {
        failing = $.clock.after(CONNECT_GRACE_MS, () => setStatus('connect', connectHint(report)))
      } else if (slots.connect) {
        setStatus('connect', connectHint(report))
      }
    }
    const child = $.process.spawn({ argv: [node.path, ...args] })
    // The bridge can't see the session's surfaces: when the last one detaches
    // (a desktop window closed on it), ending the stream kills the bridge, and
    // the loop then waits for one to attach again.
    const away = $.clock.every(RESTART_MS, () => {
      void isHeadless($).then(isAway => {
        if (isAway) void child.return({ code: null, signal: null }).catch(() => {})
      })
    })
    try {
      for await (const { stream, text } of child) {
        isStarted = true
        isNodeSuspect = false
        if (stream === 'stderr') {
          await fail(text.trim().split('\n').pop() ?? '')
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
          // Printing again after a line on stderr: it carried on.
          if (slots.error) {
            setStatus('error', undefined)
            await setBridge({ state: 'running', error: undefined })
          }
          if (msg.connections) {
            const { connections: found, locks = 0, skipped = { vscode: 0, dead: 0, invalid: 0 }, front } = msg
            report = { connections: found, locks, skipped, ...(front ? { front } : {}) }
            await update($, connections, () => report)
            // A window gone (the IDE quit, maybe while the bridge restarted) or
            // refusing us: what it showed goes too, kept or not. Connecting
            // keeps it, so a restart doesn't blank the band.
            const ports = new Set(found.filter(c => c.state !== 'failed').map(c => c.port))
            const isGone = (w: { port?: string } | null) => !!w?.port && !ports.has(w.port)
            if (isGone(await read($, current))) {
              kept = null
              await update($, current, () => null)
            }
            if (isGone(await read($, frontWindow))) await update($, frontWindow, () => null)
            watchFailures()
            continue
          }
          if (msg.control) {
            // Not an atom: a new bridge's socket is no state to keep. The menu
            // draws once it's known.
            control = msg.control
            $.ui.invalidate('ui.render')
            continue
          }
          if ('status' in msg) {
            setStatus('hint', msg.status ?? undefined)
            await setBridge({ hint: msg.status ?? undefined })
            continue
          }
          const { ide, app, project, port, file, start, end, fromTitle } = msg
          // Its window with nothing selected, or the same file read off the
          // window title (no lines): what the new bridge doesn't know yet. A
          // caret event, lines or not, is new.
          const isLess = !file ? !!ide : fromTitle && file === kept?.file
          if (kept && port === kept.port && isLess) continue
          kept = null
          await update($, current, () => (file ? { ide, app, project, port, file, start, end } : null))
          await update($, frontWindow, () => (file || !ide ? null : { ide, app, project, port }))
        }
      }
    } catch (err) {
      const message = String(err)
      // It never started: the Node.js we found is gone (uninstalled, an nvm
      // version removed). Look again, and only every NODE_RETRY_MS if that one
      // fails too.
      if (!isStarted && /ENOENT|EACCES|not found/i.test(message)) {
        await fail(`couldn't start Node.js at ${node.path}; looking for another`)
        await forget()
        node = undefined
        if (isNodeSuspect) await wait($, NODE_RETRY_MS - RESTART_MS)
        isNodeSuspect = true
      } else {
        await fail(message)
      }
    }
    control = undefined
    $.ui.invalidate('ui.render')
    away.cancel()
    failing?.cancel()
    setStatus('connect', undefined)
    setStatus('hint', undefined)
    await setBridge({ hint: undefined })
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
const activate = async ($: EngineInterface, target: IdeWindow) => {
  const ide = target.ide ?? 'IDE'
  try {
    const { exitCode, stderr } = await $.process.run(target.app ? ['open', target.app] : ['open', '-a', ide])
    if (exitCode !== 0) $.ui.toast(`Could not open ${ide}: ${stderr.trim().slice(0, 80)}`)
  } catch (err) {
    $.ui.toast(`Could not open ${ide}: ${String(err).slice(0, 80)}`)
  }
}

const tilde = (path: string, home?: string) => (home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// "WebStorm", "WebStorm and PyCharm", "WebStorm, PyCharm and GoLand".
const listOf = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

const WAITING_HINT = 'click into an editor to reference it'

// The band before any selection: an IDE window is connected, nothing chosen in
// it yet. Undefined while no window is (nothing to wait for; a failing one is
// the status line's).
type Waiting = { target: IdeWindow; text: string }

const waitingFor = (report: IdeConnections | null, shown: IdeWindow | null): Waiting | undefined => {
  const connected = (report?.connections ?? []).filter(c => c.state === 'connected')
  if (!connected.length) return undefined
  const ides = [...new Set(connected.map(c => c.ide ?? 'IDE'))]
  // The window shown, while it's still connected; it names its project.
  const window = shown && connected.some(c => c.port === shown.port) ? shown : null
  const target: IdeWindow = window ?? report?.front ?? { ide: ides[0] }
  const what = window?.project
    ? window.project.split('/').pop()
    : ides.length > 1
      ? `${listOf(ides)} connected`
      : connected.length > 1
        ? `${plural(connected.length, 'window')} connected`
        : 'connected'
  return { target, text: `${what} · ${WAITING_HINT}` }
}

// What the bridge found, or why nothing is connected.
const connectionLines = async ($: EngineInterface, report: IdeConnections | null) => {
  if (!report) return ['IDE: no report from the bridge yet.']
  const home = await $.env.get('HOME')
  const windowOf = (c: IdeConnections['connections'][number]) =>
    `${c.ide ?? 'IDE'}${c.project ? `, ${tilde(c.project, home)}` : ''}`
  const lines = report.connections.map(c =>
    c.state === 'connected'
      ? `Connected: ${windowOf(c)}`
      : c.state === 'failed'
        ? `Couldn't connect to ${windowOf(c)} on port ${c.port}: ${c.error ?? 'no answer'}`
        : `Connecting: ${windowOf(c)} on port ${c.port}`,
  )
  const { vscode, dead } = report.skipped
  if (!report.connections.length) {
    lines.push(
      vscode
        ? 'Found only VS Code-based editors, which ide-ref leaves alone.'
        : 'No JetBrains IDE with the Claude Code plugin is running.',
    )
    if (dead) lines.push(`(${plural(dead, 'lock file')} in ~/.claude/ide from IDEs that have quit.)`)
  } else if (report.connections.some(c => c.state === 'connected') && (await read($, current)) === null) {
    lines.push('Nothing to show yet: click into an editor in the IDE.')
  }
  return lines
}

const statusReport = async ($: EngineInterface) => {
  const here = labelOf(await hostOf($))
  const isOffHere = await syncHostOff($)
  const isOffEverywhere = await syncHidden($)
  const bridge = await read($, bridgeState)
  const nodeOld = bridge.nodeVersion && majorOf(bridge.nodeVersion) < MIN_NODE_MAJOR ? `, older than ${MIN_NODE_MAJOR}` : ''
  const lines = [
    `${here}: ${isOffHere ? 'off' : 'on'}. Band: ${isOffEverywhere ? 'off' : 'on'}.`,
    `Node.js: ${bridge.node ? `${bridge.node} (v${bridge.nodeVersion}${nodeOld})` : bridge.state === 'starting' ? 'looking for it…' : bridge.state === 'off' ? 'not looked up (ide-ref is off)' : 'not found'}`,
    `Bridge: ${
      bridge.state === 'running'
        ? 'running'
        : bridge.state === 'failed'
          ? `failed: ${bridge.error ?? 'unknown error'}`
          : bridge.state === 'off'
            ? 'not running (ide-ref is off)'
            : bridge.state === 'headless'
              ? 'not running (nothing shows this session: a -p run, an agent, or a desktop session not open in a window)'
              : 'starting'
    }`,
  ]
  if (bridge.hint) lines.push(`macOS: ${bridge.hint}`)
  if (bridge.state === 'running') lines.push(...(await connectionLines($, await read($, connections))))
  return lines.join('\n')
}

// What next(e) holds when no other mod draws a band: an empty Box, or core's
// own { type: 'engine' } node, which the engine draws (as nothing) and which
// isBlank doesn't count as blank.
const isBlank = (node: RenderNode | null | undefined): boolean =>
  node == null ||
  (typeof node === 'string'
    ? node.trim() === ''
    : (node.type === 'Box' || node.type === 'Text') && (node.children ?? []).every(isBlank))

// Non-breaking: the desktop collapses ordinary runs of spaces.
const GAP = '\u00a0\u00a0'

// The tab menu: every connected window's open files; a pick opens that tab
// and brings its window forward. A Select has no placeholder: it always shows
// its value's label, so an empty option, last in the list, stands in for
// "nothing picked" and is always drawn as the value, leaving the desktop's
// own chevron. Empty value too: a label left empty may fall back to it.
const MENU = ''
// A pick sticks until the hook draws another element: a new key is a new
// element, so bumping it after each pick puts the menu back on the empty one.
let menuGeneration = 0
// The desktop writes a pick's label into the closed menu itself, before our
// redraw empties it again: a box this wide (in ch), clipping it, keeps the
// menu from stretching for that moment. An empty one is about 4ch.
const MENU_WIDTH = 5

// The desktop caps the open list at 320px and cuts longer entries short:
// short names leave the file its room. Matched as a prefix ("IntelliJ IDEA
// Ultimate"); an IDE not listed keeps its name.
const IDE_ABBREVIATIONS: [string, string][] = [
  ['Android Studio', 'AS'],
  ['IntelliJ IDEA', 'IJ'],
  ['WebStorm', 'WS'],
  ['PyCharm', 'PC'],
  ['PhpStorm', 'PS'],
  ['GoLand', 'GL'],
  ['RubyMine', 'RM'],
  ['RustRover', 'RR'],
  ['CLion', 'CL'],
  ['Rider', 'RD'],
  ['DataGrip', 'DG'],
  ['DataSpell', 'DS'],
  ['Aqua', 'AQ'],
]
const shortIde = (ide = 'IDE') => IDE_ABBREVIATIONS.find(([name]) => ide.startsWith(name))?.[1] ?? ide

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

// "WS | claude-mods | ide-bridge.mjs", sorted by IDE, project, then file; the
// file the band shows marked ✓. A name two tabs share gets its path in the
// project; a window without tabs, one entry that only brings it forward.
// Values are "<port>:<file>".
const menuOptions = (report: IdeConnections | null, active?: { port?: string; file?: string }) =>
  (report?.connections ?? [])
    .filter(c => c.state === 'connected')
    .flatMap(w => {
      const ide = shortIde(w.ide)
      const project = w.project?.split('/').pop() ?? `port ${w.port}`
      const tabs = w.tabs ?? []
      if (!tabs.length) return [{ ide, project, name: '', value: `${w.port}:`, isActive: false }]
      const names = tabs.map(file => file.split('/').pop() ?? file)
      return tabs.map((file, i) => ({
        ide,
        project,
        name: names.filter(name => name === names[i]).length > 1 ? (under(file, w.project) ?? file) : (names[i] ?? file),
        value: `${w.port}:${file}`,
        isActive: active?.port === w.port && active.file === file,
      }))
    })
    .sort((a, b) => byText(a.ide, b.ide) || byText(a.project, b.project) || byText(a.name, b.name))
    .map(({ ide, project, name, value, isActive }) => ({
      value,
      label: `${isActive ? '✓ ' : ''}${[ide, project, name].filter(Boolean).join(' | ')}`,
    }))

const openTab = async ($: EngineInterface, value: string) => {
  const at = value.indexOf(':')
  const [port, file] = [value.slice(0, at), value.slice(at + 1)]
  const what = file.split('/').pop() || 'the IDE window'
  if (!control) return $.ui.toast(`Could not open ${what}: ide-ref isn't connected to the IDE`)
  try {
    const { ok, text } = await $.http.fetch('http://ide-ref/open', {
      method: 'POST',
      socketPath: control,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port, file }),
    })
    if (!ok) $.ui.toast(`Could not open ${what}: ${text.trim().slice(0, 80)}`)
  } catch (err) {
    $.ui.toast(`Could not open ${what}: ${String(err).slice(0, 80)}`)
  }
}

const tabMenu = async ($: EngineInterface, e: RenderInput<'AbovePrompt'>, active?: IdeRef) => {
  // Desktop only: the terminal draws the open list inline in the band, a few
  // rows at a time, which is poor for a long menu.
  if (e.surface !== 'desktop' || !control) return null
  const options = menuOptions(await read($, connections), active)
  if (!options.length) return null
  const { Box, Select } = $.ui.resolve(e)
  const onSelect = (value: string) => {
    if (value === MENU) return
    void openTab($, value)
    menuGeneration += 1
    $.ui.invalidate('ui.render')
  }

  return (
    <Box flexShrink={0} width={MENU_WIDTH} overflow="hidden">
      <Select
        key={`tabs-${menuGeneration}`}
        options={[...options, { value: MENU, label: '' }]}
        value={MENU}
        onSelect={onSelect}
      />
    </Box>
  )
}

// The band with a selection: the IDE, [project,] file:lines, Insert ref.
const selectionRow = async ($: EngineInterface, e: RenderInput<'AbovePrompt'>, sel: IdeRef) => {
  const lines = lineRange(sel)
  // The project shows unless the session works inside it: a session in a
  // parent folder (~) holds every project, and the file alone is ambiguous.
  const cwd = await $.session.cwd()
  const isInProject = sel.project === cwd || under(cwd, sel.project) !== undefined
  const project = sel.project && !isInProject ? sel.project.split('/').pop() : undefined
  const name = sel.file.split('/').pop() ?? sel.file
  const { Box, Button, Text } = $.ui.resolve(e)

  return (
    <Box flexDirection="row" width="100%">
      <Box flexShrink={0}>
        <Button key="ide" label={sel.ide ?? 'IDE'} onPress={() => void activate($, sel)} />
      </Box>
      {await tabMenu($, e, sel)}
      <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        {project ? (
          <Box flexShrink={0}>
            <Text color="suggestion">
              {GAP}
              {project}
            </Text>
          </Box>
        ) : null}
        <Text wrap="truncate">
          {GAP}
          {name}
          {lines ? `:${lines}` : ''}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Button key="insert" label="Insert ref" onPress={() => void insert($, sel)} />
      </Box>
    </Box>
  )
}

// The band before a selection: the IDE used last, and what we wait for.
const waitingRow = async ($: EngineInterface, e: RenderInput<'AbovePrompt'>, waiting: Waiting) => {
  const { Box, Button, Text } = $.ui.resolve(e)

  return (
    <Box flexDirection="row" width="100%">
      <Box flexShrink={0}>
        <Button key="ide" label={waiting.target.ide ?? 'IDE'} onPress={() => void activate($, waiting.target)} />
      </Box>
      {await tabMenu($, e)}
      <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        <Text dimColor wrap="truncate">
          {GAP}
          {waiting.text}
        </Text>
      </Box>
    </Box>
  )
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
      description: `Show or hide the JetBrains IDE file reference band (on | off; no argument toggles), check its IDE connection (status), or choose where it runs: desktop app, CLI, IDE terminal (settings)${host === 'desktop' ? '. Tip: ⌥i, Space inserts ref (US/ABC layout)' : ''}`,
      argumentHint: '[on|off|status|settings]',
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
    // Before the host check: it says why ide-ref is off, too.
    if (arg === 'status') return { text: await statusReport($) }
    const [word, value] = arg.split(/\s+/)
    const host = HOSTS.find(one => one.arg === word)
    if (host && (value === 'on' || value === 'off')) {
      return { text: await setHost($, host.field, value === 'on') }
    }
    if (await syncHostOff($)) {
      return { text: `Off in the ${labelOf(await hostOf($))}. /ide-ref settings to turn it on.` }
    }
    if (!['', 'on', 'off', 'show', 'hide'].includes(arg)) {
      return { text: 'Usage: /ide-ref [on|off|status|settings], /ide-ref desktop|cli|ide on|off' }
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

  // The band is one instance for every mod: ours is a row under whatever the
  // hooks after us draw, so neither hides the other.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden)) || (await read($, isHostOff))) return next(e)
    const sel = await read($, current)
    const waiting = sel ? undefined : waitingFor(await read($, connections), await read($, frontWindow))
    const row = sel ? await selectionRow($, e, sel) : waiting && (await waitingRow($, e, waiting))
    if (!row) return next(e)
    const rest = await next(e)
    if (isBlank(rest)) return row
    const { Box } = $.ui.resolve(e)

    // No size, overflow, display or position props here: the engine refuses
    // its own node (rest may be one) under a Box that has them.
    return (
      <Box flexDirection="column">
        {rest}
        {row}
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
