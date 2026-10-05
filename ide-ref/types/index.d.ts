export type IdeRef = {
  /** The IDE the selection is in, as its lock file names it ("WebStorm"). */
  ide?: string
  /** The IDE's .app bundle path, to bring it forward. */
  app?: string
  /** Absolute path of the IDE project (window) the file belongs to. */
  project?: string
  /** The window's plugin port: which connection the selection came from. */
  port?: string
  /** Absolute path of the file in the IDE editor. */
  file: string
  /** 1-based first selected line; absent when nothing is selected. */
  start?: number
  /** 1-based last selected line; absent when nothing is selected. */
  end?: number
}

/** An IDE window, or an IDE, without a selection: what the waiting band names. */
export type IdeWindow = {
  /** The IDE, as its lock file names it ("WebStorm"). */
  ide?: string
  /** The IDE's .app bundle path, to bring it forward. */
  app?: string
  /** The window's first project folder; absent for an IDE as a whole. */
  project?: string
  /** The window's plugin port; absent for an IDE as a whole. */
  port?: string
}

/** One JetBrains project window the bridge found, as its `connections` line reports it. */
export type IdeConnection = {
  /** The IDE, as its lock file names it ("WebStorm"). */
  ide?: string
  /** The window's first project folder. */
  project?: string
  /** The plugin's local WebSocket port. */
  port: string
  /** A failed one is retried, and stays failed until it connects. */
  state: 'connecting' | 'connected' | 'failed'
  /** Why the last try failed. */
  error?: string
  /** A connected window's open files (its editor tabs), absolute, in tab order. */
  tabs?: string[]
}

/** The bridge's last `connections` line. */
export type IdeConnections = {
  connections: IdeConnection[]
  /** Lock files in ~/.claude/ide, followed or not. */
  locks: number
  /** Lock files left out: VS Code-based editors, IDEs that have quit, unreadable or not WebSocket. */
  skipped: { vscode: number; dead: number; invalid: number }
  /** The IDE used last, of the connected ones. */
  front?: IdeWindow
}

/** How the mod's bridge process is doing, for /ide-ref status. */
export type BridgeState = {
  /**
   * off: ide-ref is off here or everywhere; headless: nothing shows the
   * session (a -p run, an agent); failed: `error` says why (it is retried).
   */
  state: 'starting' | 'running' | 'failed' | 'off' | 'headless'
  /** The Node.js the bridge runs on, and its version. */
  node?: string
  nodeVersion?: string
  /** What stopped it last. */
  error?: string
  /** The bridge's own status-line hint (a macOS permission), if any. */
  hint?: string
}

declare module 'claude-code' {
  interface PluginState {
    'ide-ref': {
      current: IdeRef | null
      frontWindow: IdeWindow | null
      isHidden: boolean
      isHostOff: boolean
      connections: IdeConnections | null
      bridge: BridgeState
    }
  }
}
