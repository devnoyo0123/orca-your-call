import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const workspace = (id: string, terminalCount = 1) => ({
  id, kind: 'folder', name: id, project: 'demo', projectId: 'p', path: `/tmp/${id}`, branch: null, hostId: 'local',
  status: { state: id === 'empty' ? 'inactive' : 'active', unread: false, terminalCount, lastActivityAt: null }
})
const agent = (terminalId: string, state: string, stateStartedAt: number) => ({ terminalId, title: terminalId, agent: 'claude', state, stateStartedAt })

function hostWith(agents: unknown[], storage = {}) {
  return mockHost({
    storage,
    results: {
      'workspace.list': { workspaces: [workspace('a'), workspace('empty', 0)], truncated: false },
      'agents.list': { agents },
      'statusBar.update': { ok: true },
      'terminal.read': { lines: ['first', '', 'A or B?   ', ''], truncated: false },
      'terminal.focus': { focused: true }
    }
  })
}

test('keeps only sessions that wait on a person, longest wait first', async () => {
  const host = hostWith([agent('t1', 'working', 1), agent('t2', 'done', 5), agent('t3', 'waiting', 9), agent('t4', 'blocked', 2)])
  const worker = await mountWorker(main, { host })
  const board = await worker.request('board.refresh')
  assert.deepEqual(board.items.map((item) => [item.terminalId, item.kind]), [['t4', 'needs'], ['t3', 'needs'], ['t2', 'done']])
  assert.equal(board.working, 1)
  assert.equal(board.incomplete, false)
  assert.equal(host.callsOf('agents.list').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('dismisses a finished session until its state changes', async () => {
  const host = hostWith([agent('t2', 'done', 5)])
  const worker = await mountWorker(main, { host })
  const [item] = (await worker.request('board.refresh')).items
  assert.equal((await worker.request('board.dismiss', { key: item!.key })).items.length, 0)
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  host.respond('agents.list', { agents: [agent('t2', 'done', 50)] })
  assert.equal((await worker.request('board.refresh')).items.length, 1)
  assert.deepEqual(host.data().storage, { dismissed: [] })
  await worker.deactivate()
})

test('reads and opens a session without ever typing into it', async () => {
  const host = hostWith([agent('t3', 'waiting', 9)])
  const worker = await mountWorker(main, { host })
  const [item] = (await worker.request('board.refresh')).items
  assert.deepEqual(await worker.request('board.output', { key: item!.key }), { text: 'first\nA or B?' })
  assert.deepEqual(await worker.request('board.open', { key: item!.key }), { opened: true })
  await assert.rejects(worker.request('board.open', { key: 'gone' }))
  assert.equal(host.callsOf('terminal.sendText').length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('chat navigation refuses a duplicate title even when the other chat is working', async () => {
  const chat = { ...agent('연습', 'waiting', 1), terminalId: null, sessionId: 'a', task: { title: '다른 이름' } }
  const host = hostWith([chat, { ...chat, state: 'working', sessionId: 'b' }])
  host.respond('workspace.list', { workspaces: [workspace('chat-only', 0)], truncated: false })
  host.respond('workspace.open', { opened: true })
  const worker = await mountWorker(main, { host })
  const [item] = (await worker.request('board.refresh')).items
  assert.equal(item!.chatTitle, '연습')
  assert.deepEqual(await worker.request('board.open', { key: item!.key }), { opened: false })
  assert.equal(host.callsOf('workspace.open').length, 1)
  assert.equal(host.callsOf('terminal.focus').length, 0)
  await worker.deactivate()
})

const settings = { auto: true, needs: { provider: 'claude', name: 'sonnet' }, done: { provider: 'codex', name: '' } } as const
const fakeReport = { summary: '완료', question: '', recommendation: '', options: [], verification: '', followUp: '', git: '', model: 'codex' }
const tick = () => new Promise(resolve => setTimeout(resolve, 10))

test('auto analysis skips the initial backlog and runs once for a new state', async () => {
  const host = hostWith([agent('t1', 'waiting', 10)], { settings })
  const calls: unknown[] = []
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    analyze: async input => { calls.push(input); return fakeReport }
  }) }, { host })
  await worker.request('board.refresh')
  await worker.request('board.refresh')
  assert.equal(calls.length, 0)
  host.respond('agents.list', { agents: [agent('t1', 'done', Date.now())] })
  await worker.request('board.refresh')
  await tick()
  const board = await worker.request('board.refresh')
  assert.deepEqual(calls, [{ kind: 'done', text: 'first\nA or B?', path: '/tmp/a', model: settings.done }])
  assert.deepEqual(board.items[0]?.report, fakeReport)
  await worker.deactivate()
})

test('stores model choices, deduplicates running jobs and drops stale results', async () => {
  const host = hostWith([agent('t1', 'waiting', 10)])
  let calls = 0
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    analyze: async () => { calls++; await gate; return fakeReport }
  }) }, { host })
  const start = await worker.request('board.refresh')
  assert.equal(start.settings?.auto, false)
  const config = { ...settings, auto: false }
  await worker.request('board.settings', config)
  assert.deepEqual(host.data().storage.settings, config)
  await assert.rejects(worker.request('board.settings', { ...config, needs: { provider: 'claude', name: '--help' } }))
  const input = { key: start.items[0]!.key }
  const pending = await worker.request('board.analyze', input)
  assert.equal(pending.items[0]?.analyzing, true)
  await worker.request('board.analyze', input)
  host.respond('agents.list', { agents: [agent('t1', 'done', 22)] })
  await worker.request('board.refresh')
  finish()
  await tick()
  assert.equal(calls, 1)
  assert.equal((await worker.request('board.get')).items[0]?.report, undefined)
  await worker.deactivate()
})

test('loads native chat history and admits one reply per turn only', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 42), terminalId: null, title: null }])
  let sent = 0
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    listChats: async () => [{ kind: 'chat', worktreeId: 'p::/tmp/a', orcaSessionId: 'id', title: '질문', agent: 'claude', state: 'waiting', updatedAt: 42 }],
    pendingPrompt: async () => undefined,
    readChat: async () => '대화 내용',
    replyChat: async (card, text) => {
      assert.equal(card.orcaSessionId, 'id')
      assert.equal(text, '답장')
      sent++
      return { accepted: true }
    }
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.canReply, true)
  const input = { key: card!.key, text: '답장' }
  assert.deepEqual(await worker.request('board.output', { key: input.key }), { text: '대화 내용' })
  assert.deepEqual(await worker.request('board.reply', input), { accepted: true })
  await assert.rejects(worker.request('board.reply', input))
  assert.equal(sent, 1)
  await worker.deactivate()
})

test('changing effort refreshes only the matching kind and persists the CLI option', async () => {
  const host = hostWith([agent('one', 'waiting', 1), agent('two', 'done', 2)])
  const efforts: Array<string | undefined> = []
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    analyze: async input => { efforts.push(input.model.effort); return fakeReport }
  }) }, { host })
  const start = await worker.request('board.refresh')
  const config = { ...start.settings!, needs: { ...start.settings!.needs, effort: 'high' } }
  await worker.request('board.settings', config)
  for (const {key} of start.items) await worker.request('board.analyze', { key })
  await tick()
  assert.deepEqual(efforts, ['high', undefined])
  const next = { ...config, needs: { ...config.needs, effort: 'low' } }
  const board = await worker.request('board.settings', next)
  assert.deepEqual(host.data().storage.settings, next)
  assert.equal(board.items[0]?.report, undefined)
  assert.deepEqual(board.items[1]?.report, fakeReport)
  await assert.rejects(worker.request('board.settings', { ...config, needs: { ...config.needs, effort: 'ultra' } }))
  await worker.deactivate()
})

const choiceChat = {
  kind: 'chat', worktreeId: 'p::/tmp/a', orcaSessionId: 'q1', title: '테스트',
  agent: 'claude', state: 'waiting', updatedAt: 50
} as const
const choices = ['실선 선명한 경계', '점선 부드러운 경계']
const question = '배지 테두리'
const pending = async () => ({ kind: 'question' as const, text: question, options: [] })

test('native choice waits for a verified receipt before automatic completion analysis and binds to one turn', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 50), terminalId: null, title: null }], { settings })
  host.respond('workspace.readContext', { workspaceId: 'a', branch: 'main', displayName: 'main', terminals: [] })
  const reports: unknown[] = []
  let done = 0
  let confirm!: () => void
  const verifying = new Promise<boolean>(resolve => { confirm = () => resolve(true) })
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    listChats: async () => done ? [{ ...choiceChat, state: 'done', updatedAt: done }] : [choiceChat],
    pendingPrompt: pending,
    readChoices: async (_title, _q, _active, focus) => { assert.equal(focus, false); return choices },
    clickChoice: async (_title, _q, labels, i, active) => {
      assert.deepEqual(labels, choices)
      assert.equal(i, 1)
      assert.equal(await active(), true)
      done = 55
      return true
    },
    verifySelection: async () => verifying,
    selectionApplies: async () => true,
    readChat: async () => '대화 내용',
    analyze: async input => { reports.push(input.selection); return fakeReport }
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.canReply, false)
  assert.deepEqual(card!.prompt?.options, choices)
  assert.equal(host.callsOf('workspace.open').length, 0)
  const input = { key: card!.key, question, options: choices, index: 1 }
  await assert.rejects(worker.request('board.reply', { key: input.key, text: '네' }))
  await assert.rejects(worker.request('board.choose', { ...input, options: ['실선', '점선'] }))
  const send = worker.request('board.choose', input)
  await tick()
  await assert.rejects(worker.request('board.choose', input))
  const refresh = worker.request('board.refresh')
  await tick()
  assert.deepEqual(reports, [])
  confirm()
  assert.deepEqual(await send, { accepted: true })
  const selection = { question, answer: choices[1] }
  assert.deepEqual((await refresh).items[0]!.selection, selection)
  await tick()
  assert.deepEqual(reports, [selection])
  assert.deepEqual((await worker.request('board.refresh')).items[0]!.selection, selection)
  done = 60
  assert.equal((await worker.request('board.refresh')).items[0]!.selection, undefined)
  await worker.deactivate()
})

test('loads choices explicitly outside the active workspace and rejects a changed question, title collision and stale state', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 50), terminalId: null, title: null }])
  host.respond('workspace.readContext', { workspaceId: 'b', branch: 'main', displayName: 'main', terminals: [] })
  host.respond('workspace.open', { opened: true })
  let duplicate = false
  let approval = false
  let updatedAt = 50
  let clicks = 0
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    listChats: async () => [{ ...choiceChat, updatedAt }, ...(duplicate ? [{ ...choiceChat, orcaSessionId: 'other' }] : [])],
    pendingPrompt: async () => approval ? { kind: 'approval', text: question, options: [] } : pending(),
    readChoices: async (_title, _q, _active, focus) => focus ? choices : [],
    clickChoice: async () => { clicks++; return true }
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  assert.deepEqual(card!.prompt?.options, [])
  const input = { key: card!.key, question, options: choices, index: 0 }
  assert.deepEqual((await worker.request('board.choices', { key: input.key })).items[0]?.prompt?.options, choices)
  assert.equal(host.callsOf('workspace.open').length, 1)
  duplicate = true
  assert.deepEqual(await worker.request('board.choose', input), { accepted: false })
  duplicate = false
  approval = true
  assert.deepEqual(await worker.request('board.choose', input), { accepted: false })
  approval = false
  updatedAt++
  assert.deepEqual(await worker.request('board.choose', input), { accepted: false })
  assert.equal(clicks, 0)
  await worker.deactivate()
})

test('shows closing action requests without reviving dismissed or quoted questions', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  const text = '지금까지 개발한 기능을 모두 커밋하고 v0.3.0으로 Push할까요?'
  let updatedAt = 50
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    listChats: async () => [{ ...choiceChat, state: 'done', updatedAt, lastAssistantMessage: '설명\n\n**' + text + '**' }]
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.kind, 'needs')
  assert.equal(card!.decisionQuestion, text)
  assert.equal(card!.key, 'q1@done@50')
  assert.equal(card!.canReply, true)
  assert.equal((await worker.request('board.dismiss', { key: card!.key })).items.length, 0)
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  updatedAt++
  assert.equal((await worker.request('board.refresh')).items.length, 1)
  await worker.deactivate()
  for (const line of ['진행할까요?', '어떤 모델을 선택하시겠어요?', '지금 푸시해도 될까요?', '어떤 색이 좋으세요?', '어디에 저장하면 될까요?', 'Which folder should I use?', '어떤 색？', '원하는 색상을 알려주세요.']) {
    assert.equal(main.decisionQuestion(line), line)
  }
  for (const line of ['> 진행할까요?', '“진행할까요?”', '예시: 진행할까요?', 'Example: Why?', '진행할까요?\n끝났습니다.']) {
    assert.equal(main.decisionQuestion(line), undefined)
  }
})

test('unchanged questions preserve card identity across tool updates while since stays fresh', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 50), terminalId: null, title: null }])
  let updatedAt = 50
  let text = '진행할까요?'
  const worker = await mountWorker({ ...main, default: orca => main.setupBoard(orca, {
    listChats: async () => [{ ...choiceChat, updatedAt }],
    pendingPrompt: async () => ({ kind: 'question', text, options: [], labels: ['예','아니오'] })
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  updatedAt++
  const [next] = (await worker.request('board.refresh')).items
  assert.equal(card!.key, next!.key)
  assert.equal(next!.since, 51)
  updatedAt++
  text = '저장할까요?'
  assert.ok((await worker.request('board.refresh')).items[0]?.key !== next!.key)
  await worker.deactivate()
})
