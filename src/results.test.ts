import { assert, test } from 'orca/testing'
import { replyChat, transcriptAnchor, type Entry } from './conversation'
import type { BoardItem, DecisionActivity } from './protocol'
import { readResult } from './results'

const item: BoardItem = {
  title: '배포', chatTitle: '배포', workspaceId: 'w', workspace: 'main', project: 'demo', agent: 'codex',
  orcaSessionId: 'chat', key: 'chat@done@2', since: 2, kind: 'done', terminalId: null
}
const decision: DecisionActivity = {
  id: 'one', kind: 'reply', status: 'accepted', title: item.title, project: item.project, workspace: 'main',
  at: 1, question: 'Push할까요?', answer: '승인', canOpen: true
}
const prompt: Entry = { kind: 'message', role: 'assistant', text: decision.question }
const sent: Entry = { kind: 'message', role: 'user', text: decision.answer }
const response: Entry = { kind: 'message', role: 'assistant', text: '테스트 실패로 보류했습니다.\ntoken=private' }
function mock(entries: Entry[], receipt = {}, updatedAt = 2, limited = false) {
  const chat = { kind: 'chat', orcaSessionId: 'chat' }
  return async (...args: string[]) => {
    const result = {
      read: { ...chat, entries, state: 'done', limited },
      send: { status: 'accepted', receipt: { ...chat, requestId: 'request' } },
      show: { ...chat, places: [{ ...chat, title: item.title, updatedAt, state: 'done' }] },
      wait: { requestId: 'request', orcaSessionId: 'chat', status: 'done', outcome: 'success', turn: 'own', ...receipt }
    }
    return JSON.stringify({ result: result[args[1] as keyof typeof result] })
  }
}

test('pairs an admitted message with its own agent report, including negative results', async () => {
  const receipt = await replyChat({ ...item, since: 1 }, '승인', mock([prompt], {}, 1))
  assert.equal(receipt.requestId, 'request')
  assert.ok(receipt.anchor)
  const tracking = { since: 1, ...receipt }
  const entries = [prompt, sent, response]
  const follow = (changes = {}) => readResult(item, decision, tracking, mock(entries, changes))
  assert.deepEqual(await follow(), { state: 'reported', at: 2, text: '테스트 실패로 보류했습니다.\n[비공개]' })
  assert.equal((await follow({ outcome: 'error' })).state, 'failed')
  for (const mismatch of [{ requestId: 'other' }, { orcaSessionId: 'other' }, { turn: 'shared' }]) {
    assert.equal((await follow(mismatch)).state, 'unknown')
  }
  for (const changed of [[sent, response], [...entries, sent, response], [...entries, { ...sent, text: '다른 작업' }, response]]) {
    assert.equal((await readResult(item, decision, tracking, mock(changed))).state, 'unknown')
  }
  await assert.rejects(readResult(item, decision, tracking, mock(entries, {}, 3)))
})

test('native answers need an anchored resolved question and a later response', async () => {
  const question: Entry = { kind: 'question', text: decision.question, pending: false }
  const native = { ...decision, kind: 'selection', status: 'verified' } as const
  const tracking = { since: 1, anchor: await transcriptAnchor([{ ...question, pending: true }]) }
  assert.equal((await readResult(item, native, tracking, mock([question, response]))).state, 'reported')
  const bullet = { ...prompt, text: 'Push할까요?\n- 승인\n- 보류' }
  const codex = { since: 1, anchor: await transcriptAnchor([bullet]) }
  assert.equal((await readResult(item, native, codex, mock([bullet]))).state, 'unknown')
  assert.equal((await readResult(item, native, codex, mock([bullet, response]))).state, 'reported')
  assert.equal((await readResult(item, native, codex, mock([bullet, sent, response]))).state, 'unknown')
})

test('legacy answers require a complete unique question and sent answer', async () => {
  const check = (entries: Entry[]) => readResult(item, decision, { since: 1 }, mock(entries))
  assert.equal((await check([prompt, sent, response])).state, 'reported')
  assert.equal((await check([prompt, sent, response, prompt, sent, response])).state, 'unknown')
  assert.equal((await check([response, sent, response])).state, 'unknown')
  const direct = { ...prompt, text: '[orca-decision]\n{"question":"Push할까요?","options":["승인","보류"]}' }
  assert.equal((await check([direct, sent, response])).state, 'reported')
  assert.equal((await check([{ ...sent, shortened: true }, direct, sent, response])).state, 'unknown')
})

test('only an unavailable receipt can use a pre-send anchor plus complete exact question and answer', async () => {
  const direct = { ...prompt, text: '[orca-decision]\n{"question":"Push할까요?","options":["승인","보류"]}' }
  const anchor = await transcriptAnchor([direct])
  const tracking = { since: 1, requestId: 'request', anchor }
  const unavailable = { status: 'unproven', reason: 'receipt_unavailable', orcaSessionId: undefined }
  const entries = [direct, sent, response]
  const check = (changes = {}, messages = entries, proof = tracking, limited = false) =>
    readResult(item, decision, proof, mock(messages, { ...unavailable, ...changes }, 2, limited))
  assert.equal((await check()).state, 'reported')
  for (const mismatch of [{ status: 'refused' }, { status: 'fenced' }, { reason: 'ambiguous' },
    { orcaSessionId: 'other' }, { requestId: 'other' }]) {
    assert.equal((await check(mismatch)).state, 'unknown')
  }
  assert.equal((await check({}, entries, { ...tracking, anchor: undefined })).state, 'unknown')
  assert.equal((await check({}, entries, tracking, true)).state, 'unknown')
  assert.equal((await check({}, [prompt, sent, response])).state, 'unknown')
  const before = [sent, response, direct]
  assert.equal((await check({}, [...before, sent, response], { ...tracking, anchor: await transcriptAnchor(before) })).state, 'unknown')
  await assert.rejects(check({ status: 'timed_out' }))
})
