// Collects every agent session that waits on a person. Read-only towards terminals: the manifest
// does not ask for `terminal:send`, so Orca refuses any attempt to type into one.
import { focusChat, listChats, modelCatalog } from './chat'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Board, BoardItem, DecisionActivity, DirectDecision, Settings, Model, Report } from './protocol'
import { readDirect, readClarification } from './direct'
import { clarificationText, threadStore, validExchanges, type Thread } from './threads'
import { readResult, validTracking, type Tracking } from './results'
import { automatic } from './protocol'
import { validEffort } from './effort'
import { findResumable } from './resume'
import { analyze, redact } from './analysis'
import { readAnswer, readChat, replyChat, pendingPrompt, selectionAnchor, verifySelection, selectionApplies } from './conversation'
import { readChoices, clickChoice, matchesLabels } from './choices'

const defaults: Settings = {
  needs: { provider: 'claude', name: '' },
  done: { provider: 'claude', name: '' },
  auto: true
}

function validSettings(value: unknown): value is Settings {
  const settings = value as Settings
  const validModel = (model?: Model) =>
    (model?.provider === 'claude' || model?.provider === 'codex') &&
    validEffort(model.provider, model.effort) &&
    typeof model.name === 'string' && /^(?:[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,99})?$/.test(model.name)
  return typeof settings?.auto === 'boolean' && ['boolean', 'undefined'].includes(typeof settings.autoDone) &&
    validModel(settings.needs) && validModel(settings.done)
}

const defaultsServices = { readResult, readDirect, readClarification, analyze, readAnswer, readChat, replyChat, listChats, pendingPrompt, selectionAnchor, verifySelection, selectionApplies, readChoices, clickChoice, focusChat, findResumable }
type Services = typeof defaultsServices
type Workspace = { path: string; worktreeId: string }
type Selection = NonNullable<BoardItem['selection']>
type Analysis = { analyzing?: boolean; report?: Report; analysisError?: string }
type ActivityTarget = { workspaceId: string; worktreeId: string; orcaSessionId: string }
type StoredDecision = { entry: DecisionActivity; target?: ActivityTarget; tracking?: Tracking; resultChecked?: true }
type FollowUp = NonNullable<DecisionActivity['followUp']>
type Inventory = Awaited<ReturnType<typeof listChats>>
type CompletionContext = NonNullable<DecisionActivity['context']>
let stop: (() => void) | undefined

const DISMISSED = 'dismissed'
const ACTIVITY = 'decisionActivity'
const ACTIVITY_LIMIT = 20
const TRACKING_WINDOW = 24 * 60 * 60 * 1000
const RESULT_RETRIES = [1500, 4000, 10000, 30000, 90000]
// Leave room for the current board in Orca's event payload.
const ACTIVITY_BYTES = 48 * 1024
const CONTEXT_LIMIT = 1500
const DEBOUNCE_MS = 400
const PARALLEL = 4
const READ_LINES = 80
const SHOWN_LINES = 20
/** How long a finished chat stays on the board once its workspace is inactive. */
const INACTIVE_DONE_MS = 24 * 60 * 60 * 1000
/** Opening a chat or restarting Orca moves its timestamp by some milliseconds without a new turn. */
const SAME_TURN_MS = 1000
const DISMISSED_LIMIT = 300

let timer: ReturnType<typeof setTimeout> | undefined

// A card key is "<session>@<state>@<time>". The session is Orca's session ID for
// chats, never the title; state and time only tell one turn of it from the next.
const sessionOf = (key: string) => key.replace(/@[^@]*@[^@]*$/, '')

/** Keeps the key a finished turn already has when only its timestamp shifted. New questions can follow fast, so those never match. */
function turnKey(session: string, state: string, at: number, known: Map<string, string[]>): string {
  const turn = `${session}@${state}@`
  const same = state === 'done' && known.get(session)?.find((key) =>
    key.startsWith(turn) && Math.abs(Number(key.slice(turn.length)) - at) <= SAME_TURN_MS)
  return same || turn + at
}

async function dismissedKeys(orca: OrcaWorkerApi): Promise<string[]> {
  const value = await orca.storage.get(DISMISSED)
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : []
}

function validDecision(value: unknown): value is StoredDecision {
  const record = value as StoredDecision | null
  const entry = record?.entry
  const target = record?.target
  const context = entry?.context
  const result = entry?.followUp
  return !!entry && typeof entry.id === 'string' && typeof entry.at === 'number' && Number.isFinite(new Date(entry.at).getTime()) &&
    ['reply', 'selection', 'dismissed'].includes(entry.kind) &&
    ['accepted', 'verified', 'unconfirmed', 'notSent', 'dismissed', 'acknowledged'].includes(entry.status) &&
    typeof entry.title === 'string' && (entry.project === null || typeof entry.project === 'string') &&
    typeof entry.workspace === 'string' && (entry.question === undefined || typeof entry.question === 'string') &&
    (entry.clarifications === undefined || validExchanges(entry.clarifications)) &&
    (result === undefined || (!!result && ['pending', 'working', 'waiting', 'reported', 'failed', 'unknown'].includes(result.state) &&
      Number.isFinite(new Date(result.at).getTime()) && (result.text === undefined || typeof result.text === 'string'))) &&
    (record?.tracking === undefined || validTracking(record.tracking)) &&
    (entry.answer === undefined || typeof entry.answer === 'string') &&
    (context === undefined || (entry.status === 'acknowledged' && !!context &&
      ['summary', 'chat', 'terminal'].includes(context.kind) && typeof context.text === 'string' &&
      !!context.text.trim() && context.text.length <= CONTEXT_LIMIT)) &&
    (target === undefined || (!!target && typeof target.workspaceId === 'string' &&
      typeof target.worktreeId === 'string' && typeof target.orcaSessionId === 'string'))
}

function completionExcerpt(kind: CompletionContext['kind'], content: string): CompletionContext | undefined {
  const filtered = redact(content)
  const text = (kind === 'terminal' ? tail(filtered.split('\n')) : filtered).trim()
  if (!text) return
  if (text.length <= CONTEXT_LIMIT) return { kind, text }
  const limit = CONTEXT_LIMIT - 2
  return { kind, text: kind === 'terminal' ? '…\n' + text.slice(-limit) : text.slice(0, limit) + '\n…' }
}

function recentActivity(records: StoredDecision[]): StoredDecision[] {
  const kept: StoredDecision[] = []
  const encoder = new TextEncoder()
  let bytes = 2 // JSON array brackets
  for (const record of records.sort((a, b) => b.entry.at - a.entry.at).slice(0, ACTIVITY_LIMIT)) {
    bytes += encoder.encode(JSON.stringify(record)).length + 1
    if (bytes > ACTIVITY_BYTES) break
    kept.push(record)
  }
  return kept
}

/** The last lines with text, without the blank rows a terminal pads its screen with. */
export function tail(lines: readonly string[], count = SHOWN_LINES): string {
  return lines
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(-count)
    .join('\n')
}

// A completed chat turn can still end in a direct request for a decision.
// Restrict this heuristic to a short, unquoted question near the end.
export function decisionQuestion(message?: string | null): string | undefined {
  const line = message?.trimEnd().split('\n').at(-1)?.trim()
  if (!line) return
  return closingQuestion(line) ?? askedQuestion(message!)
}

function closingQuestion(line: string): string | undefined {
  if (line.length > 400 || /^[>|`"“‘']/.test(line)) return
  const question = line.replace(/\*\*|__/g, '').split(/(?<=[.!?])\s+/).at(-1)!.trim()
  if (/^(?:예시|예제|예를 들어|질문 예|가령|example:|e\.g\.:|[>“‘"'])/i.test(question)) return
  if (/[?？]$/.test(question) ||
      /(?:알려|말씀해|선택해|답해|답변해|입력해|정해|골라)\s*(?:주세요|주십시오|주시면 됩니다)[.!]?$/.test(question)) return question
}

/**
 * A question the agent asked just before its closing words, such as options or
 * a note. Only wording that asks the user to decide counts here, since a closing
 * paragraph may also quote or discuss a question.
 */
function askedQuestion(message: string): string | undefined {
  const blocks = message.replace(/^```[\s\S]*?^```/gm, '').trim().split(/\n\s*\n/)
  const isList = (block: string) => /^\s*(?:[-*•]|\d+[.)])\s/.test(block)
  let from = blocks.length - 1
  while (from > 0 && isList(blocks[from]!)) from -= 1
  const lines = blocks.slice(from).join('\n').split('\n').map(line => line.trim())
  for (const line of lines.reverse()) {
    if (!line || /^(?:[>|]|#{1,6}\s)/.test(line)) continue
    const sentences = line.replace(/\*\*|__/g, '').replace(/^(?:[-*•]|\d+[.)])\s+/, '').split(/(?<=[.!?？])\s+/)
    for (const sentence of sentences.reverse()) {
      const question = sentence.trim()
      if (question.length > 400 || /^(?:예시|예제|예를 들어|질문 예|가령|example:|e\.g\.:|[“‘"'`(])/i.test(question)) continue
      if (/(?:까요|시겠어요|시겠습니까|실래요)[?？]$/.test(question) ||
          /^(?:should i|shall i|do you want|would you like|want me to|which)\b.*\?$/i.test(question)) return question
    }
  }
}

async function collect(orca: OrcaWorkerApi, listChats: Services['listChats'], paths: Map<string, Workspace>,
  completions: Map<string, CompletionContext>, threads: ReturnType<typeof threadStore>,
  known: Map<string, string[]>,
  closingQuestionOf: (key: string, orcaSessionId: string, preview?: string | null) => Promise<string | undefined>): Promise<{ board: Board; inventory: Inventory; turns: Map<string, string> }> {
  const list = await orca.host.call('workspace.list', { includeStatus: true })
  let incomplete = list.truncated || list.statusTruncated === true
  const pending = [...list.workspaces]
  const items: BoardItem[] = []
  /** The current turn of every session seen, listed on the board or not. */
  const turns = new Map<string, string>()
  let working = 0
  let chats: ReturnType<typeof listChats> | undefined
  // Without the chat list, cards may be missing: keep their dismissals.
  const inventory = () => chats ??= listChats().catch(() => {
    incomplete = true
    return []
  })

  async function drain(): Promise<void> {
    for (let entry = pending.shift(); entry; entry = pending.shift()) {
      try {
        const local = !entry.hostId || entry.hostId === 'local'
        // A workspace with only chats turns inactive as soon as they finish, so
        // its status cannot tell whether an answer waits there. The chat list can.
        const inactive = entry.status?.terminalCount === 0 && entry.status.state === 'inactive'
        if (inactive && !local) continue
        const { agents } = inactive ? { agents: [] } : await orca.host.call('agents.list', { workspaceId: entry.id })
        // Native chats in agents.list have no title, and their provider session IDs
        // differ from Orca's IDs. Use one complete CLI inventory per refresh instead
        // of guessing matches by title or timestamps.
        const worktreeId = entry.id.startsWith('folder:') ? entry.id : `${entry.projectId}::${entry.path}`
        if (local) paths.set(entry.id, { path: entry.path, worktreeId })
        const needsInventory = local && agents.some((agent) => !agent.terminalId && !agent.title)
        const rows = needsInventory || inactive
          ? (await inventory()).filter((row) =>
              (!row.hostId || row.hostId === 'local') && row.worktreeId === worktreeId)
          : []
        // A missing CLI inventory must not reset dismissals or trigger bulk AI
        // calls when the same sessions later reappear with Orca IDs.
        if (needsInventory && !rows.length) incomplete = true
        const sessions: (typeof agents[number] & { orcaSessionId?: string; lastAssistantMessage?: string | null })[] = rows.length
          ? [
              ...agents.filter((agent) => agent.terminalId),
              ...rows.map((row) => ({
                terminalId: null, agent: row.agent, title: row.title, state: row.state,
                stateStartedAt: row.updatedAt, orcaSessionId: row.orcaSessionId, lastAssistantMessage: row.lastAssistantMessage
              }))
            ]
          : agents
        for (const agent of sessions) {
          const identity = agent.orcaSessionId ?? agent.terminalId ?? agent.sessionId ?? `${entry.id}/${agent.title ?? ''}`
          const key = turnKey(identity, agent.state, agent.stateStartedAt, known)
          turns.set(identity, key)
          if (agent.state === 'working') {
            working += 1
            if (!threads.find({ workspaceId: entry.id, orcaSessionId: agent.orcaSessionId })) continue
          }
          const question = agent.state === 'done' && agent.orcaSessionId
            ? await closingQuestionOf(key, agent.orcaSessionId, agent.lastAssistantMessage) : undefined
          if (inactive && agent.state === 'done' && Date.now() - agent.stateStartedAt > INACTIVE_DONE_MS &&
              !question && !agent.lastAssistantMessage?.trimStart().startsWith('[orca-decision]') &&
              !threads.find({ workspaceId: entry.id, orcaSessionId: agent.orcaSessionId })) continue
          if (agent.state === 'done' && agent.orcaSessionId && agent.lastAssistantMessage) {
            const context = completionExcerpt('chat', agent.lastAssistantMessage)
            if (context) completions.set(key, context)
          }
          items.push({
            key,
            ...(agent.state === 'working' ? { askPending: true } : {}),
            kind: agent.state === 'done' && !question ? 'done' : 'needs',
            ...(question ? { decisionQuestion: question } : {}),
            ...(agent.state === 'waiting' && agent.lastAssistantMessage?.trim()
              ? { waitingPreview: agent.lastAssistantMessage.trim().slice(-400) } : {}),
            title: agent.task?.title || agent.title || agent.agent || '이름 없는 세션',
            agent: agent.agent,
            project: entry.project ?? null,
            workspace: entry.name,
            workspaceId: entry.id,
            terminalId: agent.terminalId,
            ...(agent.terminalId ? {} : {
              chatTitle: agent.title, sessionId: agent.sessionId ?? null, ...(agent.orcaSessionId ? { orcaSessionId: agent.orcaSessionId } : {})
            }),
            canReply: !!agent.orcaSessionId && (agent.state === 'waiting' || agent.state === 'done'),
            since: agent.stateStartedAt
          })
        }
      } catch (error) {
        incomplete = true
        orca.log(`agents.list failed for ${entry.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, drain))

  return { board: { items, working, incomplete }, inventory: chats ? await chats : [], turns }
}

export default function activate(orca: OrcaWorkerApi): void {
  setupBoard(orca)
}

export function setupBoard(orca: OrcaWorkerApi, overrides: Partial<Services> = {}): void {
  const services = { ...defaultsServices, ...overrides }
  const threads = threadStore(orca)
  const directChecks = new Map<string, DirectDecision | undefined>()
  /** What each finished turn asked, read once from its whole answer. */
  const questions = new Map<string, string | undefined>()
  const asking = new Set<string>()
  // Keep the verified receipt through the intervening working state, then bind
  // it to just the first completion for this session.
  const receipts = new Map<string, { selection: Selection; doneKey?: string }>()
  let choosing: Promise<boolean> | undefined
  let loading = false
  let settings = defaults
  let activity: StoredDecision[] = []
  let activityLoaded = false
  let activityUnavailable = false
  let activitySerial = 0
  const resultRetries = new Map<string, { attempts: number; after: number }>()
  let resultTimer: ReturnType<typeof setTimeout> | undefined
  const settingsReady = orca.storage.get('settings').then((value) => {
    if (validSettings(value)) settings = value
  }).catch(() => {
    // The saved choice may be off, so never send anything on a guess.
    settings = { ...defaults, auto: false, autoDone: false }
    orca.log('AI 설정을 읽지 못해 자동 분석을 껐습니다.')
  })
  const activityReady = loadActivity()
  const ready = Promise.all([settingsReady, activityReady, threads.ready])
  let activityWrites = activityReady
  let dismissWrites = Promise.resolve()
  let paths = new Map<string, Workspace>()
  let completions = new Map<string, CompletionContext>()
  const replies = new Set<string>()
  let hiddenCards = new Set<string>()
  const analyses = new Map<string, Analysis>()
  const queue: Array<() => Promise<void>> = []
  let active = 0
  let stopped = false
  stop = () => {
    stopped = true
    clearTimeout(resultTimer)
    queue.length = 0
    analyses.clear()
  }
  let all: Board | null = null
  let running: Promise<Board> | null = null
  let stale = false

  function withDismissals<T>(operation: () => Promise<T>): Promise<T> {
    const update = dismissWrites.then(operation)
    dismissWrites = update.then(() => {}, () => {})
    return update
  }

  async function loadActivity(): Promise<void> {
    try {
      const saved = await orca.storage.get(ACTIVITY)
      const valid = Array.isArray(saved) ? saved.filter(validDecision) : []
      activity = recentActivity([...activity, ...valid])
      activityLoaded = true
      activityUnavailable = false
      // This load runs inside the activity write queue. Only migrate a fully readable history.
      if (Array.isArray(saved) && valid.length === saved.length && valid.length > ACTIVITY_LIMIT && activity.length) {
        await orca.storage.set(ACTIVITY, activity).catch(() => {
          activityUnavailable = true
          orca.log('최근 결정 기록을 정리하지 못했습니다.')
        })
      }
    } catch {
      activityUnavailable = true
      orca.log('최근 결정 기록을 읽지 못했습니다.')
    }
  }

  // Follow-up reads happen outside this queue. Merge by record identity so
  // a delayed response cannot undo a concurrent reply or revive an evicted row.
  function saveActivity(update: () => StoredDecision[]) {
    activityWrites = activityWrites.then(async () => {
      if (!activityLoaded) await loadActivity()
      const updated = recentActivity(update())
      if (!updated.length) {
        activityUnavailable = true
        return
      }
      activity = updated
      if (activityLoaded) {
        await orca.storage.set(ACTIVITY, activity)
        activityUnavailable = false
      }
    }).catch(() => {
      activityUnavailable = true
      orca.log('최근 결정 기록을 저장하지 못했습니다.')
    })
    return activityWrites
  }

  function recordDecision(item: BoardItem, at: number,
    decision: Pick<DecisionActivity, 'kind' | 'status' | 'question' | 'answer' | 'context'>,
    tracking?: Tracking): Promise<void> {
    const { workspaceId, orcaSessionId } = item
    const worktreeId = paths.get(workspaceId)?.worktreeId
    const target = orcaSessionId && worktreeId ? { workspaceId, worktreeId, orcaSessionId } : undefined
    return saveActivity(() => {
      let id: string
      do { id = `${at}-${++activitySerial}` } while (activity.some(record => record.entry.id === id))
      const entry: DecisionActivity = {
        id, at, ...decision, ...(item.clarifications ? { clarifications: item.clarifications } : {}),
        title: (item.chatTitle || item.title).slice(0, 300),
        project: item.project?.slice(0, 300) ?? null, workspace: item.workspace.slice(0, 300), canOpen: !!target
      }
      const record: StoredDecision = { entry, ...(target ? { target } : {}) }
      if (tracking && target) {
        record.tracking = tracking
        entry.followUp = { state: 'pending', at }
      }
      return [record, ...activity]
    }).then(() => {
      // The answer itself has already been attempted. A panel update is best effort.
      try {
        if (all) orca.panels.post('board.changed', visible(all))
      } catch {
        orca.log('최근 결정 기록을 표시하지 못했습니다.')
      }
    })
  }

  async function updateResults(board: Board, inventory: Inventory) {
    clearTimeout(resultTimer)
    await activityWrites
    const now = Date.now()
    const changes = new Map<StoredDecision, FollowUp>()
    const checked = new Set<string>()
    const pending = new Set<string>()
    let nextCheck = Infinity

    function retry(record: StoredDecision) {
      const { id } = record.entry
      const attempts = resultRetries.get(id)?.attempts ?? 0
      const delay = RESULT_RETRIES[attempts]
      if (delay === undefined) {
        changes.set(record, { state: 'unknown', at: now })
        return
      }
      resultRetries.set(id, { attempts: attempts + 1, after: Date.now() + delay })
      nextCheck = Math.min(nextCheck, delay)
      pending.add(id)
    }

    const reads: Array<() => Promise<void>> = []
    for (const record of activity) {
      const { entry, target, tracking } = record
      if (!target || !((entry.kind === 'reply' && entry.status === 'accepted') ||
        (entry.kind === 'selection' && entry.status === 'verified'))) continue
      const { workspaceId, worktreeId, orcaSessionId } = target
      const superseded = checked.has(orcaSessionId)
      checked.add(orcaSessionId)
      const remaining = entry.at + TRACKING_WINDOW - now
      // Legacy replies have no receipt ID. Only the full transcript can prove
      // them, and only when a corresponding decision and answer were recorded.
      // Older workers dropped the receipt after exhausting retries. Check those
      // rows once, only if the session hasn't advanced since the failed lookup.
      const recover = entry.followUp?.state === 'unknown' && !record.resultChecked
      const legacy = (!entry.followUp || recover) && !tracking && entry.kind === 'reply' && entry.question && entry.answer
      if (!legacy && !tracking) continue
      if (remaining <= 0 || superseded) {
        if (tracking) changes.set(record, { state: 'unknown', at: now })
        continue
      }
      // Refresh events from unrelated chats must not consume the retry budget.
      const retryAfter = resultRetries.get(entry.id)?.after
      if (retryAfter && retryAfter > now) {
        nextCheck = Math.min(nextCheck, retryAfter - now, remaining)
        pending.add(entry.id)
        continue
      }
      const matches = inventory.filter(chat => chat.orcaSessionId === orcaSessionId)
      const chat = matches[0]
      if (legacy && (!chat || chat.state !== 'done' || chat.updatedAt <= entry.at)) continue
      if (recover && chat && chat.updatedAt > entry.followUp!.at) continue
      if (!chat || !paths.has(workspaceId)) {
        retry(record)
        continue
      }
      if (matches.length !== 1 || (chat.hostId && chat.hostId !== 'local') ||
          chat.worktreeId !== worktreeId || paths.get(workspaceId)?.worktreeId !== worktreeId) {
        changes.set(record, { state: 'unknown', at: now })
        continue
      }
      const proof = tracking ?? { since: entry.at }
      if (chat.updatedAt <= proof.since) {
        nextCheck = Math.min(nextCheck, remaining)
        continue
      }
      if (chat.state !== 'done') {
        const state = chat.state === 'working' ? 'working' : 'waiting'
        if (entry.followUp?.state !== state) changes.set(record, { state, at: now })
        nextCheck = Math.min(nextCheck, remaining)
        continue
      }
      const item = board.items.find(row => row.orcaSessionId === orcaSessionId &&
        row.workspaceId === workspaceId && row.since === chat.updatedAt)
      if (!item) {
        retry(record)
        continue
      }
      reads.push(async () => {
        try {
          changes.set(record, await services.readResult(item, entry, proof))
        } catch {
          retry(record)
        }
      })
    }
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let read = reads.shift(); read; read = reads.shift()) await read()
    }))
    for (const id of resultRetries.keys()) if (!pending.has(id)) resultRetries.delete(id)
    if (!stopped && Number.isFinite(nextCheck)) resultTimer = setTimeout(schedule, nextCheck)
    if (!changes.size) return
    await saveActivity(() => activity.map(record => {
      const followUp = changes.get(record)
      if (!followUp) return record
      const active = followUp.state === 'working' || followUp.state === 'waiting'
      return {
        entry: { ...record.entry, followUp }, target: record.target,
        ...(followUp.state === 'unknown' ? { resultChecked: true as const } : {}),
        ...(active && record.tracking ? { tracking: record.tracking } : {})
      }
    }))
  }

  function visible(board: Board): Board {
    const items = board.items
      .filter((item) => !hiddenCards.has(item.key))
      .map((item) => ({ ...item, ...analyses.get(item.key), canReply: !!item.canReply && !item.prompt && !replies.has(item.key) }))
    return { ...board, items, settings, activity: activity.map(({ entry, target }) => ({ ...entry, canOpen: !!target })), activityUnavailable }
  }

  async function publish(board: Board): Promise<Board> {
    const shown = visible(board)
    const waiting = shown.items.filter((item) => item.kind === 'needs' && !item.askPending).length
    orca.panels.post('board.changed', shown)
    // The status bar exists only in the desktop app; the board works without it.
    await orca.host
      .call('statusBar.update', { id: 'waiting', text: `내 결정 ${waiting}`, tone: waiting ? 'warning' : 'neutral' })
      .catch((error: unknown) => orca.log(`statusBar.update failed: ${String(error)}`))
    return shown
  }

  async function evidence(item: BoardItem, count = SHOWN_LINES): Promise<string> {
    if (item.orcaSessionId) return services.readChat(item)
    if (!item.terminalId) return ''
    const { lines } = await orca.host.call('terminal.read', { terminalId: item.terminalId, maxLines: READ_LINES })
    return tail(lines, count)
  }

  async function terminalCompletion({ terminalId, workspaceId, agent, since }: BoardItem) {
    if (!terminalId) return
    const stillCompleted = async () => {
      const matches = (await orca.host.call('agents.list', { workspaceId })).agents.filter(row => row.terminalId === terminalId)
      const [current] = matches
      return matches.length === 1 && current?.state === 'done' && current.stateStartedAt === since && current.agent === agent
    }
    try {
      if (!await stillCompleted()) return
      const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: READ_LINES })
      if (await stillCompleted()) return completionExcerpt('terminal', lines.join('\n'))
    } catch {
      // A missing terminal or stale turn must not prevent acknowledgment.
    }
  }

  function drainQueue(): void {
    while (queue.length && active < 2) {
      active++
      void queue.shift()!().catch(() => orca.log('분석 결과를 표시하지 못했습니다.')).finally(() => {
        active--
        drainQueue()
      })
    }
  }

  function enqueue(item: BoardItem): void {
    const { key, kind } = item
    if (analyses.get(key)?.analyzing) return
    const job = { analyzing: true }
    const model = settings[kind]
    analyses.set(key, job)
    queue.push(async () => {
      if (analyses.get(key) !== job) return
      let result: Analysis
      try {
        let text = await evidence(item, READ_LINES)
        if (item.prompt?.options.length) text += '\n[실제 선택지] ' + JSON.stringify(item.prompt.options)
        if (analyses.get(key) !== job) return
        result = text.trim()
          ? { report: await services.analyze({ kind, text, model, path: paths.get(item.workspaceId)?.path,
              ...(item.selection ? { selection: item.selection } : {}) }) }
          : { analysisError: '요약할 대화 또는 출력이 없습니다.' }
      } catch {
        result = { analysisError: '분석하지 못했습니다. 세션 출력과 CLI 로그인, 모델과 추론 강도를 확인해 주세요.' }
      }
      // A refresh, dismissal or model change may have invalidated this result.
      if (analyses.get(key) !== job) return
      analyses.set(key, result)
      await publish(all!)
    })
  }

  async function isActive(item: BoardItem) {
    return (await orca.host.call('workspace.readContext', {}))?.workspaceId === item.workspaceId
  }

  function applyThread(item: BoardItem, thread: Thread, answer?: string) {
    item.kind = 'needs'
    item.decisionQuestion = thread.decision
    if (thread.direct) item.direct = thread.direct
    item.clarifications = thread.exchanges.slice()
    if (answer) {
      const last = item.clarifications.at(-1)!
      item.clarifications[item.clarifications.length - 1] = { ...last, answer }
    } else {
      item.askPending = true
      item.canReply = false
    }
  }

  async function closeThread(id: string) {
    await threads.replace(id).catch(() => orca.log('되묻기 기록을 정리하지 못했습니다.'))
  }

  async function readDecision(item: BoardItem, preview?: CompletionContext) {
    const thread = threads.find(item)
    const previous = all?.items.find(entry => entry.key === item.key && entry.workspaceId === item.workspaceId)
    if (thread && (item.askPending || item.since >= thread.since)) {
      if (item.askPending || item.since === thread.since) {
        applyThread(item, thread)
        return
      }
      try {
        const answer = previous?.clarifications?.at(-1)?.answer ??
          await services.readClarification(item, clarificationText(thread))
        if (answer) {
          applyThread(item, thread, completionExcerpt('chat', answer)?.text)
          return
        }
      } catch {
        applyThread(item, thread)
        return
      }
      // A different user message or a fresh decision supersedes this exchange.
      if (threads.find(item) === thread) await closeThread(thread.session)
    }
    if (!preview?.text.startsWith('[orca-decision]')) return
    try {
      const direct = directChecks.has(item.key) ? directChecks.get(item.key) : await services.readDirect(item)
      directChecks.set(item.key, direct)
      if (direct) {
        item.kind = 'needs'
        item.direct = direct
        item.decisionQuestion = direct.question
      }
    } catch {
      // Retry transient transcript reads on the next refresh.
      item.canReply = false
    }
  }

  async function enrich(item: BoardItem, preview?: CompletionContext) {
    const id = item.orcaSessionId
    if (!id) return
    if (item.kind === 'done' || item.decisionQuestion || item.askPending) {
      await readDecision(item, preview)
      if (item.askPending) return
    }
    const receipt = receipts.get(id)
    if (item.kind === 'done' || item.decisionQuestion) {
      if (!receipt) return
      if (receipt.doneKey === item.key) item.selection = receipt.selection
      else if (!receipt.doneKey && await services.selectionApplies(item, receipt.selection.question).catch(() => false)) {
        receipt.doneKey = item.key
        item.selection = receipt.selection
      } else receipts.delete(id)
      return
    }
    if (receipt && !replies.has(item.key)) receipts.delete(id)
    const previous = all?.items.find(entry => entry.orcaSessionId === id && entry.chatTitle === item.chatTitle &&
      entry.kind === 'needs' && !entry.decisionQuestion && entry.canReply === item.canReply)
    if (previous && previous.since === item.since && previous.prompt?.kind !== 'unknown') {
      item.key = previous.key
      if (previous.prompt) item.prompt = previous.prompt
      return
    }
    const prompt = await services.pendingPrompt(item).catch(() => ({ kind: 'unknown' as const, text: '', options: [] }))
    if (!prompt) return
    item.prompt = prompt
    // Tool activity can bump updatedAt without changing the outstanding question.
    // Keep its UI/analysis identity, but always use the new timestamp on submission.
    if (prompt.kind === 'question' && previous?.prompt?.kind === 'question' &&
        previous.prompt.text === prompt.text && JSON.stringify(previous.prompt.labels) === JSON.stringify(prompt.labels)) {
      item.key = previous.key
      item.prompt = previous.prompt
      return
    }
    if (prompt.kind === 'question' && item.canReply && item.chatTitle && await isActive(item).catch(() => false)) {
      const options = await services.readChoices(item.chatTitle, prompt.text, () => isActive(item), false).catch(() => [])
      if (matchesLabels(prompt.labels, options)) prompt.options = options
    }
  }

  // The list cuts answers to 200 characters, which usually drops the question.
  async function closingQuestionOf(key: string, orcaSessionId: string, preview?: string | null) {
    if (questions.has(key)) return questions.get(key)
    try {
      const question = decisionQuestion(await services.readAnswer(orcaSessionId) ?? preview)
      questions.set(key, question)
      return question
    } catch {
      // Judge by the preview for now and read the answer on the next refresh.
      return decisionQuestion(preview)
    }
  }

  async function run(): Promise<Board> {
    await ready
    let board: Board
    let inventory: Inventory
    let nextPaths: Map<string, Workspace>
    let nextCompletions: Map<string, CompletionContext>
    let turns: Map<string, string>
    do {
      stale = false
      nextPaths = new Map()
      nextCompletions = new Map()
      const known = new Map<string, string[]>()
      for (const key of [...await dismissedKeys(orca), ...(all?.items ?? []).map(item => item.key)]) {
        known.set(sessionOf(key), [...known.get(sessionOf(key)) ?? [], key])
      }
      const collected = await collect(orca, services.listChats, nextPaths, nextCompletions, threads, known, closingQuestionOf)
      turns = collected.turns
      board = collected.board
      inventory = collected.inventory
      // A fast completion can race the UI confirmation. Do not summarize until
      // the click receipt has either matched or failed.
      if (choosing) await choosing.catch(() => false)
      const pending = board.items.filter(item => item.orcaSessionId)
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let item = pending.shift(); item; item = pending.shift()) await enrich(item, nextCompletions.get(item.key))
      }))
    } while (stale)
    // Needs a person first and longest wait on top; finished ones newest first.
    board.items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'needs' ? -1 : 1
      return a.kind === 'needs' ? a.since - b.since : b.since - a.since
    })
    const live = new Set(board.items.map(item => item.key))
    for (const key of directChecks.keys()) if (!live.has(key)) directChecks.delete(key)
    for (const key of questions.keys()) if (turns.get(sessionOf(key)) !== key) questions.delete(key)
    await withDismissals(async () => {
      const hidden = await dismissedKeys(orca)
      // Forget a dismissal once its session takes another turn. A session that is
      // not listed now, such as a closed tab, may come back with the same turn.
      const kept = hidden.filter(key => (turns.get(sessionOf(key)) ?? key) === key).slice(-DISMISSED_LIMIT)
      if (kept.length !== hidden.length) await orca.storage.set(DISMISSED, kept)
      hiddenCards = new Set(kept)
    })
    const previous = all
    all = board
    paths = nextPaths
    completions = nextCompletions
    for (const key of analyses.keys()) if (!live.has(key)) analyses.delete(key)
    if (!board.incomplete) {
      for (const key of replies) if (!live.has(key)) replies.delete(key)
      // Treat the initial snapshot as a baseline, never an automatic backlog.
      if (previous && !previous.incomplete) {
        const seen = new Set(previous.items.map((item) => item.key))
        for (const item of board.items) {
          if (!automatic(settings, item.kind) || item.direct || item.clarifications) continue
          if (!seen.has(item.key) && !hiddenCards.has(item.key) && (item.orcaSessionId || item.terminalId)) enqueue(item)
        }
      }
    }
    await updateResults(board, inventory)
    const shown = await publish(board)
    drainQueue()
    return shown
  }

  /** Coalesce status changes during collection and late result verification. */
  function refresh(): Promise<Board> {
    if (running) {
      stale = true
      return running
    }
    running = run().finally(() => {
      running = null
      // A refresh during persistence, result lookup, or publication came after the collection loop.
      if (stale) schedule()
    })
    return running
  }

  function schedule(): void {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      refresh().catch((error: unknown) => orca.log(`refresh failed: ${String(error)}`))
    }, DEBOUNCE_MS)
  }

  function find(key: string): BoardItem {
    const item = all?.items.find((entry) => entry.key === key)
    if (!item || hiddenCards.has(key)) throw Object.assign(new Error('이미 상태가 바뀐 세션입니다.'), { code: 'conflict' })
    return item
  }

  orca.events.on('agent.status.changed', schedule)
  orca.events.on('workspace.created', schedule)
  orca.events.on('workspace.removed', schedule)
  orca.events.on('workspace.changed', schedule)

  orca.panels.handle('board.models', () => modelCatalog())
  orca.panels.handle('board.get', () => (all ? visible(all) : refresh()))
  orca.panels.handle('board.refresh', () => refresh())
  orca.panels.handle('board.output', async ({ key }) => ({ text: await evidence(find(key)) }))
  orca.panels.handle('board.settings', async (input) => {
    if (!validSettings(input)) throw Object.assign(new Error('모델과 추론 강도를 확인해 주세요.'), { code: 'invalid_params' })
    await ready
    await orca.storage.set('settings', input)
    for (const item of all?.items ?? []) {
      const before = settings[item.kind]
      const after = input[item.kind]
      if (before.provider !== after.provider || before.name !== after.name || before.effort !== after.effort ||
        (!automatic(input, item.kind) && automatic(settings, item.kind) && analyses.get(item.key)?.analyzing)) analyses.delete(item.key)
    }
    settings = input
    return all ? publish(all) : refresh()
  })
  orca.panels.handle('board.analyze', async ({ key }) => {
    enqueue(find(key))
    const shown = await publish(all!)
    drainQueue()
    return shown
  })
  function questionCard(key: string) {
    const item = find(key)
    if (!item.canReply || replies.has(key) || !item.chatTitle || !item.orcaSessionId ||
        item.prompt?.kind !== 'question' || !item.prompt.text || loading || choosing) {
      throw Object.assign(new Error('현재 답변할 수 없는 질문입니다. 세션을 확인해 주세요.'), { code: 'conflict' })
    }
    return { item, title: item.chatTitle, id: item.orcaSessionId, prompt: item.prompt }
  }

  async function currentQuestion(item: BoardItem, options?: string[]): Promise<boolean> {
    const [chats, prompt] = await Promise.all([services.listChats(), services.pendingPrompt(item)])
    const matches = chats.filter(row => row.worktreeId === paths.get(item.workspaceId)?.worktreeId && row.title === item.chatTitle)
    const chat = matches[0]
    return matches.length === 1 && !!chat && (!chat.hostId || chat.hostId === 'local') &&
      chat.orcaSessionId === item.orcaSessionId && chat.state === 'waiting' && chat.updatedAt === item.since &&
      prompt?.kind === 'question' && prompt.text === item.prompt?.text && (!options || matchesLabels(prompt.labels, options)) &&
      !!all?.items.some(entry => entry.key === item.key && entry.chatTitle === item.chatTitle)
  }

  async function openQuestion(item: BoardItem): Promise<boolean> {
    if (!await currentQuestion(item)) return false
    return await isActive(item) || (await orca.host.call('workspace.open', { workspaceId: item.workspaceId })).opened
  }

  orca.panels.handle('board.choices', async ({ key }) => {
    const { item, title, prompt } = questionCard(key)
    loading = true
    try {
      const options = await openQuestion(item)
        ? await services.readChoices(title, prompt.text, () => isActive(item), true) : []
      if (!options.length || !matchesLabels(prompt.labels, options) || !await currentQuestion(item, options)) {
        throw Object.assign(new Error('선택지를 확인하지 못했습니다. 세션에서 직접 답해 주세요.'), { code: 'conflict' })
      }
      find(key).prompt = { ...prompt, options }
      return publish(all!)
    } finally {
      loading = false
    }
  })

  orca.panels.handle('board.choose', async ({ key, question, options, index }) => {
    const { item, id, title, prompt } = questionCard(key)
    if (question !== prompt.text || !Array.isArray(options) || options.length !== prompt.options.length ||
        options.some((option, i) => option !== prompt.options[i]) || !Number.isInteger(index) || !options[index]) {
      throw Object.assign(new Error('선택지가 바뀌었습니다. 다시 확인해 주세요.'), { code: 'conflict' })
    }
    const answer = prompt.options[index]!
    const at = Date.now()
    let tracking: Tracking | undefined
    let status: DecisionActivity['status'] = 'notSent'
    choosing = (async () => {
      if (!await openQuestion(item)) return false
      const anchor = await services.selectionAnchor(item).catch(() => undefined)
      status = 'unconfirmed'
      const clicked = await services.clickChoice(title, question, prompt.options, index,
        async () => await currentQuestion(item, prompt.options) && await isActive(item))
      if (!clicked) {
        status = 'notSent'
        return false
      }
      replies.add(key)
      if (!await services.verifySelection(item, question, answer, prompt.options)) return false
      receipts.set(id, { selection: { question, answer } })
      tracking = { since: item.since, ...(anchor ? { anchor } : {}) }
      status = 'verified'
      return true
    })()
    try {
      return { accepted: await choosing }
    } catch {
      throw Object.assign(new Error('선택 결과가 불확실합니다. 세션을 확인해 주세요.'), { code: 'conflict' })
    } finally {
      choosing = undefined
      schedule()
      await recordDecision(item, at, { kind: 'selection', status, question, answer }, tracking)
    }
  })

  orca.panels.handle('board.ask', async ({ key, text }) => {
    const item = find(key)
    const id = item.orcaSessionId
    if (!id || !item.canReply || !item.decisionQuestion || item.prompt || replies.has(key) || asking.has(id)) {
      throw Object.assign(new Error('현재 되물을 수 없는 질문입니다.'), { code: 'conflict' })
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 1000 || text.includes('\0')) {
      throw Object.assign(new Error('되묻기는 1~1,000자로 작성해 주세요.'), { code: 'invalid_params' })
    }
    const previous = threads.find(item)
    const thread: Thread = {
      session: id, workspace: item.workspaceId, since: item.since, decision: item.decisionQuestion,
      ...(item.direct ? { direct: item.direct } : {}),
      exchanges: [...(item.clarifications ?? []).slice(-3), { question: text.trim() }],
      token: crypto.randomUUID()
    }
    asking.add(id)
    replies.add(key)
    try {
      // Write before dispatch so a fast answer can be matched even after a restart.
      await threads.replace(id, thread)
      if (find(key).workspaceId !== item.workspaceId) {
        throw Object.assign(new Error('작업 공간이 변경되었습니다.'), { code: 'conflict' })
      }
      const result = await services.replyChat(item, clarificationText(thread))
      if (!result.accepted) await threads.replace(id, previous)
      return { accepted: result.accepted }
    } catch (error) {
      const uncertain = error && typeof error === 'object' && 'deliveryUnknown' in error && error.deliveryUnknown
      if (!uncertain && threads.find(item) === thread) await threads.replace(id, previous)
      throw error
    } finally {
      asking.delete(id)
      if (threads.find(item) !== thread) replies.delete(key)
      schedule()
    }
  })

  orca.panels.handle('board.reply', async ({ key, text }) => {
    const item = find(key)
    if (!item.canReply || item.prompt || replies.has(key) || (item.orcaSessionId && asking.has(item.orcaSessionId))) {
      throw Object.assign(new Error('이미 전송했거나 답장할 수 없는 세션입니다.'), { code: 'conflict' })
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
      throw Object.assign(new Error('답장은 1~2,000자로 입력해 주세요.'), { code: 'invalid_params' })
    }
    const at = Date.now()
    const message = text.trim()
    const question = item.decisionQuestion
    let tracking: Tracking | undefined
    let status: DecisionActivity['status'] = 'notSent'
    replies.add(key)
    try {
      const answer = item.clarifications && question
        ? await services.replyChat(item, '원래 결정: ' + question + '\n최종 답변: ' + message, undefined, 4000)
        : await services.replyChat(item, message)
      if (answer.accepted && item.clarifications && item.orcaSessionId) {
        await closeThread(item.orcaSessionId)
      }
      status = answer.accepted ? 'accepted' : 'notSent'
      if (answer.accepted) {
        tracking = { since: item.since, ...(answer.requestId ? { requestId: answer.requestId } : {}),
          ...(answer.anchor ? { anchor: answer.anchor } : {}) }
      } else replies.delete(key)
      return { accepted: answer.accepted }
    } catch (error) {
      if (error && typeof error === 'object' && 'deliveryUnknown' in error && error.deliveryUnknown === true) {
        status = 'unconfirmed'
      }
      replies.delete(key)
      throw error
    } finally {
      schedule()
      await recordDecision(item, at, { kind: 'reply', status, ...(question ? { question } : {}), answer: message }, tracking)
    }
  })

  async function focusSession(workspaceId: string, title: string, answer?: string) {
    return { opened: await services.focusChat(title, async () =>
      (await orca.host.call('workspace.readContext', {}))?.workspaceId === workspaceId, answer
    ) }
  }

  /** The last answer tells chats with the same title apart; undefined when the title is enough. */
  function distinctAnswer(chat: Inventory[number], chats: Inventory): string | undefined {
    return chats.some((other) => other !== chat && other.worktreeId === chat.worktreeId && other.title === chat.title)
      ? chat.lastAssistantMessage ?? '' : undefined
  }

  orca.panels.handle('board.open', async ({ key }) => {
    const { terminalId, workspaceId, chatTitle, sessionId, orcaSessionId } = find(key)
    if (terminalId) return { opened: (await orca.host.call('terminal.focus', { terminalId })).focused }
    const { opened } = await orca.host.call('workspace.open', { workspaceId })
    if (!opened || !chatTitle) return { opened: false }
    try {
      if (orcaSessionId) {
        const chats = await services.listChats()
        const chat = chats.find((row) => row.orcaSessionId === orcaSessionId)
        if (!chat || chat.title !== chatTitle) return { opened: false }
        return await focusSession(workspaceId, chatTitle, distinctAnswer(chat, chats))
      }
      const { agents } = await orca.host.call('agents.list', { workspaceId })
      const matches = agents.filter((agent) => agent.title === chatTitle)
      if (matches.length !== 1 || matches[0]!.terminalId || matches[0]!.sessionId !== sessionId) return { opened: false }
      return await focusSession(workspaceId, chatTitle)
    } catch {
      // CLI errors can include the accessibility tree. Keep its contents out of logs.
      return { opened: false }
    }
  })

  orca.panels.handle('board.openActivity', async ({ id }) => {
    await activityReady
    const target = activity.find(record => record.entry.id === id)?.target
    const workspace = target && paths.get(target.workspaceId)
    if (!target || workspace?.worktreeId !== target.worktreeId) return { opened: false }
    let step = 'list'
    try {
      const chats = (await services.listChats()).filter(chat => !chat.hostId || chat.hostId === 'local')
      const matches = chats.filter(chat => chat.orcaSessionId === target.orcaSessionId)
      const chat = matches[0]
      if (!chat) {
        step = 'find'
        const session = await services.findResumable(target.orcaSessionId, workspace.path)
        if (!session) return { opened: false, reason: 'missing' as const }
        step = 'resume'
        const { terminalId } = await orca.host.call('agent.resume', { workspaceId: target.workspaceId, ...session })
        step = 'focus'
        return { opened: (await orca.host.call('terminal.focus', { terminalId })).focused }
      }
      if (matches.length !== 1 || !chat.title || chat.worktreeId !== target.worktreeId) return { opened: false }
      step = 'open'
      const { opened } = await orca.host.call('workspace.open', { workspaceId: target.workspaceId })
      if (!opened) return { opened: false }
      step = 'tab'
      const focused = await focusSession(target.workspaceId, chat.title, distinctAnswer(chat, chats))
      if (!focused.opened) orca.log('원래 세션 열기 실패: tab')
      return focused
    } catch (error) {
      // Log only the step and code. CLI errors can include conversation text.
      const code = (error as { code?: unknown } | null)?.code
      orca.log(`원래 세션 열기 실패: ${step}${typeof code === 'string' ? ' ' + code : ''}`)
      return { opened: false }
    }
  })

  orca.panels.handle('board.dismiss', async ({ key }) => {
    const at = Date.now()
    const dismissal = await withDismissals(async () => {
      const item = find(key)
      if (item.askPending || replies.has(key)) throw Object.assign(new Error('답변을 기다리고 있습니다.'), { code: 'conflict' })
      if (item.kind !== 'done' && !item.decisionQuestion) return
      const report = item.kind === 'done' ? analyses.get(key)?.report : undefined
      const context = report ? completionExcerpt('summary', [report.summary, report.verification && `검증 · ${report.verification}`]
        .filter(Boolean).join('\n\n')) : undefined
      await orca.storage.set(DISMISSED, [...hiddenCards, key])
      hiddenCards.add(key)
      analyses.delete(key)
      return { item, snapshot: context ?? completions.get(key) }
    })
    if (dismissal) {
      const { item, snapshot } = dismissal
      if (item.clarifications && item.orcaSessionId) {
        await closeThread(item.orcaSessionId)
      }
      const question = item.decisionQuestion
      const context = question ? undefined : snapshot ?? await terminalCompletion(item)
      await recordDecision(item, at, {
        kind: 'dismissed', status: question ? 'dismissed' : 'acknowledged', ...(question ? { question } : {}),
        ...(context ? { context } : {})
      })
    }
    return publish(all!)
  })

  schedule()
}

export function deactivate(): void {
  stop?.()
  clearTimeout(timer)
}
