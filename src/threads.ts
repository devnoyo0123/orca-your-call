import type { OrcaWorkerApi } from 'orca/worker'
import type { BoardItem, Clarification, DirectDecision } from './protocol'
import { parseDirect } from './direct'

export type Thread = {
  session: string
  workspace: string
  since: number
  decision: string
  direct?: DirectDecision
  exchanges: Clarification[]
  token: string
}

export function validExchanges(value: unknown): value is Clarification[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 4 &&
    value.every(pair => typeof pair?.question === 'string' && pair.question.length <= 1000 &&
      (pair.answer === undefined || (typeof pair.answer === 'string' && pair.answer.length <= 1500)))
}

function validThread(value: unknown): value is Thread {
  const thread = value as Thread
  return !!thread && typeof thread.session === 'string' && typeof thread.workspace === 'string' &&
    typeof thread.token === 'string' && Number.isFinite(thread.since) &&
    typeof thread.decision === 'string' && thread.decision.length <= 400 && validExchanges(thread.exchanges) &&
    (thread.direct === undefined || parseDirect('[orca-decision]\n' + JSON.stringify(thread.direct))?.question === thread.decision)
}

// Rebuild the exact sent message after a restart. The nonce separates repeated
// questions even when two prompts happen to have the same wording.
export function clarificationText(thread: Thread): string {
  return [
    '[orca-clarification ' + thread.token + ']',
    '아직 결정하지 않았습니다. 작업을 실행하거나 승인으로 해석하지 말고 되묻기에만 일반 문장으로 답하세요.',
    '원래 결정: ' + thread.decision,
    '되묻기: ' + thread.exchanges.at(-1)!.question
  ].join('\n')
}

export function threadStore(orca: OrcaWorkerApi) {
  const key = 'clarificationThreads'
  const threads = new Map<string, Thread>()
  let loaded = false
  async function load() {
    const value = await orca.storage.get(key)
    if (Array.isArray(value)) {
      for (const thread of value.filter(validThread)) threads.set(thread.session, thread)
    }
    loaded = true
  }
  const ready = load().catch(() => orca.log('이전 되묻기 기록을 읽지 못했습니다.'))
  let writes = ready
  function replace(session: string, next?: Thread) {
    const write = writes.then(async () => {
      // Never replace previously saved threads after a failed startup read.
      if (!loaded) await load()
      const stored = Array.from(threads.values()).filter(thread => thread.session !== session)
      if (next) stored.push(next)
      if (new TextEncoder().encode(JSON.stringify(stored)).length > 64 * 1024) {
        throw Object.assign(new Error('되묻기 기록이 가득 찼습니다. 기존 결정을 먼저 마무리해 주세요.'), { code: 'conflict' })
      }
      await orca.storage.set(key, stored)
      if (next) threads.set(session, next)
      else threads.delete(session)
    })
    writes = write.catch(() => {})
    return write
  }

  function find(item: Pick<BoardItem, 'orcaSessionId' | 'workspaceId'>) {
    const thread = item.orcaSessionId && threads.get(item.orcaSessionId)
    if (thread && thread.workspace === item.workspaceId) return thread
  }

  return { ready, replace, find }
}
