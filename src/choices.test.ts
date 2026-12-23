import { assert, test } from 'orca/testing'
import { matchesLabels, questionControls } from './choices'

const title = '보드 선택 검증 · 배지'
const question = '연습용 배지 테두리를 골라주세요'
const tab = `80 sortable 주의 필요 ${title} ${title} 탭 닫기`
const tree = [
  tab,
  `102 button 사용자 입력을 기다리는 중: ${question}`,
  `106 container ${question}`,
  '\t107 container',
  `\t\t108 text ${question}`,
  '\t\t109 button (expanded) 축소',
  '\t\t110 button 취소',
  '\t\t111 전환 버튼 1 실선 선명한 경계, Value: 0',
  '\t\t112 전환 버튼 2 점선 부드러운 경계, Value: 0',
  '\t\t113 text entry area (settable) Placeholder: 답변을 입력하세요',
  '\t\t114 button 파일 첨부',
  '\t\t115 content list',
  '\t\t116 button 건너뛰기',
  '117 container',
  '\t118 button AI 추천'
].join('\n')

test('extracts only native option labels and their snapshot indexes', () => {
  assert.deepEqual(questionControls(tree, title, question), [
    { id: 111, label: '실선 선명한 경계' },
    { id: 112, label: '점선 부드러운 경계' }
  ])
  assert.deepEqual(questionControls(tree, title, question.slice(1)), [])
  assert.deepEqual(questionControls(tree, '배지', question), [])
})

test('matches a question with line breaks to its one-line name', () => {
  const long = question + '\n\n바뀌는 내용:\n1. 테두리  두께\n2. 색'
  const form = tree
    .replace(`106 container ${question}`, `106 container ${question} 바뀌는 내용: 1. 테두리 두께 2. 색`)
    .replace(`\t\t108 text ${question}`, `\t\t108 text ${question}\n\t\t119 text 바뀌는 내용:\n\t\t120 content list\n\t\t\t121 text 테두리 두께`)
  assert.deepEqual(questionControls(form, title, long).map(option => option.id), [111, 112])
  assert.deepEqual(questionControls(form, title, question), [])
  assert.deepEqual(questionControls(form, title, long + '\n3. 크기'), [])
})

test('does not select from incomplete, ambiguous, prefilled or non-question forms', () => {
  for (const unsafe of [
    tab + '\n' + tree, tree + '\n' + tree.slice(tree.indexOf('106 container')),
    tree.replace('Value: 0', 'Value: 1'), tree.replace('버튼 2', '버튼 3'),
    tree.replace('실선 선명한 경계', '점선 부드러운 경계'),
    tree.replace('점선 부드러운 경계', '점선 부드러…'),
    tree.replace('Placeholder: 답변을 입력하세요', '초안'),
    tree.replace('content list', 'content list\n\t\t144 button 첨부파일'),
    tree.replace('button 취소', 'button 승인'), tree.replace('건너뛰기', '제출'),
    tree.replace('전환 버튼 2', 'button 2')
  ]) assert.deepEqual(questionControls(unsafe, title, question), [])
})

test('Codex question forms without an attachment button require the original ordered labels', () => {
  const noAttach = tree.replace('\t\t114 button 파일 첨부\n', '')
  const labels = questionControls(noAttach, title, question).map(option => option.label)
  assert.deepEqual(labels, ['실선 선명한 경계', '점선 부드러운 경계'])
  assert.ok(matchesLabels(['실선', '점선'], labels))
  assert.ok(matchesLabels(labels, labels))
  assert.ok(!matchesLabels(['점선', '실선'], labels))
  assert.ok(!matchesLabels(['실선', '점'], labels))
  assert.ok(!matchesLabels(['실선'], labels))
  assert.ok(!matchesLabels(['실선', '실선 선명한'], labels))
  assert.deepEqual(questionControls(noAttach.replace('content list', 'button 승인'), title, question), [])
})
