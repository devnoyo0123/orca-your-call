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

const chat = { ...item('chat', 'needs'), terminalId: null, orcaSessionId: '12345678', canReply: true }
const settings = { auto: false, needs: { provider: 'claude', name: '' }, done: { provider: 'claude', name: '' } } as const
const current = { items: [chat], working: 0, incomplete: false, settings }
const report = {
  summary: '회원 탈퇴', question: '데이터를 어떻게 할까요?', recommendation: '보관 권장',
  options: ['30일 보관', '기한 조정'], verification: '테스트 미실행', followUp: '기간 결정',
  git: 'M User.java', model: 'Claude'
}

test('AI choices are editable drafts and require explicit confirmation', async () => {
  const sends: string[] = []
  const host = mockHost({ requests: {
    'board.get': () => current,
    'board.analyze': () => ({ ...current, items: [{ ...chat, report }] }),
    'board.reply': ({ key, text }) => { sends.push(key, text); return { accepted: true } }
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '결정 카드 만들기' })
  assert.ok(view.find({ text: report.question }))
  await view.press({ text: '30일 보관' })
  await view.type({ label: '답장' }, ' 후 삭제')
  await view.press({ text: '전송 전 확인' })
  assert.ok(JSON.stringify(view.tree()).includes('30일 보관 후 삭제'))
  assert.ok(JSON.stringify(view.tree()).includes('demo · main · session chat · 12345678'))
  assert.deepEqual(sends, [])
  await view.press({ text: '이 채팅에 전송' })
  assert.deepEqual(sends, ['chat', '30일 보관 후 삭제'])
  assert.equal(view.find({ text: '이 채팅에 전송' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('edits separate CLI choices and enables automation only when saved', async () => {
  const saved: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => current,
    'board.models': () => ({ claude: [{ id: 'sonnet', label: 'Sonnet' }], codex: [{ id: 'gpt', label: 'GPT' }] }),
    'board.settings': (input) => { saved.push(input); return { ...current, settings: input } }
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'AI 설정' })
  await view.select({ label: '결정 카드 모델' }, 'sonnet')
  await view.select({ label: '완료 요약' }, 'codex')
  await view.select({ label: '완료 요약 모델' }, 'gpt')
  await view.select({ label: '완료 요약 모델' }, '__custom__')
  await view.type({ label: '완료 요약 모델 ID' }, 'custom', { replace: true })
  await view.toggle({ label: '새로 답이 필요하거나 완료된 세션 자동 분석' })
  assert.deepEqual(saved, [])
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved, [{ needs: { provider: 'claude', name: 'sonnet' }, auto: true, done: { provider: 'codex', name: 'custom' } }])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('completed terminal reports show Git evidence and do not offer chat replies', async () => {
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [{ ...item('t', 'done'), report }] })
  } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '검증 · 테스트 미실행' }))
  await view.toggle({ label: '작업 공간 Git 변경' })
  assert.ok(JSON.stringify(view.tree()).includes(report.git))
  assert.equal(view.find({ text: '추가 요청' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('keeps saved model IDs accessible when the model catalog fails', async () => {
  const saved: unknown[] = []
  const config = { ...settings, needs: { ...settings.needs, name: 'my-version', effort: 'high' } }
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, settings: config }),
    'board.models': () => { throw new Error('unavailable') },
    'board.settings': (input) => { saved.push(input); return { ...current, settings: input } }
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'AI 설정' })
  assert.ok(view.find({ label: '결정 카드 모델 ID' }))
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved, [config])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('uses model-specific effort levels independently, clearing them on model and provider changes', async () => {
  const saved: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => current,
    'board.models': () => ({
      claude: [{ id: 'limited', label: 'Limited', efforts: [] }],
      codex: [{ id: 'gpt', label: 'GPT', efforts: [{ value: 'ultra', label: 'Ultra' }] }]
    }),
    'board.settings': (input) => { saved.push(input); return { ...current, settings: input } }
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'AI 설정' })
  await view.select({ label: '결정 카드 추론 강도 (Effort)' }, 'high')
  await view.select({ label: '완료 요약' }, 'codex')
  await view.select({ label: '완료 요약 모델' }, 'gpt')
  await view.select({ label: '완료 요약 추론 강도 (Effort)' }, 'ultra')
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved[0], {
    needs: { provider: 'claude', name: '', effort: 'high' },
    done: { provider: 'codex', name: 'gpt', effort: 'ultra' }, auto: false
  })
  assert.ok(view.find({ text: '결정 claude (high) · 요약 gpt (ultra)' }))
  await view.press({ label: 'AI 설정' })
  await view.select({ label: '결정 카드 모델' }, 'limited')
  assert.ok(view.find({ text: '이 모델은 추론 강도를 지원하지 않습니다.' }))
  await view.select({ label: '완료 요약' }, 'claude')
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved[1], { ...settings, needs: { provider: 'claude', name: 'limited' } })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('clears a stale effort when the selected model now has no effort levels', async () => {
  const saved: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, settings: { ...settings, needs: { provider: 'claude', name: 'limited', effort: 'high' } } }),
    'board.models': () => ({ claude: [{ id: 'limited', label: 'Limited', efforts: [] }], codex: [] }),
    'board.settings': (input) => { saved.push(input); return { ...current, settings: input } }
  } })
  const view = await mount(panel, { host })
  await view.press({ label: 'AI 설정' })
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved, [{ ...settings, needs: { provider: 'claude', name: 'limited' } }])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

const question = { kind: 'question' as const, text: '모양을 고르세요', options: ['원형', '사각형'] }
const prompted = { ...current, items: [{ ...chat, prompt: question, report }] }

test('real choices replace AI drafts and confirmation carries the original option set', async () => {
  const requests: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [{ ...chat, report, prompt: { ...question, options: [] } }] }),
    'board.choices': ({ key }) => { requests.push(key); return prompted },
    'board.choose': input => { requests.push(input); return { accepted: true } }
  } })
  const view = await mount(panel, { host })
  assert.equal(view.find({ text: '답장' }), null)
  assert.equal(view.find({ text: report.options[0]! }), null)
  assert.ok(view.find({ text: report.recommendation }))
  await view.press({ text: '선택지 불러오기' })
  await view.press({ text: '원형' })
  assert.ok(view.find({ text: 'demo · main · session chat · 12345678' }))
  assert.ok(view.find({ text: question.text }))
  await view.press({ text: '다시 선택' })
  await view.press({ text: '사각형' })
  assert.deepEqual(requests, [chat.key])
  await view.press({ text: '이 답으로 제출' })
  assert.deepEqual(requests, [chat.key, { key: chat.key, question: question.text, options: question.options, index: 1 }])
  assert.equal(view.find({ text: '이 답으로 제출' }), null)
  assert.equal(view.find({ text: '원형' }), null)
  await view.post('board.changed', { ...current, items: [{ ...chat, kind: 'done', selection: { question: question.text, answer: '사각형' } }] })
  assert.ok(view.find({ text: '사각형' }))
  assert.ok(view.find({ text: question.text }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('invalidates outdated choices and offers no answer controls for permissions', async () => {
  const host = mockHost({ requests: {
    'board.get': () => prompted,
    'board.choose': () => ({ accepted: false })
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '원형' })
  await view.post('board.changed', { ...current, items: [{ ...chat, prompt: { ...question, options: ['다른 보기'] } }] })
  assert.equal(view.find({ text: '이 답으로 제출' }), null)
  await view.press({ text: '다른 보기' })
  await view.press({ text: '이 답으로 제출' })
  assert.ok(view.find({ text: '선택 결과를 확인할 수 없습니다. 다시 누르기 전에 세션에서 확인해 주세요.' }))
  await view.post('board.changed', { ...current, items: [{ ...chat, report, canReply: false, prompt: { ...question, kind: 'approval' } }] })
  for (const text of ['답장', '원형', '선택지 불러오기', '이 답으로 제출', report.options[0]!]) {
    assert.equal(view.find({ text }), null)
  }
  assert.ok(view.find({ text: '세션 열기' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('shows a closing question during analysis and hides it without replying', async () => {
  const decisionQuestion = '지금 Push할까요?'
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [{ ...chat, decisionQuestion, analyzing: true }] }),
    'board.dismiss': () => ({ ...current, items: [] })
  } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: decisionQuestion }))
  assert.ok(view.find({ text: '답장' }))
  assert.equal(view.find({ text: '확인함' }), null)
  await view.press({ text: '답하지 않고 숨기기' })
  assert.ok(view.find({ text: '내 결정 0' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
