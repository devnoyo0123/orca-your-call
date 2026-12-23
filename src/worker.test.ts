import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { listChats } from './chat'
import type { findResumable } from './resume'

// Finished cards are summarized by default. Cases must never start a real AI CLI,
// and plain ones must not read the chats of an Orca running on this machine.
const setup: typeof main.setupBoard = (orca, services) => main.setupBoard(orca, { analyze: async () => fakeReport, readAnswer: async () => undefined, ...services })
const offline = { ...main, default: (orca: Parameters<typeof main.setupBoard>[0]) => setup(orca, { listChats: async () => [] }) }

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
  const worker = await mountWorker(offline, { host })
  const board = await worker.request('board.refresh')
  assert.deepEqual(board.items.map((item) => [item.terminalId, item.kind]), [['t4', 'needs'], ['t3', 'needs'], ['t2', 'done']])
  assert.equal(board.working, 1)
  assert.equal(board.incomplete, false)
  assert.equal(host.callsOf('agents.list').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const HOUR = 3600_000
const quietChat = (orcaSessionId: string, age: number, extra = {}): Awaited<ReturnType<typeof listChats>>[number] => ({
  kind: 'chat', worktreeId: 'p::/tmp/empty', orcaSessionId, title: orcaSessionId, agent: 'claude', state: 'done',
  updatedAt: Date.now() - age * HOUR, ...extra
})
const quietServices = { readDirect: async () => undefined, pendingPrompt: async () => undefined }

test('a chat stays on the board after its workspace, without terminals, turns inactive', async () => {
  const host = hostWith([])
  const worker = await mountWorker({ ...main, default: orca => setup(orca, { ...quietServices, listChats: async () => [
    quietChat('recent', 1), quietChat('old', 25), quietChat('old question', 30, { lastAssistantMessage: '배포할까요?' }),
    quietChat('old card', 40, { lastAssistantMessage: '[orca-decision] {"question":"A?"}' }),
    quietChat('old waiting', 50, { state: 'waiting' }), quietChat('elsewhere', 1, { worktreeId: 'p::/tmp/gone' })
  ] }) }, { host })
  const board = await worker.request('board.refresh')
  assert.deepEqual(board.items.map((item) => [item.title, item.kind]),
    [['old waiting', 'needs'], ['old question', 'needs'], ['recent', 'done'], ['old card', 'done']])
  assert.equal(board.items[0]!.workspaceId, 'empty')
  assert.equal(board.incomplete, false)
  await worker.deactivate()
})

test('opens the right one of two chats with the same title', async () => {
  const host = hostWith([])
  host.respond('workspace.open', { opened: true })
  const focused: unknown[][] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, { ...quietServices,
    listChats: async () => ['a', 'b'].map((id) => quietChat(id, 1, { title: '같은 제목', lastAssistantMessage: `${id}의 답` })),
    focusChat: async (title, _stillActive, answer) => { focused.push([title, answer]); return true }
  }) }, { host })
  const card = (await worker.request('board.refresh')).items.find((item) => item.orcaSessionId === 'b')!
  assert.deepEqual(await worker.request('board.open', { key: card.key }), { opened: true })
  assert.deepEqual(focused, [['같은 제목', 'b의 답']])
  await worker.deactivate()
})

test('a dismissed session stays hidden until it takes a new turn, even if Orca shifts its timestamp', async () => {
  const host = hostWith([])
  let chat = quietChat('s', 1)
  const at = chat.updatedAt
  let listed = true
  const summaries: string[] = []
  const services = { ...quietServices, listChats: async () => listed ? [chat] : [],
    analyze: async () => { summaries.push('run'); return fakeReport }, readChat: async () => '답' }
  const start = (from: typeof host) => mountWorker({ ...main, default: orca => setup(orca, services) }, { host: from })
  const visible = async (worker: Awaited<ReturnType<typeof start>>) => {
    const { items } = await worker.request('board.refresh')
    await tick()
    return items.length
  }
  let worker = await start(host)
  assert.equal(await visible(worker), 1)
  // Opening a chat or restarting Orca moves updatedAt by some milliseconds.
  chat = { ...chat, updatedAt: at + 40 }
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.since, at + 40)
  await tick()
  assert.deepEqual(summaries, [])
  await worker.request('board.dismiss', { key: card!.key })
  chat = { ...chat, updatedAt: at - 32 }
  assert.equal(await visible(worker), 0)
  const stored = host.data().storage
  await worker.deactivate()

  const restarted = hostWith([], stored)
  worker = await start(restarted)
  chat = { ...chat, updatedAt: at + 75 }
  assert.equal(await visible(worker), 0)
  // Closing the tab and opening it again is not a new turn either.
  listed = false
  assert.equal(await visible(worker), 0)
  listed = true
  assert.equal(await visible(worker), 0)
  chat = { ...chat, updatedAt: at + 60_000 }
  assert.equal(await visible(worker), 1)
  assert.deepEqual(summaries, ['run'])
  assert.deepEqual(restarted.data().storage.dismissed, [])
  await worker.deactivate()
})

test('a dismissal outlives the day a finished chat is listed for an inactive workspace', async () => {
  const chat = quietChat('s', 30)
  const host = hostWith([], { dismissed: [`s@done@${chat.updatedAt}`] })
  const worker = await mountWorker({ ...main, default: orca => setup(orca, { ...quietServices, listChats: async () => [chat] }) }, { host })
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  host.respond('workspace.list', { workspaces: [{ ...workspace('empty', 1), status: { ...workspace('empty', 1).status, state: 'active' } }], truncated: false })
  host.respond('agents.list', { agents: [{ terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: 5 }] })
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  await worker.deactivate()
})

test('a failed chat list keeps dismissals of chats in inactive workspaces', async () => {
  const host = hostWith([])
  const chat = quietChat('recent', 1)
  let fail = false
  const worker = await mountWorker({ ...main, default: orca => setup(orca, { ...quietServices, listChats: async () => {
    if (fail) throw new Error('timeout')
    return [chat]
  } }) }, { host })
  const [item] = (await worker.request('board.refresh')).items
  await worker.request('board.dismiss', { key: item!.key })
  fail = true
  assert.equal((await worker.request('board.refresh')).incomplete, true)
  fail = false
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  await worker.deactivate()
})

test('dismisses a finished session until its state changes', async () => {
  const host = hostWith([agent('t2', 'done', 5)])
  host.respond('terminal.read', { lines: ['first', '-----BEGIN PRIVATE KEY-----', ...Array(21).fill('fake key body'),
    '-----END PRIVATE KEY-----', 'A or B?'], truncated: false })
  const worker = await mountWorker(offline, { host })
  const [item] = (await worker.request('board.refresh')).items
  const dismissals = await Promise.allSettled([
    worker.request('board.dismiss', { key: item!.key }), worker.request('board.dismiss', { key: item!.key })
  ])
  assert.deepEqual(dismissals.map(result => result.status), ['fulfilled', 'rejected'])
  const acknowledged = await worker.request('board.get')
  assert.equal(acknowledged.items.length, 0)
  assert.deepEqual(acknowledged.activity?.map(({ status, answer }) => [status, answer]), [['acknowledged', undefined]])
  assert.deepEqual(acknowledged.activity?.[0]?.context, { kind: 'terminal', text: 'first\n[비공개 키]\nA or B?' })
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  host.respond('agents.list', { agents: [agent('t2', 'done', 5000)] })
  assert.equal((await worker.request('board.refresh')).items.length, 1)
  assert.deepEqual(host.data().storage.dismissed, [])
  await worker.deactivate()
})

test('acknowledges a terminal card without capturing output from a newer state', async () => {
  const host = hostWith([agent('t2', 'done', 5)])
  const worker = await mountWorker(offline, { host })
  const [item] = (await worker.request('board.get')).items
  host.respond('agents.list', { agents: [agent('t2', 'working', 50)] })
  const result = await worker.request('board.dismiss', { key: item!.key })
  assert.equal(result.activity?.[0]?.status, 'acknowledged')
  assert.equal(result.activity?.[0]?.context, undefined)
  assert.equal(host.callsOf('terminal.read').length, 0)
  await worker.deactivate()
})

test('reads and opens a session without ever typing into it', async () => {
  const host = hostWith([agent('t3', 'waiting', 9)])
  const worker = await mountWorker(offline, { host })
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
  const worker = await mountWorker(offline, { host })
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

test('summarizes finished sessions without decision cards when those are off, and stops when turned off', async () => {
  const saved = { auto: false, needs: settings.needs, done: settings.done }
  const host = hostWith([agent('t1', 'done', 1), agent('t2', 'working', 1)], { settings: saved })
  const calls: string[] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [], analyze: async ({ kind }) => { calls.push(kind); return fakeReport }
  }) }, { host })
  const next = async (...agents: unknown[]) => {
    host.respond('agents.list', { agents })
    await worker.request('board.refresh')
    await tick()
  }
  await worker.request('board.refresh')
  await tick()
  assert.deepEqual(calls, [])
  await next(agent('t1', 'done', 1), agent('t2', 'waiting', 2))
  assert.deepEqual(calls, [])
  await next(agent('t1', 'done', 1), agent('t2', 'done', 3))
  assert.deepEqual(calls, ['done'])
  await worker.request('board.settings', { ...saved, autoDone: false })
  await next(agent('t1', 'done', 1), agent('t2', 'done', 4))
  assert.deepEqual(calls, ['done'])
  await worker.deactivate()
})

test('auto analysis skips the initial backlog and runs once for a new state', async () => {
  const host = hostWith([agent('t1', 'waiting', 10)], { settings })
  const calls: unknown[] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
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
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    analyze: async () => { calls++; await gate; return fakeReport }
  }) }, { host })
  const start = await worker.request('board.refresh')
  assert.equal(start.settings?.auto, true)
  const config = { ...settings, auto: false, autoDone: false }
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
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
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
  const activity = (await worker.request('board.get')).activity!
  assert.deepEqual(activity.map(({ kind, status, title, project, workspace, answer }) =>
    [kind, status, title, project, workspace, answer]), [['reply', 'accepted', '질문', 'demo', 'a', '답장']])
  await worker.deactivate()
})

test('restores recent activity and opens only the matching local session after a restart', async () => {
  const native = { ...agent('a', 'done', 50), terminalId: null, title: null }
  const host = hostWith([native])
  const source = { kind: 'chat', worktreeId: 'p::/tmp/a', orcaSessionId: 'q1', title: '테스트',
    agent: 'claude', state: 'done', updatedAt: 50, lastAssistantMessage: '지금 Push할까요?' } as const
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [source],
    replyChat: async () => ({ accepted: true })
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  await worker.request('board.reply', { key: card!.key, text: '  Push 승인\n\n태그도 포함  ' })
  const stored = host.data().storage
  await worker.deactivate()

  const restored = hostWith([{ ...native, state: 'working' }], stored)
  restored.respond('workspace.open', { opened: true })
  restored.respond('workspace.readContext', { workspaceId: 'a', branch: 'main', displayName: 'main', terminals: [] })
  const renamed = { ...source, title: '변경된 이름', state: 'working' } as const
  let chats: Awaited<ReturnType<typeof listChats>> = [renamed]
  const focused: unknown[][] = []
  const looked: string[][] = []
  let resumable: Awaited<ReturnType<typeof findResumable>>
  restored.respond('agent.resume', { terminalId: 'resumed', started: true })
  const next = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => chats,
    findResumable: async (id, path) => { looked.push([id, path]); return resumable },
    focusChat: async (title, stillActive, answer) => {
      if (!await stillActive()) return false
      focused.push([title, answer])
      return true
    }
  }) }, { host: restored })
  const board = await next.request('board.get')
  assert.deepEqual(board.items, [])
  const [record] = board.activity!
  assert.deepEqual(record, {
    id: record!.id, at: record!.at, kind: 'reply', status: 'accepted', question: '지금 Push할까요?',
    followUp: { state: 'pending', at: record!.at },
    answer: 'Push 승인\n\n태그도 포함', title: '테스트', project: 'demo', workspace: 'a', canOpen: true
  })
  assert.equal(typeof record!.at, 'number')
  const input = { id: record!.id }
  assert.deepEqual(await next.request('board.openActivity', input), { opened: true })
  chats = [{ ...renamed, worktreeId: 'unrelated' }]
  assert.deepEqual(await next.request('board.openActivity', input), { opened: false })
  chats = []
  assert.deepEqual(await next.request('board.openActivity', input), { opened: false, reason: 'missing' })
  assert.equal(restored.callsOf('agent.resume').length, 0)
  resumable = { agent: 'codex', sessionId: 'provider-1' }
  assert.deepEqual(await next.request('board.openActivity', input), { opened: true })
  assert.deepEqual(looked, [['q1', '/tmp/a'], ['q1', '/tmp/a']])
  assert.deepEqual(restored.callsOf('agent.resume'),
    [{ workspaceId: 'a', agent: 'codex', sessionId: 'provider-1' }])
  assert.deepEqual(restored.callsOf('terminal.focus'), [{ terminalId: 'resumed' }])
  chats = [renamed, { ...renamed, orcaSessionId: 'duplicate-title', lastAssistantMessage: '다른 답' }]
  assert.deepEqual(await next.request('board.openActivity', input), { opened: true })
  assert.deepEqual(await next.request('board.openActivity', { id: 'missing' }), { opened: false })
  // The title alone is enough until another chat shares it.
  assert.deepEqual(focused, [['변경된 이름', undefined], ['변경된 이름', '지금 Push할까요?']])
  assert.equal(restored.callsOf('workspace.open').length, 2)
  await next.deactivate()
})

test('acknowledgment preserves the reviewed completion after a newer chat turn and restart', async () => {
  const native = { ...agent('a', 'done', 50), terminalId: null, title: null }
  const legacy = { entry: { id: 'legacy', at: 1, kind: 'dismissed', status: 'acknowledged', title: '예전 카드',
    project: 'demo', workspace: 'a', canOpen: false } }
  const host = hostWith([native], { decisionActivity: [legacy] })
  const fakeSecret = 'sk-' + 'x'.repeat(16)
  let chat = { kind: 'chat' as const, worktreeId: 'p::/tmp/a', orcaSessionId: 'q1', title: '완료 카드',
    agent: 'claude', state: 'done' as const, updatedAt: 50,
    lastAssistantMessage: '확인한 결과.\n' + fakeSecret + '\n' + 'x'.repeat(1800) }
  const definition = { ...main, default: (orca: Parameters<typeof main.setupBoard>[0]) => setup(orca, {
    listChats: async () => [chat]
  }) }
  const worker = await mountWorker(definition, { host })
  const [card] = (await worker.request('board.get')).items
  chat = { ...chat, updatedAt: 6000, lastAssistantMessage: '이후 작업 결과.' }
  const result = await worker.request('board.dismiss', { key: card!.key })
  const captured = result.activity?.[0]?.context
  assert.equal(captured?.kind, 'chat')
  assert.equal(captured?.text.length, 1500)
  assert.match(captured!.text, /^확인한 결과\.\n\[비공개\]/)
  assert.ok(captured!.text.endsWith('\n…'))
  assert.ok(!captured!.text.includes(fakeSecret))
  assert.equal(result.activity?.[1]?.context, undefined)
  await worker.request('board.refresh')
  const persisted = host.data().storage
  await worker.deactivate()

  const restarted = await mountWorker(definition, { host: hostWith([native], persisted) })
  const newBoard = await restarted.request('board.get')
  assert.equal(newBoard.items[0]?.since, 6000)
  assert.deepEqual(newBoard.activity?.[0]?.context, captured)
  assert.equal(newBoard.activity?.[1]?.id, 'legacy')
  assert.equal(newBoard.activity?.[1]?.context, undefined)
  await restarted.deactivate()
})

test('uses an existing completion summary and verification without another AI run', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  let calls = 0
  const report = { ...fakeReport, summary: '릴리스 빌드를 만들었습니다.', verification: '테스트 5개 통과' }
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [{ kind: 'chat', worktreeId: 'p::/tmp/a', orcaSessionId: 'q1', title: '완료 카드',
      agent: 'claude', state: 'done', updatedAt: 50, lastAssistantMessage: '빌드 단계가 끝났습니다.' }],
    readChat: async () => '대화 내용',
    analyze: async () => { calls++; return report }
  }) }, { host })
  const [card] = (await worker.request('board.get')).items
  const input = { key: card!.key }
  await worker.request('board.analyze', input)
  await tick()
  assert.deepEqual((await worker.request('board.get')).items[0]?.report, report)
  const result = await worker.request('board.dismiss', input)
  assert.deepEqual(result.activity?.[0]?.context, {
    kind: 'summary', text: '릴리스 빌드를 만들었습니다.\n\n검증 · 테스트 5개 통과'
  })
  assert.equal(calls, 1)
  await worker.deactivate()
})

test('records concurrent reply attempts and distinguishes a refusal from unknown delivery', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 50), terminalId: null, title: null }])
  const chats = ['accepted', 'refused', 'unknown'].map((id) => ({
    kind: 'chat' as const, worktreeId: 'p::/tmp/a', orcaSessionId: id,
    title: id, agent: 'claude', state: 'waiting' as const, updatedAt: 50
  }))
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => chats, pendingPrompt: async () => undefined,
    replyChat: async ({ orcaSessionId }) => {
      if (orcaSessionId === 'unknown') throw Object.assign(new Error('전송 결과 미확인'), { deliveryUnknown: true })
      return { accepted: orcaSessionId === 'accepted' }
    }
  }) }, { host })
  const board = await worker.request('board.get')
  await Promise.allSettled(board.items.map(({ key, title }) => worker.request('board.reply', { key, text: title })))
  const activity = (await worker.request('board.get')).activity!
  assert.equal(new Set(activity.map(record => record.id)).size, 3)
  assert.deepEqual(Object.fromEntries(activity.map(({ answer, status }) => [answer, status])), {
    accepted: 'accepted', refused: 'notSent', unknown: 'unconfirmed'
  })
  assert.equal((host.data().storage.decisionActivity as unknown[]).length, 3)
  await worker.deactivate()
})

test('changing effort refreshes only the matching kind and persists the CLI option', async () => {
  const host = hostWith([agent('one', 'waiting', 1), agent('two', 'done', 2)])
  const efforts: Array<string | undefined> = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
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
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => done ? [{ ...choiceChat, state: 'done', updatedAt: done }] : [choiceChat],
    pendingPrompt: pending,
    readChoices: async (_title, _q, _active, focus) => { assert.equal(focus, false); return choices },
    selectionAnchor: async () => 'a'.repeat(64),
    readResult: async (item, entry, tracking) => {
      assert.equal(entry.kind, 'selection')
      assert.deepEqual(tracking, { since: 50, anchor: 'a'.repeat(64) })
      return { state: 'reported', at: item.since, text: '점선으로 변경했어요.' }
    },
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
  const selectionActivity = (await worker.request('board.get')).activity!
  assert.deepEqual(selectionActivity.map(({ kind, status, answer }) => [kind, status, answer]),
    [['selection', 'verified', choices[1]]])
  await tick()
  assert.deepEqual(reports, [selection])
  assert.deepEqual((await worker.request('board.refresh')).items[0]!.selection, selection)
  done = 6000
  const later = await worker.request('board.refresh')
  assert.equal(later.items[0]!.selection, undefined)
  assert.deepEqual(later.activity?.[0]?.followUp, { state: 'reported', at: 55, text: '점선으로 변경했어요.' })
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
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [{ ...choiceChat, updatedAt }, ...(duplicate ? [{ ...choiceChat, orcaSessionId: 'other' }] : [])],
    pendingPrompt: async () => approval ? { kind: 'approval', text: question, options: [] } : pending(),
    readChoices: async (_title, _q, _active, focus) => focus ? choices : [],
    selectionAnchor: async () => undefined,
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
  assert.deepEqual((await worker.request('board.get')).activity?.map(({ status }) => status), ['notSent', 'notSent', 'notSent'])
  await worker.deactivate()
})

test('shows closing action requests without reviving dismissed or quoted questions', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  const text = '지금까지 개발한 기능을 모두 커밋하고 v0.3.0으로 Push할까요?'
  let updatedAt = 50
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [{ ...choiceChat, state: 'done', updatedAt, lastAssistantMessage: '설명\n\n**' + text + '**' }]
  }) }, { host })
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.kind, 'needs')
  assert.equal(card!.decisionQuestion, text)
  assert.equal(card!.key, 'q1@done@50')
  assert.equal(card!.canReply, true)
  const dismissed = await worker.request('board.dismiss', { key: card!.key })
  assert.equal(dismissed.items.length, 0)
  assert.deepEqual(dismissed.activity?.map(({ kind, status, question, answer }) => [kind, status, question, answer]),
    [['dismissed', 'dismissed', text, undefined]])
  assert.equal((await worker.request('board.refresh')).items.length, 0)
  updatedAt += 5000
  assert.equal((await worker.request('board.refresh')).items.length, 1)
  await worker.deactivate()
  for (const line of ['진행할까요?', '어떤 모델을 선택하시겠어요?', '지금 푸시해도 될까요?', '어떤 색이 좋으세요?', '어디에 저장하면 될까요?', 'Which folder should I use?', '어떤 색？', '원하는 색상을 알려주세요.']) {
    assert.equal(main.decisionQuestion(line), line)
  }
  for (const line of ['> 진행할까요?', '“진행할까요?”', '예시: 진행할까요?', 'Example: Why?']) {
    assert.equal(main.decisionQuestion(line), undefined)
  }
})

test('finds a question followed by options or a note, but not quoted or discussed ones', () => {
  for (const [message, question] of [
    ['고쳤습니다.\n\n어느 쪽으로 할까요?\n1. 최신순\n2. 이름순', '어느 쪽으로 할까요?'],
    ['고쳤습니다.\n\n**어느 쪽으로 할까요?**\n\n- 최신순\n- 이름순', '어느 쪽으로 할까요?'],
    ['바꿨습니다. 커밋할까요? 말씀하시기 전에는 하지 않겠습니다.', '커밋할까요?'],
    ['#297478 결과를 알려 드릴까요? 실패하면 다시 묻겠습니다.', '#297478 결과를 알려 드릴까요?'],
    ['Done.\n\nShould I push it? Tests pass.', 'Should I push it?']
  ] as const) assert.equal(main.decisionQuestion(message), question)
  for (const message of [
    '커밋할까요?\n\n커밋까지 마쳤습니다.',
    '초안입니다.\n\n> 반영해도 될까요?\n\n보내셔도 됩니다.',
    '초안입니다.\n```\n반영해도 될까요?\n```\n보내셔도 됩니다.',
    '왜 느릴까? 캐시가 없어서입니다.',
    '"새로 만들까요?" 창이 뜹니다.'
  ]) assert.equal(main.decisionQuestion(message), undefined)
})

test('finds a question the chat list cut off, reading each finished turn once', async () => {
  const host = hostWith([])
  let chat = quietChat('s', 1, { lastAssistantMessage: '고쳤습니다. 설명이 길어서 목록에서는 여기까지만 보'  })
  const reads: string[] = []
  let broken = true
  const worker = await mountWorker({ ...main, default: orca => setup(orca, { ...quietServices,
    listChats: async () => [chat],
    readAnswer: async id => {
      reads.push(id)
      if (broken) throw new Error('unavailable')
      return '고쳤습니다. 긴 설명.\n\n커밋할까요?\n1. 네\n2. 아니요'
    }
  }) }, { host })
  assert.equal((await worker.request('board.refresh')).items[0]!.kind, 'done')
  broken = false
  const [card] = (await worker.request('board.refresh')).items
  assert.deepEqual([card!.kind, card!.decisionQuestion], ['needs', '커밋할까요?'])
  await worker.request('board.refresh')
  assert.equal(reads.length, 2)
  chat = { ...chat, updatedAt: chat.updatedAt + 5000 }
  await worker.request('board.refresh')
  assert.equal(reads.length, 3)
  await worker.deactivate()
})

test('makes decision cards for new questions by default', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  let updatedAt = 50
  let lastAssistantMessage = '끝났습니다.'
  const calls: string[] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [{ ...choiceChat, state: 'done', updatedAt, lastAssistantMessage }],
    readChat: async () => lastAssistantMessage,
    analyze: async ({ kind }) => { calls.push(kind); return { ...fakeReport, options: ['네', '아니요'] } }
  }) }, { host })
  await worker.request('board.refresh')
  await tick()
  assert.deepEqual(calls, [])
  updatedAt += 5000
  lastAssistantMessage = '고쳤습니다. 커밋할까요? 말씀하시기 전에는 하지 않겠습니다.'
  await worker.request('board.refresh')
  await tick()
  assert.deepEqual(calls, ['needs'])
  assert.deepEqual((await worker.request('board.get')).items[0]?.report?.options, ['네', '아니요'])
  await worker.deactivate()
})

test('unchanged questions preserve card identity across tool updates while since stays fresh', async () => {
  const host = hostWith([{ ...agent('a', 'waiting', 50), terminalId: null, title: null }])
  let updatedAt = 50
  let text = '진행할까요?'
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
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

test('direct decisions skip AI and retain the original question across clarification and restart', async () => {
  const native = { ...agent('a', 'done', 50), terminalId: null, title: null }
  const host = hostWith([native], { settings })
  const decision = { question: '배포 대상을 고르세요', options: ['개발', '운영'], recommendation: '개발', reason: '검증 필요' }
  let chat: Awaited<ReturnType<typeof listChats>>[number] = { ...choiceChat, state: 'working' }
  const sent: string[] = []
  let analyses = 0
  let reads = 0
  const definition = { ...main, default: (orca: Parameters<typeof main.setupBoard>[0]) => setup(orca, {
    listChats: async () => [chat],
    readChat: async () => '완료',
    readDirect: async () => { reads++; return decision },
    readClarification: async (_, expected) => expected === sent[0] ? '개발 환경입니다.' : undefined,
    replyChat: async (_, text) => { sent.push(text); return { accepted: true } },
    analyze: async () => { analyses++; return fakeReport }
  }) }
  const worker = await mountWorker(definition, { host })
  await worker.request('board.get')
  chat = { ...chat, state: 'done', updatedAt: 51, lastAssistantMessage: '[orca-decision]\n{"question":"배포 대상을 고르세요"}' }
  const [card] = (await worker.request('board.refresh')).items
  assert.equal(card!.kind, 'needs')
  assert.equal(card!.decisionQuestion, decision.question)
  assert.deepEqual(card!.direct, decision)
  await worker.request('board.refresh')
  assert.equal(reads, 1)
  const input = { key: card!.key, text: '현재 환경은?' }
  await assert.rejects(worker.request('board.ask', { ...input, text: ' ' }))
  await assert.rejects(worker.request('board.ask', { ...input, text: 'a'.repeat(1001) }))
  assert.deepEqual(await worker.request('board.ask', input), { accepted: true })
  assert.match(sent[0]!, /실행하거나 승인으로 해석하지 말고/)
  assert.match(sent[0]!, /배포 대상을 고르세요/)
  assert.match(sent[0]!, /현재 환경은/)
  await assert.rejects(worker.request('board.ask', input))
  await assert.rejects(worker.request('board.reply', input))
  chat = { ...chat, state: 'working', updatedAt: 52 }
  const waiting = await worker.request('board.refresh')
  assert.equal(waiting.working, 1)
  assert.equal(waiting.items[0]?.askPending, true)
  assert.equal(waiting.items[0]?.canReply, false)
  assert.equal(waiting.items[0]?.decisionQuestion, decision.question)
  assert.equal(waiting.activity?.length, 0)
  const saved = host.data().storage
  await worker.deactivate()

  chat = { ...chat, state: 'done', updatedAt: 53, lastAssistantMessage: '개발 환경입니다.' }
  const restarted = await mountWorker(definition, { host: hostWith([native], saved) })
  const [returned] = (await restarted.request('board.refresh')).items
  const exchanges = [{ question: '현재 환경은?', answer: '개발 환경입니다.' }]
  assert.deepEqual(returned!.direct, decision)
  assert.deepEqual(returned!.clarifications, exchanges)
  assert.equal(returned!.canReply, true)
  assert.equal(analyses, 0)
  await assert.rejects(restarted.request('board.reply', input))
  await restarted.request('board.reply', { key: returned!.key, text: '개발' })
  assert.equal(sent.length, 2)
  assert.equal(sent[1], '원래 결정: 배포 대상을 고르세요\n최종 답변: 개발')
  const [activity] = (await restarted.request('board.get')).activity!
  assert.equal(activity!.question, decision.question)
  assert.equal(activity!.answer, '개발')
  assert.equal(activity!.followUp?.state, 'pending')
  assert.deepEqual(activity!.clarifications, exchanges)
  await restarted.deactivate()
})

test('clarification respects a native approval and does not attach an unrelated answer', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  let chat: Awaited<ReturnType<typeof listChats>>[number] = { ...choiceChat, state: 'done', lastAssistantMessage: 'Push할까요?' }
  let sends = 0
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [chat],
    replyChat: async () => ({ accepted: ++sends > 1 }),
    readClarification: async () => undefined,
    pendingPrompt: async () => ({ kind: 'approval', text: '권한 요청', options: [] })
  }) }, { host })
  const [card] = (await worker.request('board.get')).items
  const ask = { key: card!.key, text: '왜?' }
  assert.deepEqual(await worker.request('board.ask', ask), { accepted: false })
  assert.equal((await worker.request('board.refresh')).items[0]?.canReply, true)
  assert.deepEqual(await worker.request('board.ask', ask), { accepted: true })
  chat = { ...chat, state: 'waiting', updatedAt: 60 }
  const [approval] = (await worker.request('board.refresh')).items
  assert.equal(approval!.prompt?.kind, 'approval')
  await assert.rejects(worker.request('board.ask', { ...ask, key: approval!.key }))
  chat = { ...chat, state: 'done', updatedAt: 65, lastAssistantMessage: '새 요청 완료.' }
  const [unrelated] = (await worker.request('board.refresh')).items
  assert.equal(unrelated!.kind, 'done')
  assert.equal(unrelated!.clarifications, undefined)
  assert.equal(unrelated!.decisionQuestion, undefined)
  assert.equal(sends, 2)
  await worker.deactivate()
})

test('repeated clarification questions keep separate answers and are archived on dismissal', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  let updatedAt = 50
  const prompts: string[] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => [{ ...choiceChat, state: 'done', updatedAt,
      lastAssistantMessage: updatedAt === 50 ? 'Push할까요?' : '추가 설명' }],
    replyChat: async (_, text) => { prompts.push(text); updatedAt += 5000; return { accepted: true } },
    readClarification: async (_, text) => '설명 ' + (prompts.indexOf(text) + 1)
  }) }, { host })
  let card = (await worker.request('board.get')).items[0]!
  for (let n = 1; n <= 2; n++) {
    await worker.request('board.ask', { key: card.key, text: '자세히 알려주세요.' })
    card = (await worker.request('board.refresh')).items[0]!
    assert.equal(card.decisionQuestion, 'Push할까요?')
    assert.equal(card.clarifications?.length, n)
    assert.equal(card.clarifications?.at(-1)?.answer, '설명 ' + n)
  }
  const dismissed = await worker.request('board.dismiss', { key: card.key })
  assert.deepEqual(dismissed.activity?.[0]?.clarifications, card.clarifications)
  assert.equal(dismissed.activity?.[0]?.status, 'dismissed')
  assert.deepEqual((await worker.request('board.refresh')).items, [])
  assert.deepEqual(host.data().storage.clarificationThreads, [])
  await worker.deactivate()
})

test('follows an admitted reply through restart and hides private receipt data from the panel', async () => {
  const native = { ...agent('a', 'done', 50), terminalId: null, title: null }
  const host = hostWith([native])
  let chat: Awaited<ReturnType<typeof listChats>>[number] = { ...choiceChat, state: 'done', lastAssistantMessage: '배포할까요?' }
  const anchor = 'a'.repeat(64)
  let reads = 0
  let sends = 0
  const definition = { ...main, default: (orca: Parameters<typeof main.setupBoard>[0]) => setup(orca, {
    listChats: async () => [chat],
    replyChat: async () => { sends++; return { accepted: true, requestId: 'private-request', anchor } },
    pendingPrompt: async () => undefined,
    readResult: async (item, entry, tracking) => {
      reads++
      assert.equal(entry.answer, '예')
      assert.deepEqual(tracking, { since: 50, requestId: 'private-request', anchor })
      assert.equal(item.decisionQuestion, '계속할까요?')
      if (reads === 1) throw new Error('temporary CLI failure')
      return { state: 'reported', at: item.since, text: '배포했습니다. 계속할까요?' }
    }
  }) }
  const worker = await mountWorker(definition, { host })
  const [card] = (await worker.request('board.get')).items
  assert.deepEqual(await worker.request('board.reply', { key: card!.key, text: '예' }), { accepted: true })
  const pending = await worker.request('board.refresh')
  const id = pending.activity![0]!.id
  assert.equal(pending.activity![0]!.followUp?.state, 'pending')
  assert.equal(JSON.stringify(pending).includes('private-request'), false)
  assert.equal(JSON.stringify(pending).includes(anchor), false)
  chat = { ...chat, state: 'working', updatedAt: 51 }
  const working = await worker.request('board.refresh')
  assert.equal(working.items.length, 0)
  assert.equal(working.activity![0]!.followUp?.state, 'working')
  const storage = host.data().storage
  await worker.deactivate()

  chat = { ...chat, state: 'waiting', updatedAt: 52 }
  const restarted = await mountWorker(definition, { host: hostWith([native], storage) })
  assert.equal((await restarted.request('board.get')).activity![0]!.followUp?.state, 'waiting')
  assert.equal(reads, 0)
  chat = { ...chat, state: 'done', updatedAt: 53, lastAssistantMessage: '배포했습니다. 계속할까요?' }
  await restarted.request('board.refresh')
  for (let i = 0; i < 6; i++) await restarted.request('board.refresh')
  assert.equal(reads, 1)
  await new Promise(resolve => setTimeout(resolve, 1600))
  const completed = await restarted.request('board.refresh')
  assert.equal(completed.activity!.length, 1)
  assert.equal(completed.activity![0]!.id, id)
  assert.deepEqual(completed.activity![0]!.followUp, { state: 'reported', at: 53, text: '배포했습니다. 계속할까요?' })
  chat = { ...chat, updatedAt: 54, lastAssistantMessage: '별개 대화입니다.' }
  assert.deepEqual((await restarted.request('board.refresh')).activity, completed.activity)
  assert.equal(reads, 2)
  assert.equal(sends, 1)
  await restarted.deactivate()
})

test('does not attribute a result from another workspace or an ambiguous session to the decision', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  const source = { ...choiceChat, state: 'done' as const, lastAssistantMessage: '계속할까요?' }
  let chats: Awaited<ReturnType<typeof listChats>> = [source]
  let reads = 0
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => chats,
    replyChat: async () => ({ accepted: true }),
    readResult: async () => { reads++; return { state: 'reported', at: 51, text: '무관한 결과' } }
  }) }, { host })
  const [item] = (await worker.request('board.get')).items
  await worker.request('board.reply', { key: item!.key, text: '예' })
  chats = [{ ...source, updatedAt: 51 }, { ...source, updatedAt: 51, worktreeId: 'other' }]
  const result = await worker.request('board.refresh')
  assert.equal(result.activity![0]!.followUp?.state, 'unknown')
  assert.equal(result.activity![0]!.followUp?.text, undefined)
  chats = [{ ...source, updatedAt: 52 }]
  await worker.request('board.refresh')
  assert.equal(reads, 0)
  await worker.deactivate()
})

test('only checks provable recent legacy replies and expires unresolved decisions without rereading unrelated turns', async () => {
  const now = Date.now()
  const chat = { ...choiceChat, state: 'done' as const, updatedAt: now, lastAssistantMessage: '응답' }
  const record = (id: string, age: number) => ({
    entry: { id, at: now - age, kind: 'reply', status: 'accepted', title: '채팅', project: 'demo',
      workspace: 'a', question: '진행할까요?', answer: '예', canOpen: true },
    target: { orcaSessionId: id, worktreeId: chat.worktreeId, workspaceId: 'a' }
  })
  const expired = record('expired', 25 * 60 * 60 * 1000)
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }], {
    decisionActivity: [
      record('legacy', 1000),
      { ...expired, entry: { ...expired.entry, followUp: { state: 'pending', at: expired.entry.at } }, tracking: { since: 10 } },
      record('too-old', 26 * 60 * 60 * 1000)
    ]
  })
  const checked: string[] = []
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => ['legacy', 'expired', 'too-old'].map(orcaSessionId => ({ ...chat, orcaSessionId })),
    readResult: async (item, entry, tracking) => {
      checked.push(entry.id)
      assert.equal(tracking.since, entry.at)
      return { state: 'reported', text: '응답', at: item.since }
    }
  }) }, { host })
  const board = await worker.request('board.get')
  assert.deepEqual(board.activity?.map(entry => entry.followUp?.state), ['reported', 'unknown', undefined])
  await worker.request('board.refresh')
  assert.deepEqual(checked, ['legacy'])
  await worker.deactivate()
})

test('recovers old unconfirmed result lookups once, skipping conversations that have moved on', async () => {
  const now = Date.now()
  const agents = [{ ...agent('a', 'done', 50), terminalId: null, title: null }]
  const chats = ['matched', 'ambiguous', 'changed'].map(orcaSessionId => ({
    ...choiceChat, orcaSessionId, state: 'done' as const, lastAssistantMessage: '응답',
    updatedAt: orcaSessionId === 'changed' ? now : now - 500
  }))
  const host = hostWith(agents, { decisionActivity: chats.map(chat => ({
    entry: { id: chat.orcaSessionId, at: now - 1000, kind: 'reply', status: 'accepted', title: '채팅',
      project: 'demo', workspace: 'a', question: '진행할까요?', answer: '예', canOpen: true,
      followUp: { state: 'unknown', at: now - 100 } },
    target: { orcaSessionId: chat.orcaSessionId, worktreeId: chat.worktreeId, workspaceId: 'a' }
  })) })
  const reads: string[] = []
  const definition = { ...main, default: (orca: Parameters<typeof main.setupBoard>[0]) => setup(orca, {
    listChats: async () => chats,
    readResult: async (item, entry, proof) => {
      reads.push(entry.id)
      assert.deepEqual(proof, { since: entry.at })
      return entry.id === 'matched' ? { state: 'reported', at: item.since, text: '응답' } : { state: 'unknown', at: item.since }
    }
  }) }
  const worker = await mountWorker(definition, { host })
  const board = await worker.request('board.get')
  assert.deepEqual(board.activity?.map(entry => entry.followUp?.state), ['reported', 'unknown', 'unknown'])
  await worker.request('board.refresh')
  await worker.deactivate()
  const restarted = await mountWorker(definition, { host: hostWith(agents, host.data().storage) })
  await restarted.request('board.get')
  assert.deepEqual(reads.sort(), ['ambiguous', 'matched'])
  await restarted.deactivate()
})

test('coalesces refreshes that arrive while a result is being verified', async () => {
  const host = hostWith([{ ...agent('a', 'done', 50), terminalId: null, title: null }])
  let chat = { ...choiceChat, state: 'done' as const, updatedAt: 50, lastAssistantMessage: '진행할까요?' }
  let resolveRead!: () => void
  const blocked = new Promise<void>(resolve => { resolveRead = resolve })
  let reads = 0
  const worker = await mountWorker({ ...main, default: orca => setup(orca, {
    listChats: async () => { reads++; return [chat] },
    replyChat: async () => ({ accepted: true }),
    readResult: async item => { await blocked; return { state: 'reported', at: item.since, text: '결과' } }
  }) }, { host })
  const [card] = (await worker.request('board.get')).items
  await worker.request('board.reply', { key: card!.key, text: '예' })
  chat = { ...chat, updatedAt: 51, lastAssistantMessage: '결과' }
  const initial = worker.request('board.refresh')
  // Let the original debounced post-send refresh fire while verification is blocked.
  await new Promise(resolve => setTimeout(resolve, 450))
  chat = { ...chat, updatedAt: 52, lastAssistantMessage: '다음 질문인가요?' }
  const late = [worker.request('board.refresh'), worker.request('board.refresh')]
  resolveRead()
  await Promise.all([initial, ...late])
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal((await worker.request('board.get')).items[0]?.since, 52)
  assert.equal(reads, 3)
  await worker.deactivate()
})

test('prunes older legacy decisions on load and retains only the newest 20 after insertion', async () => {
  const legacy = Array.from({ length: 30 }, (_, index) => ({
    entry: { id: String(index), at: index, kind: 'dismissed', status: 'acknowledged',
      title: '과거 기록', project: 'demo', workspace: 'a', canOpen: false }
  }))
  const host = hostWith([agent('t2', 'done', 50)], { decisionActivity: legacy })
  const worker = await mountWorker(offline, { host })
  const board = await worker.request('board.get')
  const newest = legacy.slice(10).reverse()
  assert.deepEqual(board.activity, newest.map(record => record.entry))
  assert.deepEqual(host.data().storage.decisionActivity, newest)
  const updated = await worker.request('board.dismiss', { key: board.items[0]!.key })
  assert.equal(updated.activity?.length, 20)
  assert.equal(updated.activity?.[0]?.title, 't2')
  assert.deepEqual(updated.activity?.slice(1), newest.slice(0, 19).map(record => record.entry))
  assert.deepEqual(host.data().storage.decisionActivity, updated.activity!.map(entry => ({ entry })))
  await worker.deactivate()
})
