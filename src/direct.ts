import { cli } from './chat'
import { history, verifyChatState } from './conversation'
import type { BoardItem, DirectDecision } from './protocol'

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= limit && !value.includes('\0')
}

// Only a complete, standalone assistant post can create a card. Its destination
// always comes from the inventory, never from a field supplied by the agent.
export function parseDirect(text: string): DirectDecision | undefined {
  const match = /^\[orca-decision\]\r?\n([\s\S]+)$/.exec(text.trim())
  if (!match || text.length > 6000) return
  let data
  try {
    data = JSON.parse(match[1]!)
  } catch {
    return
  }
  if (!data || !validText(data.question, 400) ||
      Object.keys(data).some(key => !['question', 'options', 'recommendation', 'reason'].includes(key))) return
  const options: unknown = data.options === undefined ? [] : data.options
  if (!Array.isArray(options) || options.length > 6 ||
      !options.every(option => validText(option, 120) && !/[\r\n]/.test(option))) return
  const labels = options.map(option => option.trim())
  if (new Set(labels).size !== labels.length ||
      (data.recommendation !== undefined && !validText(data.recommendation, 200)) ||
      (data.reason !== undefined && !validText(data.reason, 400))) return
  return {
    question: data.question.trim(), options: labels,
    ...(data.recommendation && { recommendation: data.recommendation.trim() }),
    ...(data.reason && { reason: data.reason.trim() })
  }
}

async function latestAnswer(item: BoardItem, run: typeof cli, sentText?: string) {
  const { entries, state } = await history(item, run)
  if (state === 'working') throw new Error('채팅 응답을 기다리고 있습니다.')
  await verifyChatState(item, run)
  if (entries.some(entry => entry.pending)) return
  const last = entries.at(-1)
  if (last?.kind !== 'message' || last.role !== 'assistant' || last.shortened || !last.text?.trim()) return
  if (sentText !== undefined) {
    const user = entries.reverse().find(entry => entry.kind === 'message' && entry.role === 'user')
    if (!user || user.shortened || user.text?.trim() !== sentText.trim()) return
  }
  return last.text.trim()
}

export async function readDirect(item: BoardItem, run = cli) {
  const text = await latestAnswer(item, run)
  if (text) return parseDirect(text)
}

export async function readClarification(item: BoardItem, sentText: string, run = cli) {
  const text = await latestAnswer(item, run, sentText)
  if (text && !parseDirect(text)) return text
}
