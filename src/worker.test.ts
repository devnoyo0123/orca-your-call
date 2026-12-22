import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const workspace = (id: string, terminalCount = 1) => ({
  id, kind: 'folder', name: id, project: 'demo', projectId: 'p', path: `/tmp/${id}`, branch: null, hostId: 'local',
  status: { state: 'active', unread: false, terminalCount, lastActivityAt: null }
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
