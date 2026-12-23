import { redact } from './analysis'
import { cli } from './chat'
import { codexQuestion, history, transcriptAnchor, verifyChatState, type Entry } from './conversation'
import { parseDirect } from './direct'
import type { BoardItem, DecisionActivity } from './protocol'

export type Tracking = { since: number; requestId?: string; anchor?: string }
type FollowUp = NonNullable<DecisionActivity['followUp']>

export function validTracking(value: unknown): value is Tracking {
  const tracking = value as Tracking
  return !!tracking && Number.isFinite(tracking.since) &&
    (tracking.requestId === undefined || (typeof tracking.requestId === 'string' && /^[\w-]{1,128}$/.test(tracking.requestId))) &&
    (tracking.anchor === undefined || (typeof tracking.anchor === 'string' && /^[a-f0-9]{64}$/.test(tracking.anchor)))
}

function matchesOriginal(entries: Entry[], record: DecisionActivity): boolean {
  const question = record.question
  const last = entries.at(-1)
  if (!question || last?.role !== 'assistant' || last.shortened || !last.text) return false
  const exchange = record.clarifications?.at(-1)
  if (!exchange) return last.text.trim() === question || parseDirect(last.text)?.question === question
  const ask = entries.at(-2)
  return ask?.role === 'user' && !!ask.text?.startsWith('[orca-clarification ') &&
    ask.text.endsWith('\n원래 결정: ' + question + '\n되묻기: ' + exchange.question) &&
    exchange.answer === last.text.trim()
}

async function linkedTurn(entries: Entry[], record: DecisionActivity, tracking: Tracking, limited: boolean) {
  const native = record.kind === 'selection'
  const sent = record.clarifications?.length
    ? '원래 결정: ' + record.question + '\n최종 답변: ' + record.answer
    : record.answer
  const matches: number[] = []
  for (const [index, entry] of entries.entries()) {
    if (entry.shortened) continue
    if (native) {
      const prompt = entry.kind === 'question' && entry.pending === false ? entry.text : codexQuestion(entry)?.text
      if (!prompt || prompt !== record.question) continue
    } else if (entry.kind !== 'message' || entry.role !== 'user' || !sent || entry.text?.trim() !== sent) continue
    matches.push(index)
  }
  const index = matches.at(-1)
  if (index === undefined || index === entries.length - 1) return false
  if (!tracking.anchor && matches.length !== 1) return false
  const before = entries.slice(0, native ? index + 1 : index)
  if (tracking.anchor) {
    if (await transcriptAnchor(before) !== tracking.anchor) return false
    for (const earlier of matches.slice(0, -1)) {
      if (await transcriptAnchor(entries.slice(0, native ? earlier + 1 : earlier)) === tracking.anchor) return false
    }
  } else if (native || limited || entries.some(entry => entry.shortened) || !matchesOriginal(before, record)) return false
  return entries.slice(index + 1).every(entry => entry.role !== 'user' && entry.kind !== 'question' && !entry.pending)
}

export async function readResult(item: BoardItem, record: DecisionActivity, tracking: Tracking, run = cli): Promise<FollowUp> {
  const at = item.since
  const unknown: FollowUp = { state: 'unknown', at }
  if (at <= tracking.since || !item.orcaSessionId || item.terminalId || !validTracking(tracking)) return unknown
  let missingReceipt = false
  if (record.kind === 'reply' && record.status === 'accepted') {
    if (tracking.requestId) {
      const { ok, result } = JSON.parse(await run('agent', 'wait', tracking.requestId, '--timeout', '1'))
      if (ok === false || !result) throw new Error('응답 상태 조회 실패')
      if (result.requestId !== tracking.requestId ||
          (result.orcaSessionId !== undefined && result.orcaSessionId !== item.orcaSessionId)) return unknown
      if (result.status === 'timed_out') throw new Error('응답 처리 중')
      missingReceipt = result.status === 'unproven' && result.reason === 'receipt_unavailable'
      if (missingReceipt) {
        if (!tracking.anchor || at <= record.at) return unknown
      } else {
        if (result.orcaSessionId !== item.orcaSessionId || result.status !== 'done' || result.turn !== 'own') return unknown
        if (result.outcome !== 'success') return { state: 'failed', at }
      }
    }
  } else if (record.kind !== 'selection' || record.status !== 'verified') return unknown

  const { entries, state, limited } = await history(item, run, 100)
  if (state === 'working') throw new Error('응답 처리 중')
  await verifyChatState(item, run)
  if (!await linkedTurn(entries, record, tracking, limited)) return unknown
  // A missing receipt requires both the pre-send anchor above and the
  // complete, unambiguous question/answer evidence used for legacy records.
  if (missingReceipt && !await linkedTurn(entries, record, { since: record.at }, limited)) return unknown
  const last = entries.at(-1)
  if (last?.kind === 'error') return { state: 'failed', at }
  if (last?.kind !== 'message' || last.role !== 'assistant' || !last.text?.trim() || state !== 'done') return unknown
  const direct = parseDirect(last.text)
  const text = redact(direct?.question ?? last.text).trim()
  if (!text) return unknown
  const excerpt = last.shortened || text.length > 1500 ? text.slice(0, 1499) + '…' : text
  return { state: 'reported', at, text: excerpt }
}
