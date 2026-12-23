import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { Board, BoardItem, DecisionActivity } from './protocol'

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

test('keeps exact decision activity accessible after the live card leaves the board', async () => {
  const entry: DecisionActivity = {
    id: 'push', at: Date.UTC(2026, 11, 23, 1, 0), kind: 'reply', status: 'accepted', title: '릴리스 결정',
    project: 'demo', workspace: 'main', question: 'Push할까요?', answer: 'Push 승인\n태그도 함께', canOpen: true
  }
  const opened: string[] = []
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, activity: [] }),
    'board.openActivity': ({ id }) => { opened.push(id); return { opened: false } }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ label: '최근 결정 기록' })
  assert.ok(view.find({ text: '아직 기록된 결정이 없습니다.' }))
  await view.post('board.changed', {
    ...current, items: [], working: 1,
    activity: [entry, {
      ...entry, id: 'checked', at: entry.at - 1000, title: '테스트 결과', kind: 'dismissed', status: 'acknowledged',
      question: undefined, answer: undefined, canOpen: false
    }, {
      ...entry, id: 'hidden', at: entry.at - 2000, title: '배포 질문', kind: 'dismissed', status: 'dismissed', question: '배포할까요?',
      answer: undefined, canOpen: false
    }]
  })
  assert.ok(view.find({ text: '내 결정 0' }))
  assert.match(JSON.stringify(view.tree()), /최근 결정 기록.*3건.*Push 승인 태그도 함께 · 메시지 접수됨.*완료 카드 확인함.*답하지 않고 숨김/)
  assert.ok(view.find({ label: 'Push할까요?' }))
  assert.ok(view.find({ label: '테스트 결과' }))
  assert.ok(view.find({ label: '배포할까요?' }))
  assert.equal(JSON.stringify(view.tree()).includes(JSON.stringify(entry.answer!)), false)
  await view.toggle({ label: 'Push할까요?' })
  assert.match(JSON.stringify(view.tree()), /릴리스 결정 · .*demo · main/)
  assert.ok(JSON.stringify(view.tree()).includes(JSON.stringify(entry.answer!)))
  await view.press({ text: '원래 세션 열기' })
  assert.deepEqual(opened, ['push'])
  assert.ok(view.find({ text: '원래 세션을 열지 못했습니다.' }))
  await view.toggle({ label: '배포할까요?' })
  assert.equal(view.find({ text: '원래 세션 열기' }), null)
  await view.post('board.changed', { ...current, activityUnavailable: true })
  assert.ok(view.find({ text: '결정 기록을 모두 불러오거나 저장하지 못했습니다.' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('shows ten recent decisions at first and resets the limit when history closes', async () => {
  const activity = Array.from({ length: 20 }, (_, i): DecisionActivity => ({
    id: String(i), at: 2000 - i, kind: 'reply', status: 'accepted', title: '테스트',
    question: `질문 ${i + 1}번`, answer: '승인', project: 'demo', workspace: 'main', canOpen: true
  }))
  const host = mockHost({ requests: { 'board.get': () => ({ ...current, items: [], activity }) } })
  const view = await mount(panel, { host })
  await view.toggle({ label: '최근 결정 기록' })
  assert.match(JSON.stringify(view.tree()), /최근 결정 기록.*20건/)
  assert.ok(view.find({ label: '질문 10번' }))
  assert.equal(view.find({ label: '질문 11번' }), null)
  await view.press({ text: '더 보기' })
  await view.toggle({ label: '질문 20번' })
  assert.ok(view.find({ text: '원래 세션 열기' }))
  await view.press({ text: '접기' })
  assert.equal(view.find({ label: '질문 11번' }), null)
  await view.press({ text: '더 보기' })
  await view.toggle({ label: '최근 결정 기록' })
  await view.toggle({ label: '최근 결정 기록' })
  assert.equal(view.find({ label: '질문 11번' }), null)
  await view.post('board.changed', { ...current, activity: activity.slice(0, 10) })
  assert.equal(view.find({ text: '더 보기' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('updates a single decision with an agent follow-up while retaining its receipt and answer', async () => {
  const entry: DecisionActivity = {
    id: 'follow', at: 1000, kind: 'selection', status: 'verified', title: '릴리스 결정',
    project: 'demo', workspace: 'main', question: 'Push할까요?', answer: 'Push 승인', canOpen: true
  }
  const host = mockHost({ requests: { 'board.get': () => ({ ...current, items: [] }) } })
  const view = await mount(panel, { host })
  await view.toggle({ label: '최근 결정 기록' })
  for (const [state, label] of [
    ['pending', '에이전트 응답 대기 중'], ['working', '에이전트 작업 중'],
    ['waiting', '에이전트가 추가 입력을 기다립니다'], ['unknown', '후속 응답 미확인'],
    ['failed', '에이전트 응답 오류']
  ] as const) {
    await view.post('board.changed', { ...current, items: [], activity: [{ ...entry, followUp: { state, at: 2000 } }] })
    assert.match(JSON.stringify(view.tree()), /최근 결정 기록.*1건.*Push할까요\?.*선택한 답 확인됨/)
    assert.ok(view.find({ text: '내 결정 0' }))
    assert.ok(view.find({ text: '내 답변 · Push 승인' }))
    assert.ok(view.find({ text: label }))
  }
  const text = '태그 Push 성공, main Push 실패.\n' + '추가 검토가 필요합니다. '.repeat(12) + '끝'
  const at = Date.UTC(2026, 11, 23, 10, 7)
  await view.post('board.changed', { ...current, items: [], activity: [{
    ...entry, kind: 'reply', status: 'accepted', followUp: { state: 'reported', text, at }
  }] })
  assert.match(JSON.stringify(view.tree()), /메시지 접수됨.*내 답변 · Push 승인.*에이전트 답변 · 태그 Push 성공, main Push 실패.*…/)
  assert.equal(JSON.stringify(view.tree()).includes(JSON.stringify(text)), false)
  await view.toggle({ label: 'Push할까요?' })
  const time = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }).format(at)
  assert.ok(view.find({ text: '에이전트 답변 · ' + time }))
  assert.ok(view.find({ label: '저장된 후속 응답' }))
  assert.ok(JSON.stringify(view.tree()).includes(JSON.stringify(text)))
  assert.ok(view.find({ text: '원래 세션 열기' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('shows completion acknowledgments in the same decision history with their original session link', async () => {
  const acknowledged: DecisionActivity = {
    id: 'checked', at: Date.UTC(2026, 11, 23, 1, 0), kind: 'dismissed', status: 'acknowledged', title: '보드 기능 제안',
    project: 'cowave', workspace: 'main', canOpen: true
  }
  const opened: string[] = []
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [], activity: [acknowledged, { ...acknowledged, id: 'demo', title: 'AI 보드 연습 0.2' }] }),
    'board.openActivity': ({ id }) => { opened.push(id); return { opened: true } }
  } })
  const view = await mount(panel, { host })
  await view.toggle({ label: '최근 결정 기록' })
  assert.equal(view.find({ text: '아직 기록된 결정이 없습니다.' }), null)
  assert.equal(view.find({ label: '완료 카드 확인 기록' }), null)
  assert.match(JSON.stringify(view.tree()), /최근 결정 기록.*2건.*보드 기능 제안.*완료 카드 확인함.*cowave · main/)
  assert.ok(view.find({ label: 'AI 보드 연습 0.2' }))
  await view.toggle({ label: '보드 기능 제안' })
  assert.ok(view.find({ text: '이 확인 기록에는 저장된 완료 내용이 없습니다.' }))
  await view.press({ text: '원래 세션 열기' })
  assert.deepEqual(opened, ['checked'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('previews saved completion content and reveals the original captured text with its source', async () => {
  const entries = [
    { id: 'summary', title: '결정 기록 개선', label: '저장된 AI 완료 요약', text: '결정 기록을 개선했습니다.\n검증 · 테스트 50개 통과' },
    { id: 'chat', title: '답변 확인', label: '저장된 마지막 채팅 응답', text: '요청한 수정이 끝났어요.\n변경 파일은 패널입니다.' },
    { id: 'terminal', title: '테스트 실행', label: '저장된 터미널 출력', text: 'Tests finished.\n50 passed.' }
  ] as const
  const activity: DecisionActivity[] = entries.map(({ id, title, text }, index) => ({
    id, title, at: 1000 - index, project: 'cowave', workspace: 'main', canOpen: true,
    kind: 'dismissed', status: 'acknowledged', context: { kind: id, text }
  }))
  const host = mockHost({ requests: { 'board.get': () => ({ ...current, items: [], activity }) } })
  const view = await mount(panel, { host })
  await view.toggle({ label: '최근 결정 기록' })
  for (const { title, label, text } of entries) {
    assert.ok(JSON.stringify(view.tree()).includes(`${text.replace('\n', ' ')} · 완료 카드 확인함`))
    assert.equal(JSON.stringify(view.tree()).includes(JSON.stringify(text)), false)
    await view.toggle({ label: title })
    assert.ok(view.find({ label }))
    assert.ok(JSON.stringify(view.tree()).includes(JSON.stringify(text)))
    assert.ok(view.find({ text: '원래 세션 열기' }))
    await view.toggle({ label: title })
  }
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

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

test('keeps the direct decision through clarification and reviews an editable final answer', async () => {
  const direct = { question: '배포할까요?', options: ['개발 서버', '보류'], recommendation: '개발 서버부터', reason: '테스트 통과' }
  const card = { ...chat, direct, decisionQuestion: direct.question, analyzing: true }
  const followUp = { question: '어떤 테스트?', answer: '단위 테스트 10개입니다.' }
  const sent: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [card] }),
    'board.ask': input => { sent.push(['ask', input]); return { accepted: true } },
    'board.reply': input => { sent.push(['reply', input]); return { accepted: true } }
  } })
  const view = await mount(panel, { host })
  for (const text of [direct.question, direct.recommendation, direct.reason, '개발 서버', '되묻기']) {
    assert.ok(view.find({ text }))
  }
  assert.equal(JSON.stringify(view.tree()).includes('AI 분석 중'), false)
  await view.press({ text: '되묻기' })
  await view.type({ label: '되물을 내용' }, followUp.question)
  await view.press({ text: '전송 전 확인' })
  assert.ok(view.find({ text: 'demo · main · session chat · 12345678' }))
  assert.equal(view.find({ text: '이 채팅에 전송' }), null)
  assert.deepEqual(sent, [])
  await view.press({ text: '이 채팅에 되묻기' })
  assert.deepEqual(sent, [['ask', { key: chat.key, text: followUp.question }]])
  assert.equal(view.find({ text: '이 채팅에 되묻기' }), null)
  await view.post('board.changed', { ...current, items: [{
    ...card, canReply: false, askPending: true, clarifications: [{ question: followUp.question }]
  }] })
  for (const text of ['내 결정 0', '설명 대기 중', direct.question, followUp.question]) assert.ok(view.find({ text }))
  for (const text of ['답장', '되묻기', '답하지 않고 숨기기']) assert.equal(view.find({ text }), null)
  await view.post('board.changed', { ...current, items: [{ ...card, clarifications: [followUp] }] })
  for (const text of ['내 결정 1', direct.question, followUp.question, followUp.answer, '되묻기']) assert.ok(view.find({ text }))
  await view.press({ text: '개발 서버' })
  await view.type({ label: '답장' }, '에만 배포')
  await view.press({ text: '전송 전 확인' })
  await view.press({ text: '이 채팅에 전송' })
  assert.deepEqual(sent[1], ['reply', { key: chat.key, text: '개발 서버에만 배포' }])
  await view.post('board.changed', { ...current, items: [], activity: [{
    id: 'deploy', at: 5000, kind: 'reply', status: 'accepted', title: chat.title, question: direct.question,
    answer: '개발 서버에만 배포', project: chat.project, workspace: chat.workspace, canOpen: true, clarifications: [followUp]
  }] })
  await view.toggle({ label: '최근 결정 기록' })
  await view.toggle({ label: direct.question })
  assert.ok(view.find({ text: followUp.answer }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('preserves a refused clarification draft and invalidates it when the question changes', async () => {
  const card = { ...chat, decisionQuestion: 'Push할까요?' }
  const host = mockHost({ requests: {
    'board.get': () => ({ ...current, items: [card] }),
    'board.ask': () => { throw new Error('질문을 확인하세요.') }
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '되묻기' })
  await view.type({ label: '되물을 내용' }, '어느 브랜치인가요?')
  await view.press({ text: '전송 전 확인' })
  await view.press({ text: '이 채팅에 되묻기' })
  assert.ok(view.find({ text: '질문을 확인하세요.' }))
  await view.press({ text: '전송 전 확인' })
  assert.ok(JSON.stringify(view.tree()).includes('어느 브랜치인가요?'))
  await view.post('board.changed', { ...current, items: [{ ...card, decisionQuestion: '테스트할까요?' }] })
  assert.equal(view.find({ text: '이 채팅에 되묻기' }), null)
  assert.ok(view.find({ text: '되묻기' }))
  await view.post('board.changed', { ...current, items: [{ ...chat, prompt: question }] })
  assert.equal(view.find({ text: '되묻기' }), null)
  assert.deepEqual(view.errors, [])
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
  assert.ok(view.find({ text: '완료 자동 요약' }))
  await view.press({ label: 'AI 설정' })
  await view.select({ label: '결정 카드 모델' }, 'sonnet')
  await view.select({ label: '완료 요약' }, 'codex')
  await view.select({ label: '완료 요약 모델' }, 'gpt')
  await view.select({ label: '완료 요약 모델' }, '__custom__')
  await view.type({ label: '완료 요약 모델 ID' }, 'custom', { replace: true })
  await view.toggle({ label: '답이 필요하면 결정 카드 자동 생성' })
  await view.toggle({ label: '완료되면 자동 요약' })
  assert.deepEqual(saved, [])
  await view.press({ text: '설정 저장' })
  assert.deepEqual(saved, [{ needs: { provider: 'claude', name: 'sonnet' }, auto: true, autoDone: false, done: { provider: 'codex', name: 'custom' } }])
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
const warning = '보드에서 접수 여부를 확인하지 못했어요. 다시 제출하기 전에 세션에서 답변을 확인해 주세요.'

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
  assert.ok(view.find({ text: warning }))
  await view.post('board.changed', { ...current, items: [{ ...chat, report, canReply: false, prompt: { ...question, kind: 'approval' } }] })
  for (const text of ['답장', '원형', '선택지 불러오기', '이 답으로 제출', report.options[0]!, warning]) {
    assert.equal(view.find({ text }), null)
  }
  assert.ok(view.find({ text: '세션 열기' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('keeps an unconfirmed choice on its question until dismissed or reconciled', async () => {
  const working = { ...current, items: [], working: 1 }
  let refresh: Board = prompted
  const host = mockHost({ requests: {
    'board.get': () => prompted,
    'board.refresh': () => refresh,
    'board.choose': () => ({ accepted: false })
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '원형' })
  await view.press({ text: '이 답으로 제출' })
  assert.ok(view.find({ text: warning }))
  await view.post('board.changed', { ...working, incomplete: true })
  assert.equal(view.find({ text: warning }), null)
  await view.post('board.changed', prompted)
  assert.ok(view.find({ text: warning }))
  await view.press({ label: '답변 경고 닫기' })
  await view.post('board.changed', prompted)
  assert.equal(view.find({ text: warning }), null)

  await view.press({ text: '원형' })
  await view.press({ text: '이 답으로 제출' })
  await view.press({ label: '새로 고침' })
  assert.ok(view.find({ text: warning }))
  refresh = working
  await view.press({ label: '새로 고침' })
  assert.equal(view.find({ text: warning }), null)
  await view.post('board.changed', prompted)
  assert.equal(view.find({ text: warning }), null)

  await view.press({ text: '원형' })
  await view.press({ text: '이 답으로 제출' })
  await view.post('board.changed', { ...current, items: [{ ...prompted.items[0]!, selection: { question: question.text, answer: '원형' } }] })
  assert.equal(view.find({ text: warning }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('ignores an unconfirmed result if the question already left the board', async () => {
  let view: TestPanel
  const updates: Promise<void>[] = []
  const working = { ...current, items: [], working: 1 }
  const host = mockHost({ requests: {
    'board.get': () => prompted,
    'board.choose': () => {
      updates.push(view.post('board.changed', working), view.post('board.changed', { ...working, incomplete: true }))
      return { accepted: false }
    }
  } })
  view = await mount(panel, { host })
  await view.press({ text: '원형' })
  await view.press({ text: '이 답으로 제출' })
  await Promise.all(updates)
  assert.ok(view.find({ text: '내 결정 0' }))
  await view.post('board.changed', prompted)
  assert.equal(view.find({ text: warning }), null)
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
