import { assert, test } from 'orca/testing'
import { readAnswer, readChat, replyChat, pendingPrompt, receiptMatches, selectionApplies } from './conversation'
import type { BoardItem } from './protocol'

const item: BoardItem = {
  key: 'card', title: '연습', chatTitle: '연습', terminalId: null, orcaSessionId: 'chat-id',
  kind: 'done', agent: 'claude', workspace: 'main', workspaceId: 'w', project: 'demo', since: 22
}
function mock(entries: unknown[] = [], changes = {}, lost = false) {
  const calls: string[][] = []
  const chat = { kind: 'chat', orcaSessionId: 'chat-id' }
  const place = { ...chat, title: '연습', updatedAt: 22, state: 'done', hostId: 'local', ...changes }
  const run = async (...args: string[]) => {
    calls.push(args)
    if (args[1] === 'read') return JSON.stringify({ result: { ...chat, entries, limited: true } })
    if (args[1] === 'show') return JSON.stringify({ result: { ...chat, places: [place] } })
    if (lost) throw Error('private CLI output')
    return JSON.stringify({ result: { status: 'accepted', receipt: chat } })
  }
  return { calls, run }
}

test('chat output shows quoted conversation and tool states without sending', async () => {
  const { calls, run } = mock([
    { kind: 'message', role: 'user', text: '요청' },
    { kind: 'tool', name: 'test', state: 'completed' },
    { kind: 'question', text: '어느 쪽?', pending: true }
  ])
  const text = await readChat(item, run)
  for (const part of ['요청', 'test completed', '응답 대기', '어느 쪽?', '생략']) assert.ok(text.includes(part))
  assert.equal(calls.length, 1)
})

test('only plain text is sent to the validated chat by ID', async () => {
  const { calls, run } = mock()
  const text = '한 줄\n$(echo hello) "quotes"'
  assert.deepEqual(await replyChat(item, text, run), { accepted: true })
  assert.deepEqual(calls[2], ['agent', 'send', 'orca_session_id:chat-id', '--text', text])
  assert.equal(calls.length, 3)
})

test('rejects old cards, blocked prompts, terminals and invalid input before send', async () => {
  for (const { calls, run } of [
    mock([], { state: 'working' }), mock([], { updatedAt: 23 }), mock([], { hostId: 'remote' }),
    mock([], { orcaSessionId: 'other' }), mock([{ kind: 'approval', pending: true }]),
    mock([{ kind: 'question', pending: true }])
  ]) {
    await assert.rejects(replyChat(item, '네', run))
    assert.ok(!calls.some(args => args[1] === 'send'))
  }
  const { calls, run } = mock()
  for (const text of ['  ', 'a'.repeat(2001), '--now']) await assert.rejects(replyChat(item, text, run))
  await assert.rejects(replyChat({ ...item, terminalId: 't' }, '네', run))
  assert.equal(calls.length, 0)
})

test('a lost send receipt is never retried', async () => {
  const { calls, run } = mock([], {}, true)
  await assert.rejects(replyChat(item, '네', run), /불확실/)
  assert.equal(calls.filter(call => call[1] === 'send').length, 1)
})

test('classifies actual questions separately from approvals, incomplete or ordinary chat', async () => {
  const entry = { kind: 'question', pending: true, text: '배지 모양' }
  assert.deepEqual(await pendingPrompt(item, mock([entry]).run), { kind: 'question', text: entry.text, options: [] })
  assert.equal((await pendingPrompt(item, mock([entry, { kind: 'approval', pending: true }]).run))?.kind, 'approval')
  assert.equal((await pendingPrompt(item, mock([{ ...entry, shortened: true }]).run))?.kind, 'unknown')
  assert.equal((await pendingPrompt(item, async () => { throw Error('CLI') }))?.kind, 'unknown')
  assert.equal(await pendingPrompt(item, mock([{ ...entry, pending: false }]).run), undefined)
})

test('requires the correct tab, exact question and a single matching resolved answer', () => {
  const tree = '1 sortable 연습 연습 탭 닫기\n\t2 button 질문: 배지 모양\n\t3 text 원형\n\t4 text 해결됨'
  const options = ['원형 둥근 모양', '사각형 각진 모양']
  const agrees = (input: string) => receiptMatches(input, '연습', '배지 모양', options[0]!, options)
  assert.equal(agrees(tree), true)
  for (const invalid of [tree.replace('원형', '사각형'), tree.replace('해결됨', '취소됨'),
    tree.replace('연습', '다른 탭'), tree.replace('배지 모양', '다른 질문'), tree + '\n' + tree]) {
    assert.equal(agrees(invalid), false)
  }
  assert.equal(receiptMatches(tree, '연습', '배지 모양', options[0]!, [...options, '원형 다른 모양']), false)
  assert.equal(receiptMatches(tree, '연습', '배지\n\n모양', options[0]!, options), true)
})

test('an answer only describes the latest question in the same turn', async () => {
  const entry = { kind: 'question', pending: false, text: '배지 모양' }
  assert.equal(await selectionApplies(item, entry.text, mock([entry, { kind: 'message', role: 'assistant' }]).run), true)
  for (const later of [{ ...entry, text: '다른 질문' }, { ...entry, pending: true }, { kind: 'message', role: 'user' }]) {
    assert.equal(await selectionApplies(item, entry.text, mock([entry, later]).run), false)
  }
})

const codex = { ...item, agent: 'codex', kind: 'needs' as const, canReply: true }
const codexPrompt = { kind: 'message', role: 'assistant', text: '진행할까요?\n- 보류\n- 진행' }

test('Codex bullet prompts require native controls and cannot be answered with agent send', async () => {
  const { run, calls } = mock([codexPrompt, { kind: 'tool', name: 'shell' },
    { kind: 'message', role: 'assistant', text: '확인 중' }, { kind: 'message', role: 'system', text: 'update' }], { state: 'waiting' })
  assert.deepEqual(await pendingPrompt(codex, run), {
    kind: 'question', text: '진행할까요?', labels: ['보류', '진행'], options: []
  })
  await assert.rejects(replyChat(codex, '진행', run))
  assert.equal(calls.some(call => call[1] === 'send'), false)
  const approval = mock([codexPrompt, { kind: 'approval', pending: true }])
  assert.equal((await pendingPrompt(codex, approval.run))?.kind, 'approval')
})

test('Codex prompts ignore completed turns, normal text, newer messages and incomplete choices', async () => {
  for (const entry of [
    { ...codexPrompt, text: '진행할까요?' }, { ...codexPrompt, role: 'user' },
    { ...codexPrompt, text: '진행할까요?\n- 보류' }, { ...codexPrompt, shortened: true }
  ]) assert.equal(await pendingPrompt(codex, mock([entry]).run), undefined)
  assert.equal(await pendingPrompt(codex, mock([codexPrompt, { kind: 'message', role: 'user', text: '다음' }]).run), undefined)
  const { run } = mock([codexPrompt])
  assert.equal(await pendingPrompt({ ...codex, kind: 'done' }, run), undefined)
  assert.equal(await pendingPrompt({ ...codex, canReply: false }, run), undefined)
  assert.equal(await pendingPrompt({ ...codex, agent: 'claude' }, run), undefined)
  const decision = { ...codex, decisionQuestion: '진행할까요?' }
  assert.equal(await pendingPrompt(decision, run), undefined)
  assert.equal((await replyChat(decision, '보류', run)).accepted, true)
})

test('a verified Codex selection is scoped to the last question in the latest turn', async () => {
  const entries = [codexPrompt, { kind: 'tool' }, { kind: 'message', role: 'assistant', text: '완료' }]
  assert.ok(await selectionApplies(codex, '진행할까요?', mock(entries).run))
  for (const later of [{ kind: 'message', role: 'user' }, { ...codexPrompt, text: '다른 질문?\n- A\n- B' }]) {
    assert.ok(!await selectionApplies(codex, '진행할까요?', mock([...entries, later]).run))
  }
})

test('reads the whole last answer, but not one the user already followed up', async () => {
  const long = '가'.repeat(500) + '\n\n커밋할까요?'
  const read = (...entries: unknown[]) => readAnswer('id', async () =>
    JSON.stringify({ result: { kind: 'chat', orcaSessionId: 'id', entries, limited: false } }))
  const answer = { kind: 'message', role: 'assistant', text: long }
  assert.equal(await read(answer, { kind: 'tool', name: 'Bash' }), long)
  assert.equal(await read(answer, { kind: 'message', role: 'user', text: '응' }), undefined)
})
