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
  chatTitle?: string | null
  sessionId?: string | null
  orcaSessionId?: string
  report?: Report
  analyzing?: boolean
  analysisError?: string
  waitingPreview?: string
  decisionQuestion?: string
  prompt?: { kind: 'question' | 'approval' | 'unknown'; text: string; options: string[]; labels?: string[] }
  selection?: { question: string; answer: string }
  canReply?: boolean
  since: number
}

export type Model = { provider: 'claude' | 'codex'; name: string; effort?: string }
export type CatalogModel = {
  id: string
  label: string
  efforts?: { value: string; label: string }[]
  defaultEffort?: string
}
export type ModelCatalog = Record<Model['provider'], CatalogModel[]>
export type Settings = { needs: Model; done: Model; auto: boolean }
export type Report = {
  summary: string
  question: string
  recommendation: string
  options: string[]
  verification: string
  followUp: string
  git: string
  model: string
}

export type Board = {
  settings?: Settings
  items: BoardItem[]
  working: number
  /** Part of the workspaces could not be read, so items may be missing. */
  incomplete: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'board.models': { output: ModelCatalog }
    'board.settings': { input: Settings; output: Board }
    'board.analyze': { input: { key: string }; output: Board }
    'board.choices': { input: { key: string }; output: Board }
    'board.choose': { input: { key: string; question: string; options: string[]; index: number }; output: { accepted: boolean } }
    'board.reply': { input: { key: string; text: string }; output: { accepted: boolean } }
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
