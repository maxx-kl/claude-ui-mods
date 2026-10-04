export type IdeRef = {
  /** The IDE the selection is in, as its lock file names it ("WebStorm"). */
  ide?: string
  /** The IDE's .app bundle path, to bring it forward. */
  app?: string
  /** Absolute path of the IDE project (window) the file belongs to. */
  project?: string
  /** Absolute path of the file in the IDE editor. */
  file: string
  /** 1-based first selected line; absent when nothing is selected. */
  start?: number
  /** 1-based last selected line; absent when nothing is selected. */
  end?: number
}

declare module 'claude-code' {
  interface PluginState {
    'ide-ref': { current: IdeRef | null; isHidden: boolean; isHostOff: boolean }
  }
}
