// Collects every agent session that waits on a person. Read-only towards terminals: the manifest
// does not ask for `terminal:send`, so Orca refuses any attempt to type into one.
import { focusChat, listChats, modelCatalog } from './chat'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Board, BoardItem, Settings, Model, Report } from './protocol'
import { validEffort } from './effort'
import { analyze } from './analysis'
import { readChat, replyChat, pendingPrompt, verifySelection, selectionApplies } from './conversation'
import { readChoices, clickChoice, matchesLabels } from './choices'

const defaults: Settings = {
  needs: { provider: 'claude', name: '' },
  done: { provider: 'claude', name: '' },
  auto: false
}

function validSettings(value: unknown): value is Settings {
  const settings = value as Settings
  const validModel = (model?: Model) =>
    (model?.provider === 'claude' || model?.provider === 'codex') &&
    validEffort(model.provider, model.effort) &&
    typeof model.name === 'string' && /^(?:[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,99})?$/.test(model.name)
  return typeof settings?.auto === 'boolean' && validModel(settings.needs) && validModel(settings.done)
}

const defaultsServices = { analyze, readChat, replyChat, listChats, pendingPrompt, verifySelection, selectionApplies, readChoices, clickChoice }
type Services = typeof defaultsServices
type Workspace = { path: string; worktreeId: string }
type Selection = NonNullable<BoardItem['selection']>
type Analysis = { analyzing?: boolean; report?: Report; analysisError?: string }
let stop: (() => void) | undefined

const DISMISSED = 'dismissed'
const DEBOUNCE_MS = 400
const PARALLEL = 4
const READ_LINES = 80
const SHOWN_LINES = 20

let timer: ReturnType<typeof setTimeout> | undefined

async function dismissedKeys(orca: OrcaWorkerApi): Promise<string[]> {
  const value = await orca.storage.get(DISMISSED)
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : []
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
// Restrict this heuristic to a short, unquoted closing question.
export function decisionQuestion(message?: string | null): string | undefined {
  const line = message?.trimEnd().split('\n').at(-1)?.trim()
  if (!line || line.length > 400 || /^[>|`"“‘']/.test(line)) return
  const question = line.replace(/\*\*|__/g, '').split(/(?<=[.!?])\s+/).at(-1)!.trim()
  if (/^(?:예시|예제|예를 들어|질문 예|가령|example:|e\.g\.:|[>“‘"'])/i.test(question)) return
  if (/[?？]$/.test(question) ||
      /(?:알려|말씀해|선택해|답해|답변해|입력해|정해|골라)\s*(?:주세요|주십시오|주시면 됩니다)[.!]?$/.test(question)) return question
}

async function collect(orca: OrcaWorkerApi, listChats: Services['listChats'], paths: Map<string, Workspace>): Promise<Board> {
  const list = await orca.host.call('workspace.list', { includeStatus: true })
  let incomplete = list.truncated || list.statusTruncated === true
  // Native chats can remain open after a workspace's last terminal closes.
  const pending = list.workspaces.filter((entry) =>
    entry.status?.terminalCount !== 0 || entry.status.state !== 'inactive'
  )
  const items: BoardItem[] = []
  let working = 0
  let chats: ReturnType<typeof listChats> | undefined

  async function drain(): Promise<void> {
    for (let entry = pending.shift(); entry; entry = pending.shift()) {
      try {
        const { agents } = await orca.host.call('agents.list', { workspaceId: entry.id })
        // Native chats in agents.list have no title, and their provider session IDs
        // differ from Orca's IDs. Use one complete CLI inventory per refresh instead
        // of guessing matches by title or timestamps.
        const worktreeId = entry.id.startsWith('folder:') ? entry.id : `${entry.projectId}::${entry.path}`
        const local = !entry.hostId || entry.hostId === 'local'
        if (local) paths.set(entry.id, { path: entry.path, worktreeId })
        const needsInventory = local && agents.some((agent) => !agent.terminalId && !agent.title)
        const rows = needsInventory
          ? (await (chats ??= listChats().catch(() => []))).filter((row) =>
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
          if (agent.state === 'working') {
            working += 1
            continue
          }
          const identity = agent.orcaSessionId ?? agent.terminalId ?? agent.sessionId ?? `${entry.id}/${agent.title ?? ''}`
          const question = agent.state === 'done' && agent.orcaSessionId ? decisionQuestion(agent.lastAssistantMessage) : undefined
          items.push({
            key: `${identity}@${agent.state}@${agent.stateStartedAt}`,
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

  // Needs a person first and longest wait on top; finished ones newest first.
  items.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'needs' ? -1 : 1
    return a.kind === 'needs' ? a.since - b.since : b.since - a.since
  })
  return { items, working, incomplete }
}

export default function activate(orca: OrcaWorkerApi): void {
  setupBoard(orca)
}

export function setupBoard(orca: OrcaWorkerApi, overrides: Partial<Services> = {}): void {
  const services = { ...defaultsServices, ...overrides }
  // Keep the verified receipt through the intervening working state, then bind
  // it to just the first completion for this session.
  const receipts = new Map<string, { selection: Selection; doneKey?: string }>()
  let choosing: Promise<boolean> | undefined
  let loading = false
  let settings = defaults
  const ready = orca.storage.get('settings').then((value) => {
    if (validSettings(value)) settings = value
  }).catch(() => orca.log('AI 설정을 읽지 못해 자동 분석을 껐습니다.'))
  let paths = new Map<string, Workspace>()
  const replies = new Set<string>()
  let hiddenCards = new Set<string>()
  const analyses = new Map<string, Analysis>()
  const queue: Array<() => Promise<void>> = []
  let active = 0
  stop = () => {
    queue.length = 0
    analyses.clear()
  }
  let all: Board | null = null
  let running: Promise<Board> | null = null
  let stale = false

  function visible(board: Board): Board {
    const items = board.items
      .filter((item) => !hiddenCards.has(item.key))
      .map((item) => ({ ...item, ...analyses.get(item.key), canReply: !!item.canReply && !item.prompt && !replies.has(item.key) }))
    return { ...board, items, settings }
  }

  async function publish(board: Board): Promise<Board> {
    const shown = visible(board)
    const waiting = shown.items.filter((item) => item.kind === 'needs').length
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

  async function enrich(item: BoardItem) {
    const id = item.orcaSessionId
    if (!id) return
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

  async function run(): Promise<Board> {
    await ready
    let board: Board
    let nextPaths: Map<string, Workspace>
    do {
      stale = false
      nextPaths = new Map()
      board = await collect(orca, services.listChats, nextPaths)
      // A fast completion can race the UI confirmation. Do not summarize until
      // the click receipt has either matched or failed.
      if (choosing) await choosing.catch(() => false)
      const pending = board.items.filter(item => item.orcaSessionId)
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let item = pending.shift(); item; item = pending.shift()) await enrich(item)
      }))
    } while (stale)
    const hidden = await dismissedKeys(orca)
    hiddenCards = new Set(hidden)
    const previous = all
    all = board
    paths = nextPaths
    const live = new Set(board.items.map((item) => item.key))
    for (const key of analyses.keys()) if (!live.has(key)) analyses.delete(key)
    if (!board.incomplete) {
      // Forget dismissals of states that are over.
      for (const key of replies) if (!live.has(key)) replies.delete(key)
      const kept = hidden.filter((key) => live.has(key))
      if (kept.length !== hidden.length) await orca.storage.set(DISMISSED, kept)
      // Treat the initial snapshot as a baseline, never an automatic backlog.
      if (settings.auto && previous && !previous.incomplete) {
        const seen = new Set(previous.items.map((item) => item.key))
        for (const item of board.items) {
          if (!seen.has(item.key) && !kept.includes(item.key) && (item.orcaSessionId || item.terminalId)) enqueue(item)
        }
      }
    }
    const shown = await publish(board)
    drainQueue()
    return shown
  }

  /** One collection at a time; a request during one makes it read again before answering. */
  function refresh(): Promise<Board> {
    if (running) {
      stale = true
      return running
    }
    running = run().finally(() => {
      running = null
    })
    return running
  }

  function schedule(): void {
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
        (!input.auto && settings.auto && analyses.get(item.key)?.analyzing)) analyses.delete(item.key)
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
    choosing = (async () => {
      if (!await openQuestion(item)) return false
      const clicked = await services.clickChoice(title, question, prompt.options, index,
        async () => await currentQuestion(item, prompt.options) && await isActive(item))
      if (!clicked) return false
      replies.add(key)
      if (!await services.verifySelection(item, question, answer, prompt.options)) return false
      receipts.set(id, { selection: { question, answer } })
      return true
    })()
    try {
      return { accepted: await choosing }
    } catch {
      throw Object.assign(new Error('선택 결과가 불확실합니다. 세션을 확인해 주세요.'), { code: 'conflict' })
    } finally {
      choosing = undefined
      schedule()
    }
  })

  orca.panels.handle('board.reply', async ({ key, text }) => {
    const item = find(key)
    if (!item.canReply || item.prompt || replies.has(key)) {
      throw Object.assign(new Error('이미 전송했거나 답장할 수 없는 세션입니다.'), { code: 'conflict' })
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) {
      throw Object.assign(new Error('답장은 1~2,000자로 입력해 주세요.'), { code: 'invalid_params' })
    }
    replies.add(key)
    try {
      const answer = await services.replyChat(item, text)
      if (!answer.accepted) replies.delete(key)
      return answer
    } catch (error) {
      replies.delete(key)
      throw error
    } finally {
      schedule()
    }
  })
  orca.panels.handle('board.open', async ({ key }) => {
    const { terminalId, workspaceId, chatTitle, sessionId, orcaSessionId } = find(key)
    if (terminalId) return { opened: (await orca.host.call('terminal.focus', { terminalId })).focused }
    const { opened } = await orca.host.call('workspace.open', { workspaceId })
    if (!opened || !chatTitle) return { opened: false }
    try {
      if (orcaSessionId) {
        const chats = await services.listChats()
        const chat = chats.find((row) => row.orcaSessionId === orcaSessionId)
        if (!chat || chat.title !== chatTitle ||
          chats.some((other) => other !== chat && other.worktreeId === chat.worktreeId && other.title === chatTitle)) {
          return { opened: false }
        }
      } else {
        const { agents } = await orca.host.call('agents.list', { workspaceId })
        const matches = agents.filter((agent) => agent.title === chatTitle)
        if (matches.length !== 1 || matches[0]!.terminalId || matches[0]!.sessionId !== sessionId) {
          return { opened: false }
        }
      }
      return { opened: await focusChat(chatTitle, async () =>
        (await orca.host.call('workspace.readContext', {}))?.workspaceId === workspaceId
      ) }
    } catch {
      // CLI errors can include the accessibility tree. Keep its contents out of logs.
      return { opened: false }
    }
  })
  orca.panels.handle('board.dismiss', async ({ key }) => {
    const item = find(key)
    if (item.kind === 'done' || item.decisionQuestion) {
      await orca.storage.set(DISMISSED, [...hiddenCards, key])
      hiddenCards.add(key)
      analyses.delete(key)
    }
    return publish(all!)
  })

  schedule()
}

export function deactivate(): void {
  stop?.()
  clearTimeout(timer)
}
