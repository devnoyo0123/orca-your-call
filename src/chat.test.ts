import { assert, test } from 'orca/testing'
import { findChatRow, findChatTab, modelCatalog } from './chat'

const title = '채팅 보드 연습'
const tab = (id: number, name: string) => `\t\t${id} sortable 주의 필요 ${name} ${name} 탭 닫기`

test('selects the matching tab, ignoring other tabs and conversation text', () => {
  const tree = ['1 text ' + title, tab(10, '다른 ' + title), tab(74, title), '80 sortable 메시지 순서 변경'].join('\n')
  assert.equal(findChatTab(tree, title), 74)
  assert.equal(findChatTab(tab(51, title).replace("주의 필요", "읽지 않은 에이전트 작업 완료"), title), 51)
  assert.equal(findChatTab(tree, '보드 연습'), null)
  assert.equal(findChatTab(tab(44, 'A [1].*'), 'A [1].*'), 44)
})

test('refuses ambiguous, empty or missing tab titles', () => {
  assert.equal(findChatTab(tab(71, title) + '\n' + tab(72, title), title), null)
  assert.equal(findChatTab(tab(71, title), ''), null)
  assert.equal(findChatTab('77 button ' + title, title), null)
  assert.equal(findChatTab(tab(71, 'prefix ' + title), title), null)
})

test('tells chats with one title apart by the last answer on their sidebar row', () => {
  const row = (id: number, status: string, answer: string) =>
    `\t\t${id} outline row ${status} ${title} - ${answer} claude-opus-5-6 3분, Text: ${title} - ${answer.slice(0, 5)}...`
  const tree = [row(5, '완료', '첫째 답'), row(6, '완료 · 읽지 않음', '둘째 **답** 입니다'), row(7, '완료', '네 그렇습니다 맞는 말이고 이어서 보겠습니다')].join('\n')
  assert.equal(findChatRow(tree, title, '첫째 답'), 5)
  assert.equal(findChatRow(tree, title, '둘째\n**답** 입니다'), 6)
  assert.equal(findChatRow(tree, title, '네'), null)
  assert.equal(findChatRow(tree, title, ''), null)
  assert.equal(findChatRow(tree + '\n' + row(8, '완료', '첫째 답'), title, '첫째 답'), null)
  assert.equal(findChatRow('5 text ' + title + ' - 첫째 답 opus 3분, Text: ', title, '첫째 답'), null)
})

test('queries each model provider independently and validates IDs before displaying choices', async () => {
  const calls: string[][] = []
  const catalog = await modelCatalog(async (...args) => {
    calls.push(args)
    if (args[3] === 'codex') throw new Error('timeout')
    return JSON.stringify({ result: { models: [
      { id: 'opus', label: 'Opus' }, { id: 'opus' }, null, { id: '--config' }, { id: 'bad id' }, { id: 'sonnet' }
    ] } })
  })
  assert.deepEqual(calls, [['agent', 'models', '--agent', 'claude'], ['agent', 'models', '--agent', 'codex']])
  assert.deepEqual(catalog, { claude: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'sonnet' }], codex: [] })
})

test('handles malformed JSON and bounds the catalog per provider', async () => {
  const models = Array.from({ length: 100 }, (_, i) => ({ id: 'gpt-' + i }))
  const catalog = await modelCatalog(async (...args) => args[3] === 'claude' ? '{' : JSON.stringify({ result: { models } }))
  assert.deepEqual(catalog.claude, [])
  assert.equal(catalog.codex.length, 64)
})

test('keeps each model’s CLI efforts and default, excluding chat-only and invalid choices', async () => {
  const catalog = await modelCatalog(async () => JSON.stringify({ result: { models: [
    { id: 'first', defaultEffort: 'high', efforts: [
      { value: 'high', label: 'High' }, { value: 'high' }, null, { value: 'bad' }, { value: 'ultra' }
    ], chatEfforts: [{ value: 'ultracode' }] },
    { id: 'second', defaultEffort: 'medium', efforts: [] }
  ] } }))
  assert.deepEqual(catalog.claude[0]?.efforts, [{ value: 'high', label: 'High' }])
  assert.equal(catalog.claude[0]?.defaultEffort, 'high')
  assert.deepEqual(catalog.codex[0]?.efforts?.map(item => item.value), ['high', 'ultra'])
  assert.deepEqual(catalog.codex[1]?.efforts, [])
  assert.equal(catalog.codex[1]?.defaultEffort, undefined)
})
