// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type DirectDecision = { question: string; options: string[]; recommendation?: string; reason?: string }
export type Clarification = { question: string; answer?: string }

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
  direct?: DirectDecision
  clarifications?: Clarification[]
  askPending?: boolean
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
/** `auto` covers decision cards and `autoDone` completion summaries, which run unless turned off. */
export type Settings = { needs: Model; done: Model; auto: boolean; autoDone?: boolean }

export function automatic(settings: Settings, kind: BoardItem['kind']): boolean {
  return kind === 'done' ? settings.autoDone !== false : settings.auto
}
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

export type DecisionActivity = {
  id: string
  at: number
  kind: 'reply' | 'selection' | 'dismissed'
  status: 'accepted' | 'verified' | 'unconfirmed' | 'notSent' | 'dismissed' | 'acknowledged'
  title: string
  project: string | null
  workspace: string
  question?: string
  answer?: string
  context?: { kind: 'summary' | 'chat' | 'terminal'; text: string }
  clarifications?: Clarification[]
  followUp?: { state: 'pending' | 'working' | 'waiting' | 'reported' | 'failed' | 'unknown'; text?: string; at: number }
  canOpen: boolean
}

export type Board = {
  settings?: Settings
  activity?: DecisionActivity[]
  activityUnavailable?: boolean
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
    'board.ask': { input: { key: string; text: string }; output: { accepted: boolean } }
    'board.reply': { input: { key: string; text: string }; output: { accepted: boolean } }
    'board.get': { output: Board }
    'board.refresh': { output: Board }
    /** The newest terminal lines of one item on the board. */
    'board.output': { input: { key: string }; output: { text: string } }
    /** Shows the item's session in Orca. */
    'board.open': { input: { key: string }; output: { opened: boolean } }
    /** Shows the local recipient of a decision from history. A closed chat resumes in a new terminal. */
    'board.openActivity': { input: { id: string }; output: { opened: boolean; reason?: 'missing' } }
    /** Hides a finished item until its agent changes state again. */
    'board.dismiss': { input: { key: string }; output: Board }
  }
  interface PluginPanelEvents {
    'board.changed': Board
  }
}
