// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type BoardItem = {
  /** Changes whenever the agent enters a new state, so a dismissed item can come back. */
  key: string
  /** `needs`: the agent stopped and needs a person. `done`: it finished its turn. */
  kind: 'needs' | 'done'
  title: string
  agent: string | null
  project: string | null
  workspace: string
  workspaceId: string
  terminalId: string | null
  since: number
}

export type Board = {
  items: BoardItem[]
  working: number
  /** Part of the workspaces could not be read, so items may be missing. */
  incomplete: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': { output: Board }
    'board.refresh': { output: Board }
    /** The newest terminal lines of one item on the board. */
    'board.output': { input: { key: string }; output: { text: string } }
    /** Shows the item's session in Orca. */
    'board.open': { input: { key: string }; output: { opened: boolean } }
    /** Hides a finished item until its agent changes state again. */
    'board.dismiss': { input: { key: string }; output: Board }
  }
  interface PluginPanelEvents {
    'board.changed': Board
  }
}
