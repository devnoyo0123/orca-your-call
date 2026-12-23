import { cli, findChatTab, focusChat } from './chat'

type Choice = { id: number; label: string }
type Active = () => Promise<boolean>

/** Orca's accessibility names show a question on one line, whatever its line breaks. */
export function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

// Match the native question form, never the transcript, AI suggestions or permission dialogs.
export function questionControls(tree: string, title: string, question: string): Choice[] {
  if (!question.trim() || findChatTab(tree, title) === null) return []
  const lines = tree.split('\n')
  const starts = lines.filter(line => /^\s*\d+ container /.test(line) &&
    oneLine(line.replace(/^\s*\d+ container /, '')) === oneLine(question))
  if (starts.length !== 1) return []
  const start = starts[0]!
  const indent = start.match(/^\s*/)![0]
  const form: string[] = []
  for (const line of lines.slice(lines.indexOf(start) + 1)) {
    if (!line.startsWith(indent + '\t')) break
    form.push(line.trim())
  }
  const shown = question.split(/\r?\n/).map(oneLine).filter(Boolean)
  if (!form.some(row => /^\d+ text /.test(row) && shown.includes(oneLine(row.replace(/^\d+ text /, '')))) ||
      !/^\d+ button (건너뛰기|Skip)$/.test(form.at(-1) ?? '')) return []

  const first = form.findIndex(row => /^\d+ button (취소|Cancel)$/.test(row)) + 1
  if (!first) return []
  const options: Choice[] = []
  for (const row of form.slice(first)) {
    const match = /^(\d+) (?:전환 버튼|toggle button) (\d+) (.+), Value: 0$/.exec(row)
    if (!match) break
    const label = match[3]!
    if (Number(match[2]) !== options.length + 1 || label.endsWith('…') ||
        options.some(option => option.label === label || option.id === Number(match[1]))) return []
    options.push({ id: Number(match[1]), label })
  }
  // Require an empty free-text field and no attached files or extra prompts.
  const rest = form.slice(first + options.length)
  // Claude includes an attachment button; Codex's prompt omits it.
  if (options.length < 2 || (rest.length !== 3 && rest.length !== 4) ||
      !/^\d+ text entry area \(settable\) Placeholder: .+$/.test(rest[0]!) ||
      (rest.length === 4 && !/^\d+ button (파일 첨부|Attach files?)$/.test(rest[1]!)) ||
      !/^\d+ content list$/.test(rest.at(-2)!)) return []
  return options
}

export function matchesLabels(expected: string[] | undefined, actual: string[]): boolean {
  if (!expected) return true
  return expected.length === actual.length && expected.every((label, index) =>
    actual[index] === label || (actual[index]?.startsWith(label + ' ') &&
      expected.filter(other => actual[index] === other || actual[index]?.startsWith(other + ' ')).length === 1))
}

function computer(session: string, action: string, ...args: string[]) {
  return cli('computer', action, '--app', 'com.stablyai.orca', '--no-screenshot', '--session', session, ...args)
}

let serial = 0
async function inspect(title: string, question: string, stillActive: Active, focus: boolean) {
  if (focus && !await focusChat(title, stillActive)) return
  const session = `my-board-question-${Date.now()}-${++serial}`
  const state = JSON.parse(await computer(session, 'get-app-state'))
  const snapshot = state.result?.snapshot
  const windowId = snapshot?.window?.id
  if (!state.ok || !Number.isInteger(windowId) || snapshot.truncation?.truncated || snapshot.window.isMinimized) return
  const options = questionControls(snapshot.treeText, title, question)
  if (!options.length || options.some(({ id }) => snapshot.disabledElementIndexes?.includes(id))) return
  if (!await stillActive()) return
  return { options, session, windowId }
}

export async function readChoices(title: string, question: string, stillActive: Active, focus: boolean): Promise<string[]> {
  const form = await inspect(title, question, stillActive, focus).catch(() => undefined)
  return form?.options.map(option => option.label) ?? []
}

export async function clickChoice(title: string, question: string, options: string[], index: number, stillActive: Active): Promise<boolean> {
  if (!Number.isInteger(index) || index < 0 || index >= options.length) return false
  const form = await inspect(title, question, stillActive, true).catch(() => undefined)
  if (!form || form.options.length !== options.length || form.options.some((o, i) => o.label !== options[i])) return false
  try {
    const result = JSON.parse(await computer(form.session, 'click', '--window-id', String(form.windowId),
      '--element-index', String(form.options[index]!.id)))
    if (result.ok === true) return true
  } catch { /* The native action may have happened even if the receipt was lost. */ }
  throw new Error('선택 결과를 확인할 수 없습니다. 세션을 직접 확인해 주세요.')
}
