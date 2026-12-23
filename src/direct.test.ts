import { assert, test } from 'orca/testing'
import { parseDirect, readDirect, readClarification } from './direct'
import type { BoardItem } from './protocol'

const item: BoardItem = {
  key: 'one', title: 'demo', chatTitle: 'demo', terminalId: null, orcaSessionId: 'chat-id',
  kind: 'done', agent: 'codex', workspace: 'main', workspaceId: 'w', project: 'demo', since: 1
}
const data = { question: '어떤 순서로 볼까요?', options: ['최신순', '오래된 순'], recommendation: '최신순', reason: '최근 작업부터' }
const post = '[orca-decision]\n' + JSON.stringify(data)
const ask = '[orca-clarification abc]\n차이가 뭔가요?'
const assistant = { kind: 'message', role: 'assistant', text: post }
const user = { kind: 'message', role: 'user', text: ask }

function transcript(entries: unknown[], state = 'done', updatedAt = 1) {
  return async (...args: string[]) => {
    if (args[1] === 'show') {
      const chat = { kind: 'chat', orcaSessionId: 'chat-id' }
      return JSON.stringify({ result: { ...chat, places: [{ ...chat, title: 'demo', state, updatedAt }] } })
    }
    assert.equal(args[1], 'read')
    return JSON.stringify({ result: { kind: 'chat', orcaSessionId: 'chat-id', entries, state } })
  }
}

test('a complete agent post supports choices or a free-form decision', async () => {
  await assert.rejects(readDirect(item, transcript([assistant], 'done', 2)))
  assert.deepEqual(await readDirect(item, transcript([assistant])), data)
  assert.deepEqual(parseDirect('[orca-decision]\r\n{"question":"이름은?"}'), { question: '이름은?', options: [] })
  for (const text of ['예시\n' + post, post + '\nextra', '[orca-decision]\n{', 'plain question?']) {
    assert.equal(parseDirect(text), undefined)
  }
  for (const fields of [{ options: ['a', ' a'] }, { options: [1] }, { question: ' ' },
    { reason: 'a'.repeat(401) }, { sessionId: 'elsewhere' }, { options: Array(7).fill('choice') }]) {
    assert.equal(parseDirect('[orca-decision]\n' + JSON.stringify({ ...data, ...fields })), undefined)
  }
  for (const entries of [[user], [assistant, user], [{ ...assistant, shortened: true }], [{ pending: true }, assistant]]) {
    assert.equal(await readDirect(item, transcript(entries)), undefined)
  }
})

test('only the current matching clarification can supply an answer', async () => {
  const reply = { ...assistant, text: '최신순은 최근 작업부터 보여줘요.' }
  assert.equal(await readClarification(item, ask, transcript([user, reply])), reply.text)
  for (const entries of [[user, assistant], [user, { ...user, text: 'other' }, reply],
    [user, reply, { kind: 'error' }], [reply], [user, { ...reply, shortened: true }]]) {
    assert.equal(await readClarification(item, ask, transcript(entries)), undefined)
  }
  await assert.rejects(readClarification(item, ask, transcript([user, reply], 'working')))
})
