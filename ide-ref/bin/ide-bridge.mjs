// Follows the editor of every JetBrains IDE window through the Claude Code
// JetBrains plugin's local sockets (~/.claude/ide/<port>.lock) and prints one
// JSON line per change:
//   {ide, app, project, port, file, start?, end?, fromTitle?}
//                                             the shown window's file (lines only
//                                             when something is selected, 1-based;
//                                             fromTitle when read off the window
//                                             title, which has no lines)
//   {file: null, ide?, app?, project?, port?}  nothing to show; with the window
//                                             shown when it has no selection yet
//   {status: string | null}                   a hint for the status line, or clear it
//   {control: string}                         our control socket, printed once (not on Windows):
//                                             POST /open {port, file?} opens the file
//                                             in that window and brings it forward
//   {connections, locks, skipped, front?}     what we found and how connecting went,
//                                             on every change:
//     connections: [{ide, project, port, state, error?, tabs?}], one per
//       JetBrains window; state "connecting" | "connected" | "failed" (error
//       says why; a failed one is retried and stays "failed" until it
//       connects); tabs, a connected window's open files
//     locks: lock files found; skipped: {vscode, dead, invalid}, those left
//       out (VS Code-based editors, IDEs that have quit, unreadable or not ws)
//     front: {ide, app}, the IDE used last, of the connected ones
//
// Usage: node ide-bridge.mjs [state file] [settings file] [host]
//   "off" in the state file ends us, as does false for our host ("desktop",
//   "cli" or "ideTerminal") in the settings file's JSON; ideTerminal unset
//   counts as false, as the mod reads it.
// No dependencies, and no global WebSocket (Node < 22 lacks one).
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const DIR = `${process.env.HOME}/.claude/ide`
const STATE = process.argv[2]
const SETTINGS = process.argv[3]
const HOST = process.argv[4]
const SCAN_MS = 2000
const THROTTLE_MS = 150
const CONNECT_TIMEOUT_MS = 5000
const CALL_TIMEOUT_MS = 3000
const FOCUS_MS = 1000
const FOCUS_RETRY_MS = 30000
// The plugin sends nothing when a tab opens or closes: look again this often,
// and shortly after each event that hints at one.
const TABS_MS = 5000
const TABS_SOON_MS = 300
const SELF = fileURLToPath(import.meta.url)
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version
  } catch {
    return '0'
  }
})()

// Minimal WebSocket client: text frames, ping/pong, close.
class MiniSocket {
  constructor(port, protocol, headers) {
    this.buf = Buffer.alloc(0)
    this.parts = []
    const req = http.request({
      host: '127.0.0.1',
      port,
      timeout: CONNECT_TIMEOUT_MS,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol': protocol,
        ...headers,
      },
    })
    req.on('upgrade', (_res, socket, head) => {
      this.socket = socket
      socket.on('data', chunk => this.read(chunk))
      socket.on('close', () => this.onclose?.())
      socket.on('error', err => this.onerror?.(err.code ?? err.message))
      this.onopen?.()
      // Frames that arrived with the upgrade response.
      if (head.length) this.read(head)
    })
    // No upgrade: a wrong token or a server that isn't the plugin's.
    req.on('response', res => {
      res.resume()
      this.onerror?.(`HTTP ${res.statusCode}${res.statusCode === 401 || res.statusCode === 403 ? ' (auth token rejected)' : ''}`)
    })
    req.on('timeout', () => {
      this.reason = 'timed out'
      req.destroy()
    })
    req.on('error', err => this.onerror?.(this.reason ?? err.code ?? err.message))
    req.end()
  }

  frame(opcode, payload) {
    const mask = crypto.randomBytes(4)
    const len = payload.length
    let head
    if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len])
    else if (len < 65536) head = Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 255])
    else {
      head = Buffer.alloc(10)
      head[0] = 0x80 | opcode
      head[1] = 0x80 | 127
      head.writeBigUInt64BE(BigInt(len), 2)
    }
    const body = Buffer.from(payload)
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3]
    this.socket?.write(Buffer.concat([head, mask, body]))
  }

  send(text) {
    this.frame(0x1, Buffer.from(text))
  }

  close() {
    this.frame(0x8, Buffer.from([0x03, 0xe8])) // 1000: normal closure
  }

  read(chunk) {
    this.buf = Buffer.concat([this.buf, chunk])
    for (;;) {
      if (this.buf.length < 2) return
      const fin = this.buf[0] & 0x80
      const opcode = this.buf[0] & 0x0f
      const masked = this.buf[1] & 0x80
      let len = this.buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (this.buf.length < 4) return
        len = this.buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (this.buf.length < 10) return
        len = Number(this.buf.readBigUInt64BE(2))
        off = 10
      }
      const maskKey = masked ? this.buf.subarray(off, off + 4) : undefined
      if (masked) off += 4
      if (this.buf.length < off + len) return
      const payload = Buffer.from(this.buf.subarray(off, off + len))
      this.buf = this.buf.subarray(off + len)
      if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]

      if (opcode === 0x9) this.frame(0xa, payload)
      else if (opcode === 0x8) this.socket?.end()
      else if (opcode === 0x1 || opcode === 0x0) {
        this.parts.push(payload)
        if (fin) {
          const data = Buffer.concat(this.parts).toString('utf8')
          this.parts = []
          this.onmessage?.({ data })
        }
      }
    }
  }
}

const isAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const print = value => process.stdout.write(`${JSON.stringify(value)}\n`)

// Selections arrive per keystroke; print at most one line per THROTTLE_MS, and
// only when it differs from the last.
let last = ''
let pending
let timer
const emit = value => {
  pending = JSON.stringify(value)
  if (timer) return
  timer = setTimeout(() => {
    timer = undefined
    if (pending !== last) {
      last = pending
      process.stdout.write(`${pending}\n`)
    }
  }, THROTTLE_MS)
}

// VS Code keeps one client per window (the newest wins): ide-ref's bridges,
// one per session, would take it from each other and from Claude Code itself.
const isVsCode = lock => /visual studio code|cursor|windsurf|vscodium/i.test(lock.ideName ?? '')

// The JetBrains windows to follow, and what was left out (for the report).
const readLocks = () => {
  const found = { locks: [], total: 0, skipped: { vscode: 0, dead: 0, invalid: 0 } }
  let files = []
  try {
    files = fs.readdirSync(DIR).filter(f => f.endsWith('.lock'))
  } catch {
    return found
  }
  found.total = files.length
  for (const f of files) {
    let lock
    try {
      lock = { ...JSON.parse(fs.readFileSync(`${DIR}/${f}`, 'utf8')), port: f.slice(0, -5) }
    } catch {}
    if (!lock || lock.transport !== 'ws') found.skipped.invalid++
    else if (isVsCode(lock)) found.skipped.vscode++
    else if (!isAlive(lock.pid)) found.skipped.dead++
    else found.locks.push(lock)
  }
  return found
}

const projectFor = (file, lock) =>
  lock.workspaceFolders?.find(w => file.startsWith(`${w}/`)) ?? lock.workspaceFolders?.[0]

// The IDE's .app bundle, from its running process: Toolbox names it with the
// version ("WebStorm 2026.2.3.app"), so `open -a WebStorm` would miss it.
const appPaths = new Map()
const appOf = pid => {
  if (!appPaths.has(pid)) {
    let app
    try {
      const exe = execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).trim()
      app = exe.match(/^(.*?\.app)\//)?.[1]
    } catch {}
    appPaths.set(pid, app)
  }
  return appPaths.get(pid)
}

const describe = (lock, file) => ({
  ide: lock.ideName,
  app: appOf(lock.pid),
  project: projectFor(file, lock),
  port: lock.port,
  file,
})

// A window with nothing to show yet, for the band to name.
const windowOf = lock => ({
  file: null,
  ide: lock.ideName,
  app: appOf(lock.pid),
  project: lock.workspaceFolders?.[0],
  port: lock.port,
})

const toSelection = ({ filePath, selection }, lock) => {
  if (!filePath || !selection) return { file: null }
  const { start, end } = selection
  if (start.line === end.line && start.character === end.character) return describe(lock, filePath)
  // A selection of whole lines ends at character 0 of the line after it.
  const endLine = end.line > start.line && end.character === 0 ? end.line - 1 : end.line
  return { ...describe(lock, filePath), start: start.line + 1, end: endLine + 1 }
}

// One server per project window. By port: the connection, the window's last
// selection, its title while it was the IDE's front window. `source` is the
// port whose selection is shown; `activePid` the IDE process last used, of
// several (WebStorm and PyCharm, say); `frontPid` the one macOS has in front.
const conns = new Map()
const latest = new Map()
const titles = new Map()
// By port: the window's open files, and the refresh waiting to run.
const tabs = new Map()
const tabsSoon = new Map()
// By port: why the last try failed ({key, error}), kept across retries until
// one connects.
const failures = new Map()
let found = { locks: [], total: 0, skipped: { vscode: 0, dead: 0, invalid: 0 } }
let source
let activePid
let frontPid
let isLeaving = false

// Printed as is, not through emit: it isn't a selection, and mustn't replace one.
let lastReport = ''
const report = () => {
  if (isLeaving) return
  const connections = found.locks.map(lock => {
    const conn = conns.get(lock.port)
    const isCurrent = conn?.key === `${lock.port}:${lock.authToken}`
    const failure = failures.get(lock.port)
    const isFailed = failure?.key === `${lock.port}:${lock.authToken}`
    const state = isCurrent && conn.isReady ? 'connected' : isFailed ? 'failed' : 'connecting'
    return {
      ide: lock.ideName,
      project: lock.workspaceFolders?.[0],
      port: lock.port,
      state,
      ...(state === 'failed' ? { error: failure.error } : {}),
      ...(state === 'connected' && tabs.has(lock.port) ? { tabs: tabs.get(lock.port) } : {}),
    }
  })
  // The process trackFocus put in front, else the one that sent the last
  // selection; its first connected window stands for it.
  const frontLock = [frontPid, activePid]
    .map(pid => found.locks.find(l => l.pid === pid && conns.get(l.port)?.isReady))
    .find(Boolean)
  const front = frontLock ? { ide: frontLock.ideName, app: appOf(frontLock.pid) } : undefined
  const line = JSON.stringify({ connections, locks: found.total, skipped: found.skipped, ...(front ? { front } : {}) })
  if (line === lastReport) return
  lastReport = line
  process.stdout.write(`${line}\n`)
}

const show = port => {
  source = port
  const sel = latest.get(port)
  if (sel) return emit(sel)
  const conn = conns.get(port)
  emit(conn ? windowOf(conn.lock) : { file: null })
  void fromTitle(port)
}

// The window's open files, in tab order. The list also names tabs that aren't
// files (a Claude terminal: "4/claude/…"): only absolute paths count.
const openFiles = async conn => {
  const res = await conn.call('tools/call', { name: 'get_all_opened_file_paths', arguments: {} })
  return (res?.content ?? [])
    .flatMap(c => (c.text ?? '').split('\n'))
    .map(p => p.trim())
    .filter(p => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))
}

const refreshTabs = async port => {
  const conn = conns.get(port)
  if (!conn?.isReady) return
  try {
    const files = await openFiles(conn)
    // The window may have gone, or reconnected, while we asked.
    if (conns.get(port) !== conn) return
    if (JSON.stringify(files) === JSON.stringify(tabs.get(port))) return
    tabs.set(port, files)
    report()
  } catch {}
}

// Several hints in a row (a caret event per keystroke) make one refresh.
const refreshTabsSoon = port => {
  clearTimeout(tabsSoon.get(port))
  tabsSoon.set(
    port,
    setTimeout(() => {
      tabsSoon.delete(port)
      void refreshTabs(port)
    }, TABS_SOON_MS),
  )
}

// A window with no selection event since we connected: its title names the
// current file ("<project> – <file>"); find that among its open tabs, if only
// one tab has that name.
const fromTitle = async port => {
  const conn = conns.get(port)
  const name = (titles.get(port) ?? '').split(' – ').slice(1).join(' – ').trim()
  if (!conn || !name) return
  try {
    const paths = await openFiles(conn)
    const [file, ...others] = paths.filter(p => p.endsWith(`/${name}`))
    if (file && !others.length && source === port && !latest.has(port)) emit({ ...describe(conn.lock, file), fromTitle: true })
  } catch {}
}

const connect = lock => {
  const ws = new MiniSocket(lock.port, 'mcp', { 'x-claude-code-ide-authorization': lock.authToken })
  const send = m => ws.send(JSON.stringify({ jsonrpc: '2.0', ...m }))
  // Resolves once the MCP handshake is done; requests wait for it.
  let markReady
  const ready = new Promise(resolve => (markReady = resolve))
  const answers = new Map()
  let nextId = 1
  const call = async (method, params) => {
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('not connected')), CONNECT_TIMEOUT_MS))])
    return new Promise((resolve, reject) => {
      const id = `q${nextId++}`
      const timeout = setTimeout(() => {
        answers.delete(id)
        reject(new Error(`${method}: no answer`))
      }, CALL_TIMEOUT_MS)
      answers.set(id, m => {
        clearTimeout(timeout)
        m.error ? reject(new Error(m.error.message)) : resolve(m.result)
      })
      send({ id, method, params })
    })
  }
  // Keyed by port and token: a restarted IDE may reuse a port with a new token.
  const conn = { key: `${lock.port}:${lock.authToken}`, ws, lock, call, isReady: false }
  conns.set(lock.port, conn)

  ws.onopen = () =>
    send({
      id: 'init',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ide-ref', version: VERSION } },
    })
  ws.onmessage = ({ data }) => {
    let m
    try {
      m = JSON.parse(data)
    } catch {
      return
    }
    if (m.method === 'ping') return send({ id: m.id, result: {} })
    if (m.id === 'init') {
      send({ method: 'notifications/initialized' })
      conn.isReady = true
      failures.delete(lock.port)
      report()
      markReady()
      return refreshTabsSoon(lock.port)
    }
    if (answers.has(m.id)) {
      answers.get(m.id)(m)
      return answers.delete(m.id)
    }
    if (m.method === 'selection_changed') {
      if (activePid !== lock.pid) {
        activePid = lock.pid
        report()
      }
      latest.set(lock.port, toSelection(m.params ?? {}, lock))
      show(lock.port)
      refreshTabsSoon(lock.port)
    }
  }
  let isClosed = false
  const drop = reason => {
    if (isClosed) return
    isClosed = true
    if (conns.get(lock.port)?.ws === ws) {
      conns.delete(lock.port)
      latest.delete(lock.port)
      titles.delete(lock.port)
      tabs.delete(lock.port)
      // The plugin closes the socket on a token it doesn't accept, before the
      // handshake; after it, a close is the window going away.
      const error = typeof reason === 'string' ? reason : 'closed before the MCP handshake (auth token rejected?)'
      if (!conn.isReady) failures.set(lock.port, { key: conn.key, error })
      if (!isLeaving) report()
    }
    // Not while leaving: a restarted bridge's mod keeps what we showed.
    if (source === lock.port && !isLeaving) {
      source = undefined
      emit({ file: null })
    }
  }
  ws.onclose = drop
  ws.onerror = drop
}

const scan = () => {
  if (isLeaving) return
  found = readLocks()
  const { locks } = found
  for (const port of failures.keys()) {
    if (!locks.some(l => l.port === port)) failures.delete(port)
  }
  for (const lock of locks) {
    const conn = conns.get(lock.port)
    if (conn?.key === `${lock.port}:${lock.authToken}`) continue
    // A new IDE on this port: forget what the old one showed.
    conn?.ws.socket?.destroy()
    latest.delete(lock.port)
    titles.delete(lock.port)
    tabs.delete(lock.port)
    connect(lock)
  }
  for (const [port, conn] of conns) {
    if (!locks.some(l => l.port === port)) conn.ws.socket?.destroy()
  }
  report()
}

// The window shown is the IDE's front one: the plugin sends nothing when the
// person switches windows. macOS only, and it needs Automation (System Events)
// and Accessibility access for the app that runs us; without them the latest
// event from any window shows.
// Detached: its own session, off the terminal, so a terminal that titles its
// window after the foreground process (Terminal.app) doesn't flash osascript
// every poll. spawn, since execFile drops the detached option.
const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    const timer = setTimeout(() => child.kill(), 3000)
    child.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout.trim())
      else reject(new Error(stderr.trim() || `${cmd} exited with ${signal ?? code}`))
    })
  })

const systemEvents = query => run('osascript', ['-e', `tell application "System Events" to get ${query}`])

// osascript asks System Events, which needs two grants for the app macOS
// holds responsible for us: Automation (to send it Apple events; refused with
// -1743, "Not authorized to send Apple events to System Events") and
// Accessibility (to read other apps' windows; "not allowed assistive
// access", -1719 or -25211). -1719 alone is also "Invalid index", a window
// closing: not a refusal.
const deniedPane = err =>
  /not authori[sz]ed|-1743/i.test(err.message)
    ? 'Automation'
    : /assistive access|not allowed|-25211/i.test(err.message)
      ? 'Accessibility'
      : undefined

// The app macOS asks about: Claude in the desktop app; in the CLI, whatever
// terminal runs it (a JetBrains IDE for its own terminal).
const TERMINALS = {
  Apple_Terminal: 'Terminal',
  'iTerm.app': 'iTerm',
  WarpTerminal: 'Warp',
  ghostty: 'Ghostty',
  WezTerm: 'WezTerm',
  Hyper: 'Hyper',
}
const responsibleApp = () => {
  if (HOST === 'desktop') return 'Claude'
  const { TERM_PROGRAM, TERMINAL_EMULATOR, __CFBundleIdentifier: bundle = '' } = process.env
  if (TERMINALS[TERM_PROGRAM]) return TERMINALS[TERM_PROGRAM]
  if (TERMINAL_EMULATOR === 'JetBrains-JediTerm' || bundle.startsWith('com.jetbrains.')) {
    // Bundle ids name most IDEs as sold (com.jetbrains.WebStorm), some not (com.jetbrains.intellij).
    const name = bundle.match(/^com\.jetbrains\.([A-Z]\w+)$/)?.[1]
    return name ?? 'your JetBrains IDE'
  }
  return 'your terminal app'
}

const deniedHint = pane =>
  pane === 'Automation'
    ? `window switches not followed: allow ${responsibleApp()} to control System Events in System Settings > Privacy & Security > Automation`
    : `window switches not followed: allow ${responsibleApp()} in System Settings > Privacy & Security > Accessibility`

// Whether a window title ("<project> – <file>", or "<project> [<path>] – <file>"
// when two open projects share a name) is this connection's project.
const isTitleOf = (title, conn) => {
  const folder = conn.lock.workspaceFolders?.[0] ?? ''
  const name = folder.split('/').pop()
  const head = title.split(' – ')[0]
  if (head === name) return true
  const path = head.startsWith(`${name} [`) && head.endsWith(']') ? head.slice(name.length + 2, -1) : undefined
  if (!path) return false
  const tail = path.replace(/^~(?=\/)/, '')
  return folder === path || folder.endsWith(tail.startsWith('/') ? tail : `/${tail}`)
}

// Of several IDE processes, the one used last: the first in macOS's
// front-to-back app order (`lsappinfo`, no Accessibility needed), else the one
// that sent the last selection.
const asns = new Map()
const asnOf = async pid => {
  if (!asns.has(pid)) asns.set(pid, (await run('lsappinfo', ['info', '-only', 'ASN', String(pid)])).match(/ASN:0x[0-9a-f]+-0x[0-9a-f]+/)?.[0])
  return asns.get(pid)
}
const pickPid = async pids => {
  if (pids.length <= 1) return pids[0]
  try {
    const order = await run('lsappinfo', ['visibleProcessList'])
    const ranks = await Promise.all(pids.map(async pid => [pid, order.indexOf(`${await asnOf(pid)}-"`)]))
    const [first] = ranks.filter(([, rank]) => rank >= 0).sort((a, b) => a[1] - b[1])
    if (first) return first[0]
  } catch {}
  return pids.includes(activePid) ? activePid : pids[0]
}

let deniedIn // the Privacy & Security pane last reported, while denied
const trackFocus = async () => {
  try {
    const pid = await pickPid([...new Set([...conns.values()].map(c => c.lock.pid))])
    if (frontPid !== pid) {
      frontPid = pid
      report()
    }
    const title = pid === undefined ? undefined : await systemEvents(`name of front window of (first process whose unix id is ${pid})`)
    const match = title && [...conns].find(([, c]) => c.lock.pid === pid && isTitleOf(title, c))
    if (match) {
      const [port] = match
      const isNewTitle = titles.get(port) !== title
      titles.set(port, title)
      // A new title may be a tab opened or closed.
      if (isNewTitle) refreshTabsSoon(port)
      // Another window came to the front, or this one, still without an
      // event, now shows another file.
      if (port !== source || (isNewTitle && !latest.has(port))) show(port)
    }
  } catch (err) {
    const pane = deniedPane(err)
    if (pane) {
      // Allowing Automation can bring up the Accessibility refusal next.
      if (deniedIn !== pane) {
        deniedIn = pane
        print({ status: deniedHint(pane) })
      }
      return setTimeout(trackFocus, FOCUS_RETRY_MS)
    }
    // Anything else (no window open, a window closing) clears up by itself.
  }
  if (deniedIn) {
    deniedIn = undefined
    print({ status: null })
  }
  setTimeout(trackFocus, FOCUS_MS)
}

// The plugin's openFile switches the window to the file, but makeFrontmost
// raises nothing on macOS: an app in the background may not take focus. The
// window is raised through System Events (Accessibility, as trackFocus), by
// its title; without that access, the IDE comes forward on its last used one.
const WINDOW_TITLES = `on run argv
  set AppleScript's text item delimiters to linefeed
  tell application "System Events" to return (name of every window of (first process whose unix id is (item 1 of argv as integer))) as text
end run`
const RAISE_WINDOW = `on run argv
  tell application "System Events" to tell (first process whose unix id is (item 1 of argv as integer))
    perform action "AXRaise" of (first window whose name is (item 2 of argv))
    set frontmost to true
  end tell
end run`

const raise = async conn => {
  const pid = String(conn.lock.pid)
  try {
    const title = (await run('osascript', ['-e', WINDOW_TITLES, pid])).split('\n').find(t => isTitleOf(t, conn))
    if (title) {
      await run('osascript', ['-e', RAISE_WINDOW, pid, title])
      return
    }
  } catch {}
  const app = appOf(conn.lock.pid)
  if (app) await run('open', [app])
}

// Opens `file` (a tab, usually) in the window on `port`, or only brings the
// window forward without one.
const openIn = async (port, file) => {
  const conn = conns.get(port)
  if (!conn?.isReady) throw new Error('that IDE window is no longer connected')
  if (file) {
    const res = await conn.call('tools/call', {
      name: 'openFile',
      arguments: { filePath: file, preview: false, selectToEndOfLine: false, makeFrontmost: true },
    })
    if (res?.isError) throw new Error((res.content ?? []).map(c => c.text ?? '').join(' ').trim() || 'openFile failed')
    refreshTabsSoon(port)
  }
  if (process.platform === 'darwin') await raise(conn)
}

// The mod's way to us: our stdin isn't open to it, a socket is. In a private
// folder of its own, so no other user reaches it where the temp folder is
// shared (/tmp on Linux). Unix only: on Windows a path there is a named pipe,
// which the mod's fetch can't reach. The menu needs it, selections don't: a
// socket that fails leaves the menu out, never us.
const startControl = () => {
  let controlDir
  try {
    controlDir = fs.mkdtempSync(`${os.tmpdir()}/ide-ref-`)
  } catch {
    return undefined
  }
  const path = `${controlDir}/bridge.sock`
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', async () => {
      try {
        if (req.method !== 'POST' || req.url !== '/open') throw Object.assign(new Error('not found'), { status: 404 })
        const { port, file } = JSON.parse(body || '{}')
        await openIn(String(port), typeof file === 'string' && file ? file : undefined)
        res.writeHead(204).end()
      } catch (err) {
        res.writeHead(err.status ?? 500, { 'content-type': 'text/plain' }).end(err.message)
      }
    })
  })
  const removeDir = () => {
    try {
      fs.rmSync(controlDir, { recursive: true, force: true })
    } catch {}
  }
  server.on('error', () => {
    server.close()
    removeDir()
  })
  server.listen(path, () => print({ control: path }))
  process.on('exit', removeDir)
  return server
}
const control = process.platform === 'win32' ? undefined : startControl()

// Close every connection with a handshake rather than dropping it: the
// plugin's cleanup of a dropped client can fail and leave it counted as
// connected, which leaves its Claude Code button inert.
const leave = () => {
  if (isLeaving) return
  isLeaving = true
  control?.close()
  for (const { ws } of conns.values()) {
    try {
      ws.close()
    } catch {}
  }
  setTimeout(() => process.exit(0), 300)
}
process.on('SIGTERM', leave)
process.on('SIGINT', leave)

// A settings file being written, or written by hand with a typo, gives our
// host its default, as the mod reads it: on, else it would only start us
// again, except ideTerminal, which the mod then leaves off.
const isHostOff = () => {
  if (!SETTINGS || !HOST || !fs.existsSync(SETTINGS)) return HOST === 'ideTerminal'
  try {
    const value = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))?.[HOST]
    return typeof value === 'boolean' ? !value : HOST === 'ideTerminal'
  } catch {
    return HOST === 'ideTerminal'
  }
}

// Leave with the session that started us, when this file changes (the mod
// restarts us; its hot reload covers only hooks/), and when turned off.
const parent = process.ppid
const builtAt = fs.statSync(SELF).mtimeMs
setInterval(() => {
  try {
    const isStale = process.ppid !== parent || !isAlive(parent) || fs.statSync(SELF).mtimeMs !== builtAt
    const isOff = STATE !== undefined && fs.existsSync(STATE) && fs.readFileSync(STATE, 'utf8').trim() === 'off'
    if (isStale || isOff || isHostOff()) leave()
  } catch {
    leave() // this file was moved or deleted
  }
}, 2000)

scan()
setInterval(scan, SCAN_MS)
setInterval(() => {
  for (const [port, conn] of conns) if (conn.isReady) void refreshTabs(port)
}, TABS_MS)
if (process.platform === 'darwin') setTimeout(trackFocus, FOCUS_MS)
