// Collects every agent session that waits on a person. Read-only towards terminals: the manifest
// does not ask for `terminal:send`, so Orca refuses any attempt to type into one.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Board, BoardItem } from './protocol'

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

async function collect(orca: OrcaWorkerApi): Promise<Board> {
  const list = await orca.host.call('workspace.list', { includeStatus: true })
  let incomplete = list.truncated || list.statusTruncated === true
  // A workspace without a status was not reported on, so it is asked rather than assumed empty.
  const pending = list.workspaces.filter((entry) => entry.status?.terminalCount !== 0)
  const items: BoardItem[] = []
  let working = 0

  async function drain(): Promise<void> {
    for (let entry = pending.shift(); entry; entry = pending.shift()) {
      try {
        const { agents } = await orca.host.call('agents.list', { workspaceId: entry.id })
        for (const agent of agents) {
          if (agent.state === 'working') {
            working += 1
            continue
          }
          const identity = agent.terminalId ?? agent.sessionId ?? `${entry.id}/${agent.title ?? ''}`
          items.push({
            key: `${identity}@${agent.state}@${agent.stateStartedAt}`,
            kind: agent.state === 'done' ? 'done' : 'needs',
            title: agent.task?.title || agent.title || agent.agent || '이름 없는 세션',
            agent: agent.agent,
            project: entry.project ?? null,
            workspace: entry.name,
            workspaceId: entry.id,
            terminalId: agent.terminalId,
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
  let all: Board | null = null
  let running: Promise<Board> | null = null
  let stale = false

  async function visible(board: Board): Promise<Board> {
    const hidden = new Set(await dismissedKeys(orca))
    return { ...board, items: board.items.filter((item) => item.kind === 'needs' || !hidden.has(item.key)) }
  }

  async function publish(board: Board): Promise<Board> {
    const shown = await visible(board)
    const waiting = shown.items.filter((item) => item.kind === 'needs').length
    orca.panels.post('board.changed', shown)
    // The status bar exists only in the desktop app; the board works without it.
    await orca.host
      .call('statusBar.update', { id: 'waiting', text: `내 결정 ${waiting}`, tone: waiting ? 'warning' : 'neutral' })
      .catch((error: unknown) => orca.log(`statusBar.update failed: ${String(error)}`))
    return shown
  }

  async function run(): Promise<Board> {
    let board: Board
    do {
      stale = false
      board = await collect(orca)
    } while (stale)
    all = board
    if (!board.incomplete) {
      // Forget dismissals of states that are over.
      const live = new Set(board.items.map((item) => item.key))
      const hidden = await dismissedKeys(orca)
      const kept = hidden.filter((key) => live.has(key))
      if (kept.length !== hidden.length) await orca.storage.set(DISMISSED, kept)
    }
    return publish(board)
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
    if (!item) throw Object.assign(new Error('이미 상태가 바뀐 세션입니다.'), { code: 'conflict' })
    return item
  }

  orca.events.on('agent.status.changed', schedule)
  orca.events.on('workspace.created', schedule)
  orca.events.on('workspace.removed', schedule)
  orca.events.on('workspace.changed', schedule)

  orca.panels.handle('board.get', () => (all ? visible(all) : refresh()))
  orca.panels.handle('board.refresh', () => refresh())
  orca.panels.handle('board.output', async ({ key }) => {
    const { terminalId } = find(key)
    if (!terminalId) return { text: '' }
    const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: READ_LINES })
    return { text: tail(lines) }
  })
  orca.panels.handle('board.open', async ({ key }) => {
    const { terminalId, workspaceId } = find(key)
    if (terminalId) return { opened: (await orca.host.call('terminal.focus', { terminalId })).focused }
    return { opened: (await orca.host.call('workspace.open', { workspaceId })).opened }
  })
  orca.panels.handle('board.dismiss', async ({ key }) => {
    const item = find(key)
    const hidden = await dismissedKeys(orca)
    if (item.kind === 'done' && !hidden.includes(key)) await orca.storage.set(DISMISSED, [...hidden, key])
    return publish(all!)
  })

  schedule()
}

export function deactivate(): void {
  clearTimeout(timer)
}
