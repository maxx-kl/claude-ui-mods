// Follows the editor of every JetBrains IDE window through the Claude Code
// JetBrains plugin's local sockets (~/.claude/ide/<port>.lock) and prints one
// JSON line per change:
//   {ide, app, project, file, start?, end?}  the shown window's file (lines only
//                                             when something is selected, 1-based)
//   {file: null}                              nothing to show
//   {status: string | null}                   a hint for the status line, or clear it
//
// Usage: node ide-bridge.mjs [state file] [settings file] [host]
//   "off" in the state file ends us, as does false for our host ("desktop" or
//   "cli") in the settings file's JSON.
// No dependencies, and no global WebSocket (Node < 22 lacks one).
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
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
      socket.on('error', () => this.onerror?.())
      this.onopen?.()
      // Frames that arrived with the upgrade response.
      if (head.length) this.read(head)
    })
    req.on('response', res => {
      res.resume()
      this.onerror?.()
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => this.onerror?.())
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

const readLocks = () => {
  let files = []
  try {
    files = fs.readdirSync(DIR).filter(f => f.endsWith('.lock'))
  } catch {
    return []
  }
  return files
    .map(f => {
      try {
        return { ...JSON.parse(fs.readFileSync(`${DIR}/${f}`, 'utf8')), port: f.slice(0, -5) }
      } catch {
        return undefined
      }
    })
    .filter(l => l && l.transport === 'ws' && !isVsCode(l) && isAlive(l.pid))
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

const describe = (lock, file) => ({ ide: lock.ideName, app: appOf(lock.pid), project: projectFor(file, lock), file })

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
// several (WebStorm and PyCharm, say).
const conns = new Map()
const latest = new Map()
const titles = new Map()
let source
let activePid
let isLeaving = false

const show = port => {
  source = port
  const sel = latest.get(port)
  if (sel) return emit(sel)
  emit({ file: null })
  void fromTitle(port)
}

// A window with no selection event since we connected: its title names the
// current file ("<project> – <file>"); find that among its open tabs, if only
// one tab has that name.
const fromTitle = async port => {
  const conn = conns.get(port)
  const name = (titles.get(port) ?? '').split(' – ').slice(1).join(' – ').trim()
  if (!conn || !name) return
  try {
    const res = await conn.call('tools/call', { name: 'get_all_opened_file_paths', arguments: {} })
    const paths = (res?.content ?? []).flatMap(c => (c.text ?? '').split('\n')).map(p => p.trim())
    const [file, ...others] = paths.filter(p => p.endsWith(`/${name}`))
    if (file && !others.length && source === port && !latest.has(port)) emit(describe(conn.lock, file))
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
  conns.set(lock.port, { key: `${lock.port}:${lock.authToken}`, ws, lock, call })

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
      return markReady()
    }
    if (answers.has(m.id)) {
      answers.get(m.id)(m)
      return answers.delete(m.id)
    }
    if (m.method === 'selection_changed') {
      activePid = lock.pid
      latest.set(lock.port, toSelection(m.params ?? {}, lock))
      show(lock.port)
    }
  }
  let isClosed = false
  const drop = () => {
    if (isClosed) return
    isClosed = true
    if (conns.get(lock.port)?.ws === ws) {
      conns.delete(lock.port)
      latest.delete(lock.port)
      titles.delete(lock.port)
    }
    if (source === lock.port) {
      source = undefined
      emit({ file: null })
    }
  }
  ws.onclose = drop
  ws.onerror = drop
}

const scan = () => {
  if (isLeaving) return
  const locks = readLocks()
  for (const lock of locks) {
    const conn = conns.get(lock.port)
    if (conn?.key === `${lock.port}:${lock.authToken}`) continue
    // A new IDE on this port: forget what the old one showed.
    conn?.ws.socket?.destroy()
    latest.delete(lock.port)
    titles.delete(lock.port)
    connect(lock)
  }
  for (const [port, conn] of conns) {
    if (!locks.some(l => l.port === port)) conn.ws.socket?.destroy()
  }
}

// The window shown is the IDE's front one: the plugin sends nothing when the
// person switches windows. macOS only, and it needs Accessibility access for
// the app that runs us; without it the latest event from any window shows.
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

const isDenied = err => /assistive access|not allowed/i.test(err.message)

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

let isFocusDenied = false
const trackFocus = async () => {
  try {
    const pid = await pickPid([...new Set([...conns.values()].map(c => c.lock.pid))])
    const title = pid === undefined ? undefined : await systemEvents(`name of front window of (first process whose unix id is ${pid})`)
    const match = title && [...conns].find(([, c]) => c.lock.pid === pid && isTitleOf(title, c))
    if (match) {
      const [port] = match
      const isNewTitle = titles.get(port) !== title
      titles.set(port, title)
      // Another window came to the front, or this one, still without an
      // event, now shows another file.
      if (port !== source || (isNewTitle && !latest.has(port))) show(port)
    }
  } catch (err) {
    if (isDenied(err)) {
      if (!isFocusDenied) {
        isFocusDenied = true
        print({ status: 'window switches not followed: allow Claude in System Settings > Privacy & Security > Accessibility' })
      }
      return setTimeout(trackFocus, FOCUS_RETRY_MS)
    }
    // Anything else (no window open, a window closing) clears up by itself.
  }
  if (isFocusDenied) {
    isFocusDenied = false
    print({ status: null })
  }
  setTimeout(trackFocus, FOCUS_MS)
}

// Close every connection with a handshake rather than dropping it: the
// plugin's cleanup of a dropped client can fail and leave it counted as
// connected, which leaves its Claude Code button inert.
const leave = () => {
  if (isLeaving) return
  isLeaving = true
  for (const { ws } of conns.values()) {
    try {
      ws.close()
    } catch {}
  }
  setTimeout(() => process.exit(0), 300)
}
process.on('SIGTERM', leave)
process.on('SIGINT', leave)

// A settings file being written, or written by hand with a typo, keeps us on:
// the mod reads it the same way, so it would only start us again.
const isHostOff = () => {
  if (!SETTINGS || !HOST || !fs.existsSync(SETTINGS)) return false
  try {
    return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))?.[HOST] === false
  } catch {
    return false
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
if (process.platform === 'darwin') setTimeout(trackFocus, FOCUS_MS)
