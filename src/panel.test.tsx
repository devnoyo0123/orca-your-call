import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Board, BoardItem } from './protocol'

const item = (key: string, kind: BoardItem['kind']): BoardItem => ({
  key, kind, title: `session ${key}`, agent: 'claude', project: 'demo', workspace: 'main', workspaceId: 'w', terminalId: key, since: 1000
})

test('lists, opens, dismisses and follows the worker', async () => {
  const start: Board = { items: [item('n', 'needs'), item('d', 'done')], working: 2, incomplete: false }
  const opened: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => start,
      'board.output': () => ({ text: 'A or B?' }),
      'board.open': ({ key }) => { opened.push(key); return { opened: true } },
      'board.dismiss': () => ({ ...start, items: [start.items[0]!] })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '내 결정 1' }))
  await view.toggle({ label: 'session n' })
  assert.ok(JSON.stringify(view.tree()).includes('A or B?'))
  await view.press(view.findAll({ role: 'button', text: '세션 열기' })[0]!)
  assert.deepEqual(opened, ['n'])
  await view.press({ text: '확인함' })
  assert.equal(view.find({ text: '확인함' }), null)
  await view.post('board.changed', { items: [], working: 0, incomplete: false })
  assert.ok(view.find({ text: '내 결정 0' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
