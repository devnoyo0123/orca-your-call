import { assert, test } from 'orca/testing'
import { findResumable } from './resume'

const hit = (orcaId: string, sessionId: string) => ({ agent: 'codex', sessionId, structuredSession: { sessionId: orcaId } })
const runner = (places: unknown[], hits: unknown[][], calls: string[][] = []) => async (...args: string[]) => {
  calls.push(args)
  if (args[1] === 'show') return JSON.stringify({ result: { places } })
  if (args[1] === 'read') {
    return JSON.stringify({ result: { agent: 'codex', entries: [
      { kind: 'message', role: 'user', text: '--사과를 "골라" 줘' }, { kind: 'message', role: 'assistant', text: '사과입니다.' }
    ] } })
  }
  return JSON.stringify({ result: { hits: hits.shift() ?? [] } })
}

test('maps a closed chat to its exact provider session', async () => {
  const calls: string[][] = []
  const run = runner([], [[hit('other', 'p0')], [hit('other', 'p0'), hit('q1', 'p1')]], calls)
  assert.deepEqual(await findResumable('q1', '/tmp/a', run), { agent: 'codex', sessionId: 'p1' })
  const searches = calls.filter(args => args[0] === 'search')
  assert.deepEqual(searches.map(args => args[2]), ['사과를 골라 줘', '사과입니다'])
  assert.ok(searches.every(args => args[args.indexOf('--path') + 1] === '/tmp/a'))
})

test('refuses open, unmatched or ambiguous chats', async () => {
  assert.equal(await findResumable('q1', '/tmp/a', runner([{ kind: 'chat' }], [[hit('q1', 'p1')]])), undefined)
  assert.equal(await findResumable('q1', '/tmp/a', runner([], [[hit('other', 'p1')]])), undefined)
  assert.equal(await findResumable('q1', '/tmp/a', runner([], [[hit('q1', 'p1'), hit('q1', 'p2')]])), undefined)
})
