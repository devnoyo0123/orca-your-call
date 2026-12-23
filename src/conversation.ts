import { cli, findChatTab } from './chat'
import { oneLine } from './choices'
import type { BoardItem } from './protocol'

export type Entry = {
  kind: 'message' | 'approval' | 'question' | 'error' | 'tool'
  role?: string
  text?: string
  name?: string
  state?: string
  pending?: boolean
  shortened?: boolean
}
type History = { entries: Entry[]; limited: boolean; state?: string }

function conflict(message: string) {
  return Object.assign(new Error(message), { code: 'conflict' })
}

export async function history(item: Pick<BoardItem, 'orcaSessionId' | 'terminalId'>, run: typeof cli, limit = 32): Promise<History> {
  if (!item.orcaSessionId || item.terminalId) throw conflict('채팅 세션을 확인할 수 없습니다.')
  try {
    const { result } = JSON.parse(await run('agent', 'read', 'orca_session_id:' + item.orcaSessionId, '--limit', String(limit)))
    if (result?.kind === 'chat' && result.orcaSessionId === item.orcaSessionId && Array.isArray(result.entries)) return result
  } catch { /* CLI errors may include private conversation text. */ }
  throw conflict('대화를 읽지 못했습니다. 세션을 직접 열어 주세요.')
}

// Codex serializes a native prompt as an assistant message, sometimes followed
// by tools. These labels are constraints on the native form, never clickable by themselves.
export function codexQuestion(entry: Entry) {
  if (entry.kind !== 'message' || entry.role !== 'assistant' || entry.shortened || !entry.text) return
  const [text, ...lines] = entry.text.trim().split(/\r?\n/)
  if (!text?.trim() || lines.length < 2 || !lines.every(line => /^- \S/.test(line))) return
  const labels = lines.map(line => line.slice(2).trim())
  if (new Set(labels).size !== labels.length) return
  return { kind: 'question' as const, text: text.trim(), options: [], labels }
}

function waitingCodexQuestion(item: BoardItem, entries: Entry[]) {
  if (item.agent !== 'codex' || item.kind !== 'needs' || item.decisionQuestion || item.canReply === false) return
  for (const entry of [...entries].reverse()) {
    if (entry.kind === 'question' || entry.kind === 'approval' || (entry.kind === 'message' && entry.role === 'user')) return
    const prompt = codexQuestion(entry)
    if (prompt) return prompt
  }
}

export async function pendingPrompt(item: BoardItem, run = cli): Promise<BoardItem['prompt']> {
  const unknown: BoardItem['prompt'] = { kind: 'unknown', text: '질문 형식을 확인하지 못했습니다.', options: [] }
  try {
    const { entries } = await history(item, run)
    const requests = entries.filter(row => row.pending && (row.kind === 'approval' || row.kind === 'question'))
    const approval = requests.find(row => row.kind === 'approval')
    if (approval) return { kind: 'approval', text: approval.text || '권한 요청', options: [] }
    if (!requests.length) return waitingCodexQuestion(item, entries)
    const question = requests[0]!
    if (requests.length === 1 && question.text?.trim() && !question.shortened) {
      return { kind: 'question', text: question.text, options: [] }
    }
  } catch { /* Unreadable prompts must not become plain chat messages. */ }
  return unknown
}

// agent read does not include the chosen answer. Verify the native receipt
// separately, and only bind it to the most recent question in this turn.
export async function selectionApplies(item: BoardItem, question: string, run = cli): Promise<boolean> {
  try {
    const { entries } = await history(item, run)
    for (const entry of entries.reverse()) {
      if (entry.kind === 'message' && entry.role === 'user') return false
      if (item.agent === 'codex') {
        const prompt = codexQuestion(entry)
        if (prompt) return prompt.text === question
      }
      if (entry.kind === 'question') return entry.pending === false && !entry.shortened && entry.text === question
    }
  } catch { /* A missing history cannot establish delivery. */ }
  return false
}

export function receiptMatches(tree: string, title: string, question: string, answer: string, options: string[]): boolean {
  if (findChatTab(tree, title) === null) return false
  const lines = tree.split('\n').map(line => line.trim().replace(/^\d+ /, ''))
  const headings = lines.flatMap((line, i) =>
    ['질문: ', 'Question: '].some(prefix => line.startsWith('button ' + prefix) &&
      oneLine(line.slice(('button ' + prefix).length)) === oneLine(question)) ? [i] : [])
  if (headings.length !== 1) return false
  const i = headings[0]!
  if (!['text 해결됨', 'text Resolved'].includes(lines[i + 2]!)) return false
  const label = lines[i + 1]?.match(/^text (.+)$/)?.[1]
  if (!label) return false
  // AX includes descriptions in button names. Receipts contain only the label.
  const matches = options.filter(value => value === label || value.startsWith(label + ' '))
  return matches.length === 1 && matches[0] === answer
}

export async function verifySelection(item: BoardItem, question: string, answer: string, options: string[], run = cli): Promise<boolean> {
  if (!item.chatTitle) return false
  for (const delay of [300, 500, 800]) {
    await new Promise(resolve => setTimeout(resolve, delay))
    try {
      const data = JSON.parse(await run('computer', 'get-app-state', '--app', 'com.stablyai.orca',
        '--session', 'my-board-receipt-' + Date.now(), '--no-screenshot'))
      const snapshot = data.result?.snapshot
      if (!snapshot || snapshot.truncation?.truncated) return false
      if (receiptMatches(snapshot.treeText, item.chatTitle, question, answer, options) &&
          await selectionApplies(item, question, run)) return true
    } catch { return false }
  }
  return false
}

/** The whole last answer. The chat list only carries its first 200 characters. */
export async function readAnswer(orcaSessionId: string, run = cli): Promise<string | undefined> {
  const { entries } = await history({ orcaSessionId, terminalId: null }, run, 8)
  const last = entries.reverse().find(entry => entry.kind === 'message')
  if (last?.role === 'assistant') return last.text?.trim()
}

export async function readChat(item: BoardItem, run = cli): Promise<string> {
  const { entries, limited } = await history(item, run)
  const text = entries.map(entry => {
    if (entry.kind === 'tool') return '[도구] ' + entry.name + ' ' + (entry.state ?? '')
    const label = entry.kind === 'message' ? (entry.role === 'user' ? '사용자' : '에이전트')
      : entry.kind === 'error' ? '오류' : entry.kind === 'approval' ? '권한 요청' : '질문'
    return '[' + label + (entry.pending ? ' · 응답 대기' : entry.kind === 'question' ? ' · 종료' : '') + '] ' + (entry.text ?? '') + (entry.shortened ? '…' : '')
  }).join('\n\n')
  if (!text.trim()) return ''
  return (limited || text.length > 12000 ? '일부 대화가 생략되었습니다.\n' : '') + text.slice(-12000)
}

export async function verifyChatState(item: BoardItem, run = cli) {
  const id = item.orcaSessionId
  const target = 'orca_session_id:' + id
  let current
  try {
    const { result } = JSON.parse(await run('agent', 'show', target))
    if (result?.kind === 'chat' && result.orcaSessionId === id && result.places?.length === 1) current = result.places[0]
  } catch { /* No verified target. */ }
  if (!current || current.kind !== 'chat' || current.orcaSessionId !== id ||
      (current.hostId && current.hostId !== 'local') ||
      current.updatedAt !== item.since || current.title !== item.chatTitle ||
      current.state !== (item.kind === 'done' || item.decisionQuestion ? 'done' : 'waiting')) {
    throw conflict('채팅 상태가 변경되었습니다. 보드를 새로 고쳐 주세요.')
  }
}

// Compare the conversation immediately before a reply, without storing private
// transcript text. Native question pending flags change when a choice is made.
export async function transcriptAnchor(entries: Entry[]): Promise<string | undefined> {
  const messages = entries.filter(entry => entry.kind === 'message' || entry.kind === 'question').slice(-3)
  if (!messages.length || messages.some(entry => entry.shortened || !entry.text)) return
  const input = JSON.stringify(messages.map(entry => [entry.kind, entry.role, entry.text]))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function selectionAnchor(item: BoardItem, run = cli) {
  const { entries } = await history(item, run)
  return transcriptAnchor(entries)
}

// Only the worker's original card supplies the target. Never use a title or model output.
export async function replyChat(item: BoardItem, text: string, run = cli, maxLength = 2000): Promise<{ accepted: boolean; requestId?: string; anchor?: string }> {
  const id = item.orcaSessionId
  if (!id || item.terminalId) throw conflict('일반 채팅에서만 답장할 수 있습니다.')
  if (typeof text !== 'string' || !text.trim() || text.length > maxLength || text.includes('\0') || text.trimStart().startsWith('--')) {
    throw Object.assign(new Error(`답장은 1~${maxLength}자로 작성하고 --로 시작하지 마세요.`), { code: 'invalid_params' })
  }
  const target = 'orca_session_id:' + id
  const transcript = await history(item, run)
  if (waitingCodexQuestion(item, transcript.entries) ||
      transcript.entries.some(entry => (entry.kind === 'question' || entry.kind === 'approval') && entry.pending)) {
    throw conflict('선택형 질문이나 권한 요청은 세션을 열어 직접 처리해 주세요.')
  }
  const anchor = await transcriptAnchor(transcript.entries)
  await verifyChatState(item, run)
  try {
    const { result } = JSON.parse(await run('agent', 'send', target, '--text', text.trim()))
    if (result?.status === 'refused') return { accepted: false }
    if (result?.status === 'accepted' && result.receipt?.orcaSessionId === id && result.receipt.kind === 'chat') {
      const requestId = result.receipt.requestId
      return {
        accepted: true,
        ...(typeof requestId === 'string' && requestId ? { requestId } : {}),
        ...(anchor ? { anchor } : {})
      }
    }
  } catch { /* Admission may have happened. Never retry a send automatically. */ }
  throw Object.assign(conflict('전송 결과가 불확실합니다. 다시 보내기 전에 세션에서 확인해 주세요.'), {
    deliveryUnknown: true
  })
}
