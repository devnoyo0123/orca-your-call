import { validEffort } from './effort'
import type { CatalogModel, ModelCatalog } from './protocol'
import { execFile } from 'node:child_process'

// Orca's accessibility tree repeats the title before the close button.
// Match whole tab labels only, never conversation text or a partial title.
export function findChatTab(tree: string, title: string): number | null {
  if (!title.trim() || /[\r\n]/.test(title)) return null
  let found: number | null = null
  for (const line of tree.split('\n')) {
    const tab = /^\s*(\d+) sortable (.+) (?:탭 닫기|Close tab)$/.exec(line)
    if (!tab) continue
    const label = tab[2]!.replace(/^(?:읽지 않은 에이전트 작업 완료|주의 필요|작업 중|완료|Needs attention|Working|Done) /, '')
    if (tab[2] !== `${title} ${title}` && label !== `${title} ${title}`) continue
    if (found !== null) return null
    found = Number(tab[1])
  }
  return found
}

export function cli(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('/Applications/Orca.app/Contents/Resources/bin/orca', [...args, '--json'],
      { timeout: 4000 }, (error, stdout) => error ? reject(error) : resolve(stdout))
  })
}

export async function modelCatalog(run = cli): Promise<ModelCatalog> {
  async function models(provider: keyof ModelCatalog) {
    try {
      const { result } = JSON.parse(await run('agent', 'models', '--agent', provider))
      if (!Array.isArray(result?.models)) return []
      const found = new Map<string, CatalogModel>()
      for (const row of result.models) {
        const id = row?.id
        if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,99}$/.test(id) || found.has(id)) continue
        const label = typeof row.label === 'string' ? row.label.trim().slice(0, 100) : ''
        const model: CatalogModel = { id, label: label || id }
        // The CLI accepts the launch efforts. Some chat-only modes are separate.
        if (Array.isArray(row.efforts)) {
          model.efforts = []
          for (const option of row.efforts) {
            const value = option?.value
            if (typeof value !== 'string' || !validEffort(provider, value) ||
                model.efforts.some(entry => entry.value === value)) continue
            const name = typeof option.label === 'string' ? option.label.trim().slice(0, 50) : ''
            model.efforts.push({ value, label: name || value })
            if (row.defaultEffort === value) model.defaultEffort = value
          }
        }
        found.set(id, model)
        if (found.size >= 64) break
      }
      return Array.from(found.values())
    } catch {
      return [] // One unavailable CLI must not hide the other provider's models.
    }
  }
  const [claude, codex] = await Promise.all([models('claude'), models('codex')])
  return { claude, codex }
}

type Chat = {
  hostId?: string
  kind: 'chat'
  worktreeId: string
  orcaSessionId: string
  title: string | null
  agent: string
  state: 'working' | 'waiting' | 'blocked' | 'done'
  updatedAt: number
  lastAssistantMessage?: string | null
}

export async function listChats(): Promise<Chat[]> {
  const { result } = JSON.parse(await cli('agent', 'list'))
  if (result.truncated) return []
  return result.agents.filter((row: Chat) => row.kind === 'chat' && row.orcaSessionId)
}

function computer(session: string, action: string, ...args: string[]): Promise<string> {
  return cli('computer', action, '--app', 'com.stablyai.orca', '--session', session, '--no-screenshot', ...args)
}

export async function focusChat(title: string, stillActive: () => Promise<boolean>): Promise<boolean> {
  const session = `my-board-${Date.now()}`
  const state = JSON.parse(await computer(session, 'get-app-state', '--query', 'sortable'))
  const snapshot = state.result?.snapshot
  const windowId = snapshot?.window?.id
  if (!Number.isInteger(windowId) || snapshot.truncation?.truncated) return false
  const index = findChatTab(snapshot.treeText, title)
  if (index === null || !await stillActive()) return false
  const click = await computer(session, 'click', '--window-id', String(windowId), '--element-index', String(index))
  return JSON.parse(click).ok === true
}
