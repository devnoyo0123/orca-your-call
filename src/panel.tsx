// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom, Badge, Box, Button, Callout, CodeView, Collapsible, EmptyState, Heading, IconButton, plugin, read,
  Input, RelativeTime, Row, Select, set, Skeleton, Spinner, Stack, Switch, Text, Textarea, type PanelContext
} from 'orca'
import { automatic } from './protocol'
import type { Board, BoardItem, DecisionActivity, Settings, ModelCatalog } from './protocol'

const board = atom<Board | null>(null)
const failure = atom<string | null>(null)
const notice = atom<string | null>(null)
const receipt = atom<string | null>(null)
const opened = atom<string | null>(null)
/** Recent output of the open item; null while it loads. */
const output = atom<string | null>(null)
const activityOpen = atom(false)
const showAllActivity = atom(false)
const activityPreviewCount = 10
const expandedActivity = atom<string | null>(null)
const activityOpenFailure = atom<{ id: string; missing: boolean } | null>(null)

const settings = atom<Settings | null>(null)
const saving = atom(false)
const catalog = atom<ModelCatalog | null>(null)
const commonEfforts = ['low', 'medium', 'high', 'xhigh', 'max'].map(value => ({ value, label: value }))
const manual = atom({ needs: false, done: false })
let catalogRequest = 0

async function openSettings(value: Settings) {
  const request = ++catalogRequest
  set(settings, value)
  set(manual, { needs: false, done: false })
  set(catalog, null)
  const models = await plugin.request('board.models').catch(() => ({ claude: [], codex: [] }))
  if (request !== catalogRequest) return
  set(catalog, models)
  const current = read(settings)
  if (!current) return
  const updated = { ...current }
  for (const kind of ['needs', 'done'] as const) {
    const { provider, name, effort } = current[kind]
    const supported = models[provider].find(option => option.id === name)?.efforts
    if (effort && supported && !supported.some(option => option.value === effort)) {
      updated[kind] = { provider, name }
    }
  }
  set(settings, updated)
}

type Draft = { text: string; stage: 'edit' | 'review' | 'sending' | 'sent'; ask?: boolean; error?: string }
const drafts = atom<Record<string, Draft>>({})
type Choice = { key: string; question: string; options: string[]; index: number }
const review = atom<Choice | null>(null)
const choiceWarnings = atom<Choice[]>([])
const choosing = atom<string | null>(null)
const answered = atom<string[]>([])

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function questionMayBePending(next: Board, choice: Choice): boolean {
  const item = next.items.find(item => item.key === choice.key)
  if (!item) return next.incomplete
  const prompt = item.prompt
  return item.kind === 'needs' && item.selection?.question !== choice.question &&
    prompt?.kind === 'question' && prompt.text === choice.question &&
    JSON.stringify(prompt.options) === JSON.stringify(choice.options)
}

function show(next: Board): void {
  const live = new Set(next.items.map((item) => item.key))
  const previous = read(board)
  set(drafts, Object.fromEntries(Object.entries(read(drafts)).filter(([key]) => {
    const before = previous?.items.find(item => item.key === key)
    const after = next.items.find(item => item.key === key)
    return after?.canReply && !after.prompt && !after.askPending &&
      before?.orcaSessionId === after.orcaSessionId && before?.decisionQuestion === after.decisionQuestion &&
      JSON.stringify(before?.direct) === JSON.stringify(after.direct) &&
      JSON.stringify(before?.clarifications) === JSON.stringify(after.clarifications)
  })))
  set(answered, read(answered).filter(key => live.has(key)))
  const pending = read(review)
  if (pending && !questionMayBePending(next, pending)) set(review, null)
  set(choiceWarnings, read(choiceWarnings).filter(choice => questionMayBePending(next, choice)))
  set(board, next)
  set(failure, null)
  const key = read(opened)
  if (key && !live.has(key)) set(opened, null)
}

async function load(name: 'board.get' | 'board.refresh'): Promise<void> {
  try {
    show(await plugin.request(name))
  } catch (error) {
    set(failure, message(error))
  }
}

async function toggle(item: BoardItem, open: boolean): Promise<void> {
  set(notice, null)
  set(opened, open ? item.key : null)
  set(output, null)
  if (!open) return
  const text = await plugin.request('board.output', { key: item.key }).then(
    (answer) => answer.text || '표시할 출력이 없습니다.',
    (error: unknown) => `출력을 읽지 못했습니다: ${message(error)}`
  )
  // Another item may have been opened while this one loaded.
  if (read(opened) === item.key) set(output, text)
}

async function openSession(item: BoardItem): Promise<void> {
  try {
    const answer = await plugin.request('board.open', { key: item.key })
    const fallback = item.terminalId
      ? '세션으로 이동하지 못했습니다. 다시 눌러 주세요.'
      : `채팅 탭을 자동으로 선택하지 못했습니다. 상단에서 ‘${item.chatTitle || item.title}’ 탭을 직접 선택해 주세요.`
    set(notice, answer.opened ? null : fallback)
  } catch (error) {
    set(notice, message(error))
  }
}

async function act(action: 'board.analyze' | 'board.dismiss', item: BoardItem): Promise<void> {
  set(notice, null)
  try {
    show(await plugin.request(action, { key: item.key }))
  } catch (error) {
    set(notice, message(error))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('board.changed', show))
  void load('board.get')
}

async function save(value: Settings) {
  if (read(saving)) return
  set(saving, true)
  set(notice, null)
  try {
    show(await plugin.request('board.settings', value))
    set(settings, null)
  } catch (error) {
    set(notice, message(error))
  } finally {
    set(saving, false)
  }
}

function Preferences({ value }: { value: Settings }) {
  const busy = read(saving)
  const models = read(catalog)
  const custom = read(manual)
  return (
    <Box border radius="md" padding="sm" gap="sm">
      <Heading level={3}>AI 분석 설정</Heading>
      <Text size="sm">분석할 때 최근 대화 또는 터미널 출력과 Git 변경 파일명·통계를 선택한 모델에 보냅니다. CLI 계정 사용량이 차감될 수 있습니다.</Text>
      {!models && <Spinner label="모델 목록 불러오는 중" />}
      {(['needs', 'done'] as const).map((kind) => {
        const label = kind === 'needs' ? '결정 카드' : '완료 요약'
        const model = value[kind]
        const choices = models?.[model.provider] ?? []
        const selected = choices.find(({ id }) => id === model.name)
        const direct = custom[kind] || (!!model.name && !selected)
        const efforts = selected?.efforts ?? commonEfforts
        const effortOptions = [
          { value: '__default__', label: selected?.defaultEffort ? '기본값 (' + selected.defaultEffort + ')' : 'CLI 기본값' },
          ...efforts
        ]
        if (!selected?.efforts && model.effort && !efforts.some(({ value }) => value === model.effort)) {
          effortOptions.push({ value: model.effort, label: model.effort })
        }
        const options = [
          { value: '__default__', label: 'CLI 기본값' },
          ...choices.map(({ id, label }) => ({ value: id, label })),
          { value: '__custom__', label: '모델 ID 직접 입력' }
        ]
        const updateName = (name: string) => set(settings, { ...value, [kind]: { provider: model.provider, name } })
        return (
          <Stack key={kind} gap="xs">
            <Select label={label} value={model.provider} disabled={busy}
              options={[{ label: 'Claude', value: 'claude' }, { label: 'Codex', value: 'codex' }]}
              onChange={(provider) => {
                set(manual, { ...custom, [kind]: false })
                set(settings, { ...value, [kind]: { provider, name: '' } })
              }} />
            <Select label={label + ' 모델'} labelHidden value={direct ? '__custom__' : model.name || '__default__'}
              options={options} disabled={busy} onChange={(id) => {
                set(manual, { ...custom, [kind]: id === '__custom__' })
                if (id !== '__custom__') updateName(id === '__default__' ? '' : id)
              }} />
            {models && !choices.length && <Text size="xs" muted>모델 목록이 없습니다. CLI 기본값을 쓰거나 ID를 직접 입력하세요.</Text>}
            {direct && <Input label={label + ' 모델 ID'} labelHidden placeholder="모델 ID · 비우면 CLI 기본값"
              value={model.name} maxLength={100} disabled={busy} onChange={(name) => {
                set(manual, { ...custom, [kind]: true })
                updateName(name)
              }} />}
            <Select label={label + ' 추론 강도 (Effort)'} options={effortOptions}
              value={model.effort || '__default__'} disabled={busy || !models || !efforts.length}
              onChange={(effort) => {
                if (effort === '__default__') updateName(model.name)
                else set(settings, { ...value, [kind]: { ...model, effort } })
              }} />
            {efforts.length === 0 && <Text size="xs" muted>이 모델은 추론 강도를 지원하지 않습니다.</Text>}
          </Stack>
        )
      })}
      <Switch label="완료되면 자동 요약" checked={automatic(value, 'done')}
        disabled={busy} onChange={(autoDone) => set(settings, { ...value, autoDone })} />
      <Switch label="답이 필요하면 결정 카드 자동 생성" checked={value.auto}
        disabled={busy} onChange={(auto) => set(settings, { ...value, auto })} />
      <Row>
        <Button size="sm" disabled={busy} onPress={() => save(value)}>설정 저장</Button>
        <Button size="sm" disabled={busy} variant="ghost" onPress={() => set(settings, null)}>취소</Button>
      </Row>
    </Box>
  )
}

function draft(key: string, value?: Draft) {
  const updated = { ...read(drafts) }
  if (value) updated[key] = value
  else delete updated[key]
  set(drafts, updated)
}

async function send(item: BoardItem, value: Draft) {
  const key = item.key
  if (read(drafts)[key] !== value || value.stage !== 'review' || !value.text.trim()) return
  set(receipt, null)
  const sending: Draft = { ...value, stage: 'sending' }
  draft(key, sending)
  try {
    const result = await plugin.request(value.ask ? 'board.ask' : 'board.reply', { key, text: value.text })
    if (!result.accepted) throw new Error('전송 여부를 세션에서 확인해 주세요.')
    if (read(drafts)[key] === sending) draft(key, { text: '', stage: 'sent' })
    set(receipt, item.chatTitle || item.title)
  } catch (error) {
    if (read(drafts)[key] === sending) draft(key, { ...value, stage: 'edit', error: message(error) })
  }
}

function Reply({ item }: { item: BoardItem }) {
  const value = read(drafts)[item.key]
  if (value?.stage === 'sent') return null
  const ask = value?.ask
  const edit = (text: string) => draft(item.key, { text, stage: 'edit', ask })
  if (value && value.stage !== 'edit') {
    const busy = value.stage === 'sending'
    return (
      <Callout tone="accent" title={ask ? '되물을 내용 확인' : '보낼 내용 확인'}>
        <Text size="sm">{[item.project, item.workspace, item.chatTitle || item.title, item.orcaSessionId?.slice(0, 8)].filter(Boolean).join(' · ')}</Text>
        {ask && <Text size="sm">원래 질문에 대한 결정을 보류하고 설명을 요청합니다.</Text>}
        {!ask && !!item.clarifications?.length && <Text size="sm">원래 질문을 함께 보내 최종 결정을 전달합니다.</Text>}
        <CodeView code={value.text} label="보낼 메시지" wrap maxHeight="md" />
        <Row>
          <Button size="sm" disabled={busy} onPress={() => send(item, value)}>{busy ? '보내는 중' : ask ? '이 채팅에 되묻기' : '이 채팅에 전송'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onPress={() => edit(value.text)}>수정</Button>
        </Row>
      </Callout>
    )
  }
  const label = ask ? '되물을 내용' : item.kind === 'needs' ? '답장' : '추가 요청'
  const options = item.direct?.options ?? item.report?.options ?? []
  const limit = ask ? 1000 : 2000
  return (
    <Stack gap="xs">
      {!ask && options.length > 0 && (
        <Stack gap="xs">
          <Text size="xs" muted>선택하면 초안에 입력됩니다.</Text>
          {options.map((option, i) => (
            <Button key={i} variant="outline" size="sm" onPress={() => edit(option)}>{option}</Button>
          ))}
        </Stack>
      )}
      {!value ? (
        <Row wrap>
          <Button variant="outline" size="sm" icon="edit" onPress={() => edit('')}>{label}</Button>
          {item.decisionQuestion && <Button variant="outline" size="sm"
            onPress={() => draft(item.key, { text: '', stage: 'edit', ask: true })}>되묻기</Button>}
        </Row>
      ) : (
        <Stack gap="xs">
          <Textarea label={label} rows={3} value={value.text} maxLength={limit} onChange={edit} />
          <Text size="xs" muted>{ask ? '설명을 받은 뒤 같은 카드에서 결정할 수 있습니다.' : '일반 메시지는 대기열에 들어갈 수 있습니다. 권한 승인은 세션에서 처리하세요.'}</Text>
          {value.error && <Text size="sm" tone="danger">{value.error}</Text>}
          <Row>
            <Button size="sm" disabled={!value.text.trim() || value.text.length > limit}
              onPress={() => draft(item.key, { text: value.text, stage: 'review', ask })}>전송 전 확인</Button>
            <Button size="sm" variant="ghost" onPress={() => draft(item.key)}>취소</Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}

async function loadChoices(key: string) {
  if (read(choosing)) return
  set(choosing, key)
  set(notice, null)
  try {
    const next = await plugin.request('board.choices', { key })
    show(next)
    if (!next.items.find(item => item.key === key)?.prompt?.options.length) {
      set(notice, '선택지를 찾지 못했습니다. 세션에서 질문을 확인해 주세요.')
    }
  } catch {
    set(notice, '선택지를 불러오지 못했습니다. 세션에서 질문을 확인해 주세요.')
  } finally {
    set(choosing, null)
  }
}

async function choose(value: Choice) {
  if (read(choosing) || read(review) !== value || read(answered).includes(value.key)) return
  set(choosing, value.key)
  set(notice, null)
  set(choiceWarnings, read(choiceWarnings).filter(choice => choice.key !== value.key))
  try {
    const result = await plugin.request('board.choose', value)
    if (!result.accepted) throw new Error()
    if (read(review) === value) set(answered, [...read(answered), value.key])
  } catch {
    // The question may have already gone away while the worker checked the receipt.
    if (read(review) === value) set(choiceWarnings, [...read(choiceWarnings), value])
  } finally {
    set(review, null)
    set(choosing, null)
  }
}

function Prompt({ item }: { item: BoardItem }) {
  const prompt = item.prompt!
  const busy = read(choosing)
  const value = read(review)
  if (prompt.kind !== 'question') {
    return (
      <Callout tone="warning" title={prompt.kind === 'approval' ? '권한 승인 필요' : '세션 확인 필요'}>
        {prompt.text && <Text size="sm">{prompt.text}</Text>}
        <Text size="sm">세션을 열어 직접 확인해 주세요.</Text>
      </Callout>
    )
  }
  if (read(answered).includes(item.key)) return <Text tone="success" size="sm">선택 완료 · 응답 대기 중</Text>
  if (value?.key === item.key) {
    return (
      <Callout tone="accent" title="선택 확인">
        <Text size="sm">{[item.project, item.workspace, item.chatTitle || item.title, item.orcaSessionId?.slice(0, 8)].filter(Boolean).join(' · ')}</Text>
        <Text size="sm">{value.question}</Text>
        <Text weight="semibold">{value.options[value.index]}</Text>
        <Row wrap>
          <Button size="sm" disabled={!!busy} onPress={() => choose(value)}>{busy ? '선택 중' : '이 답으로 제출'}</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onPress={() => set(review, null)}>다시 선택</Button>
        </Row>
      </Callout>
    )
  }
  return (
    <Stack gap="xs">
      <Text weight="semibold">{prompt.text}</Text>
      {prompt.options.length ? prompt.options.map((option, index) => (
        <Button key={index} variant="outline" disabled={!!busy} onPress={() =>
          set(review, { key: item.key, question: prompt.text, options: prompt.options, index })}>{option}</Button>
      )) : (
        <Stack gap="xs">
          <Text muted size="xs">채팅 탭을 열어 원래 질문의 선택지를 가져옵니다.</Text>
          <Button size="sm" disabled={!!busy} onPress={() => loadChoices(item.key)}>
            {busy === item.key ? '불러오는 중' : '선택지 불러오기'}
          </Button>
        </Stack>
      )}
    </Stack>
  )
}

function Analysis({ item }: { item: BoardItem }) {
  const report = item.report
  if (item.analyzing) return <Spinner label="AI 분석 중" />
  const action = item.kind === 'needs' ? '결정 카드 만들기' : '완료 요약'
  return (
    <Stack gap="xs">
      {item.analysisError && <Text size="sm" tone="danger">{item.analysisError}</Text>}
      {report && (
        <Stack gap="xs">
          {!item.prompt && !item.decisionQuestion && report.question && <Text weight="semibold">{report.question}</Text>}
          <Text size="sm">{report.summary}</Text>
          {report.recommendation && <Callout title="AI 추천" tone="accent"><Text size="sm">{report.recommendation}</Text></Callout>}
          {report.verification && <Text size="sm">{'검증 · ' + report.verification}</Text>}
          {report.followUp && <Text size="sm" tone="warning">{'확인할 일 · ' + report.followUp}</Text>}
          {report.git && <Collapsible title="작업 공간 Git 변경"><CodeView code={report.git} wrap maxHeight="sm" /></Collapsible>}
          {!item.prompt && !item.canReply && report.options.map((option, i) => <Text key={i} size="sm">{'• ' + option}</Text>)}
          <Text muted size="xs">{report.model}</Text>
        </Stack>
      )}
      <Button variant="ghost" icon="bot" size="sm" tone="accent" tooltip="최근 대화 또는 출력과 Git 변경 정보를 선택한 모델로 분석합니다."
        onPress={() => act('board.analyze', item)}>{report || item.analysisError ? '다시 분석' : action}</Button>
    </Stack>
  )
}

function Clarifications({ exchanges }: { exchanges: NonNullable<BoardItem['clarifications']> }) {
  return (
    <Stack gap="xs">
      {exchanges.map((exchange, index) => (
        <Box key={index} border radius="sm" padding="sm" gap="xs">
          <Text size="xs" muted>내 질문</Text>
          <Text size="sm">{exchange.question}</Text>
          {exchange.answer && <Text size="xs" muted>에이전트 답변</Text>}
          {exchange.answer && <Text size="sm">{exchange.answer}</Text>}
        </Box>
      ))}
    </Stack>
  )
}

function Item({ item }: { item: BoardItem }) {
  const isOpen = read(opened) === item.key
  const text = read(output)
  const place = [item.project, item.workspace].filter((name, index, names) => name && names.indexOf(name) === index)
  return (
    <Box border={item.kind === 'needs' ? 'warning' : true} radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center">
        <Badge tone={item.askPending ? 'neutral' : item.kind === 'needs' ? 'warning' : 'success'}>{item.askPending ? '설명 대기 중' : item.kind === 'needs' ? '답 필요' : '완료'}</Badge>
        <Text size="xs" muted><RelativeTime at={item.since} /></Text>
      </Row>
      <Collapsible title={item.title} description={[...place, item.agent].filter(Boolean).join(' · ')} open={isOpen}
        onChange={(open) => toggle(item, open)}>
        {isOpen && (text === null
          ? <Skeleton lines={3} label="출력 읽는 중" />
          : <CodeView code={text} label={item.terminalId ? "최근 출력" : "최근 대화"} wrap maxHeight="md" />)}
      </Collapsible>
      {item.selection && (
        <Callout tone="success" title="선택한 답">
          <Text size="sm">{item.selection.question}</Text>
          <Text weight="semibold">{item.selection.answer}</Text>
        </Callout>
      )}
      {!item.prompt && !item.decisionQuestion && item.waitingPreview && !item.report && <Text size="sm">{item.waitingPreview}</Text>}
      {item.decisionQuestion && <Text weight="semibold">{item.decisionQuestion}</Text>}
      {item.direct?.recommendation && <Callout title="에이전트 추천" tone="accent">
        <Text size="sm">{item.direct.recommendation}</Text>
      </Callout>}
      {item.direct?.reason && <Text size="sm">{item.direct.reason}</Text>}
      {!!item.clarifications?.length && <Clarifications exchanges={item.clarifications} />}
      {read(choiceWarnings).some(choice => choice.key === item.key) && (
        <Callout tone="warning" icon="warning" title="답변 접수 여부 미확인">
          <Row align="center" justify="between">
            <Text size="sm">보드에서 접수 여부를 확인하지 못했어요. 다시 제출하기 전에 세션에서 답변을 확인해 주세요.</Text>
            <IconButton label="답변 경고 닫기" icon="close" variant="ghost" size="sm"
              onPress={() => set(choiceWarnings, read(choiceWarnings).filter(choice => choice.key !== item.key))} />
          </Row>
        </Callout>
      )}
      {item.prompt && <Prompt item={item} />}
      {!item.direct && !item.askPending && !item.clarifications?.length && <Analysis item={item} />}
      {!item.prompt && !item.askPending && item.canReply && <Reply item={item} />}
      <Row gap="xs" wrap>
        <Button size="sm" variant="outline" icon="open-external" onPress={() => openSession(item)}>세션 열기</Button>
        {item.decisionQuestion && !item.askPending && read(drafts)[item.key]?.stage !== 'sending' &&
          <Button size="sm" variant="ghost" onPress={() => act('board.dismiss', item)}>답하지 않고 숨기기</Button>}
        {item.kind === 'done' && <Button size="sm" variant="ghost" icon="check" onPress={() => act('board.dismiss', item)}>확인함</Button>}
      </Row>
    </Box>
  )
}

function autoLabel(value: Settings) {
  if (automatic(value, 'done')) return value.auto ? '자동 분석' : '완료 자동 요약'
  return value.auto ? '결정 카드 자동' : '수동 분석'
}

function modelLabel(model: Settings['needs']) {
  return (model.name || model.provider) + (model.effort ? ' (' + model.effort + ')' : '')
}

const activityStatus: Record<DecisionActivity['status'], string> = {
  accepted: '메시지 접수됨',
  verified: '선택한 답 확인됨',
  unconfirmed: '접수 여부 미확인',
  notSent: '전송되지 않음',
  dismissed: '답하지 않고 숨김',
  acknowledged: '완료 카드 확인함'
}
const activityContextLabels: Record<NonNullable<DecisionActivity['context']>['kind'], string> = {
  summary: '저장된 AI 완료 요약',
  chat: '저장된 마지막 채팅 응답',
  terminal: '저장된 터미널 출력'
}
const followUpLabels: Record<NonNullable<DecisionActivity['followUp']>['state'], string> = {
  pending: '에이전트 응답 대기 중',
  working: '에이전트 작업 중',
  waiting: '에이전트가 추가 입력을 기다립니다',
  reported: '에이전트 답변',
  failed: '에이전트 응답 오류',
  unknown: '후속 응답 미확인'
}
const activityTime = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium', timeStyle: 'short' })

function activityPreview(text: string): string {
  const compact = Array.from(text.trim().replace(/\s+/g, ' '))
  return compact.length > 100 ? compact.slice(0, 100).join('') + '…' : compact.join('')
}

function ActivityEntry({ entry }: { entry: DecisionActivity }) {
  const expanded = read(expandedActivity) === entry.id
  const openFailure = read(activityOpenFailure)
  const acknowledged = entry.status === 'acknowledged'
  const place = [entry.project, entry.workspace].filter((name, index, names) => name && names.indexOf(name) === index)
  const metadata = [activityTime.format(entry.at), ...place].join(' · ')
  const title = entry.question ? activityPreview(entry.question) : entry.title
  const answer = entry.answer && activityPreview(entry.answer)
  const status = activityStatus[entry.status]
  const context = entry.context
  const followUp = entry.followUp
  const description = acknowledged
    ? [context && activityPreview(context.text), status, metadata].filter(Boolean).join(' · ')
    : answer && !followUp ? `${answer} · ${status}` : status

  const details = (
    <Collapsible title={title} description={description} open={expanded}
      onChange={(open) => set(expandedActivity, open ? entry.id : null)}>
      {expanded && (
        <Stack gap="xs">
          {acknowledged ? (
            <Stack gap="xs">
              {context ? <CodeView label={activityContextLabels[context.kind]} code={context.text} wrap maxHeight="md" />
                : <Text size="sm" muted>이 확인 기록에는 저장된 완료 내용이 없습니다.</Text>}
              {context && <Text size="xs" muted>{`${status} · ${metadata}`}</Text>}
            </Stack>
          ) : (
            <Stack gap="xs">
              <Text size="xs" muted>{[entry.title, metadata].join(' · ')}</Text>
              {entry.question && <CodeView label="원래 질문" code={entry.question} wrap maxHeight="sm" />}
              {!!entry.clarifications?.length && <Clarifications exchanges={entry.clarifications} />}
              {entry.answer && <CodeView label={entry.kind === 'selection' ? '선택한 답' : '기록된 답변'}
                code={entry.answer} wrap maxHeight="sm" />}
              {followUp && <Text size="xs" muted>{`${followUpLabels[followUp.state]} · ${activityTime.format(followUp.at)}`}</Text>}
              {followUp?.text && <CodeView label="저장된 후속 응답" code={followUp.text} wrap maxHeight="md" />}
            </Stack>
          )}
          {entry.canOpen && (
            <Button variant="ghost" icon="open-external" size="sm" onPress={async () => {
              const result = await plugin.request('board.openActivity', { id: entry.id }).catch(() => undefined)
              set(activityOpenFailure, result?.opened ? null : { id: entry.id, missing: result?.reason === 'missing' })
            }}>원래 세션 열기</Button>
          )}
          {openFailure?.id === entry.id &&
            <Text size="xs" tone="warning">{openFailure.missing
              ? '닫힌 세션의 대화 기록을 찾지 못했습니다.' : '원래 세션을 열지 못했습니다.'}</Text>}
        </Stack>
      )}
    </Collapsible>
  )
  if (!followUp || expanded) return details
  return (
    <Stack gap="xs">
      {details}
      {answer && <Text size="sm">{'내 답변 · ' + answer}</Text>}
      <Text size="sm" tone={followUp.state === 'failed' ? 'danger' : 'neutral'}>
        {[followUpLabels[followUp.state], followUp.text && activityPreview(followUp.text)].filter(Boolean).join(' · ')}
      </Text>
    </Stack>
  )
}

function ActivityHistory({ entries, unavailable }: { entries: DecisionActivity[]; unavailable?: boolean }) {
  const open = read(activityOpen)
  const showAll = read(showAllActivity)
  const visible = showAll ? entries : entries.slice(0, activityPreviewCount)
  return (
    <Stack gap="xs">
      {unavailable && <Text size="xs" tone="warning">결정 기록을 모두 불러오거나 저장하지 못했습니다.</Text>}
      <Collapsible title="최근 결정 기록" description={`${entries.length}건`}
        open={open} onChange={(next) => {
          set(activityOpen, next)
          if (!next) set(showAllActivity, false)
        }}>
        {open && (
          <Stack gap="xs">
            {entries.length === 0 && !unavailable && <Text size="sm" muted>아직 기록된 결정이 없습니다.</Text>}
            {visible.map(entry => <ActivityEntry key={entry.id} entry={entry} />)}
            {entries.length > activityPreviewCount && (
              <Button variant="ghost" size="sm" onPress={() => set(showAllActivity, !showAll)}>
                {showAll ? '접기' : '더 보기'}
              </Button>
            )}
          </Stack>
        )}
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const current = read(board)
  const editing = read(settings)
  const saved = current?.settings
  const error = read(failure)
  const note = read(notice)
  const needs = current?.items.filter((item) => item.kind === 'needs') ?? []
  const done = current?.items.filter((item) => item.kind === 'done') ?? []
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>{`내 결정 ${needs.filter(item => !item.askPending).length}`}</Heading>
        <Row gap="xs">
          {current?.settings && <IconButton icon="settings" label="AI 설정" variant="ghost" size="sm"
            disabled={read(saving)} onPress={() => editing ? set(settings, null) : openSettings(current.settings!)} />}
          <IconButton icon="refresh" label="새로 고침" variant="ghost" size="sm" onPress={() => load('board.refresh')} />
        </Row>
      </Row>
      {editing && <Preferences value={editing} />}
      {!editing && saved && (
        <Row align="center" gap="xs" wrap>
          <Badge tone={saved.auto || automatic(saved, 'done') ? 'accent' : 'neutral'}>{autoLabel(saved)}</Badge>
          <Text muted size="xs">{`결정 ${modelLabel(saved.needs)} · 요약 ${modelLabel(saved.done)}`}</Text>
        </Row>
      )}
      {error && <Callout tone="danger" icon="error" title="보드를 읽지 못했습니다"><Text size="sm">{error}</Text></Callout>}
      {note && (
        <Callout tone="warning" icon="warning">
          <Row align="center" justify="between">
            <Text size="sm">{note}</Text>
            <IconButton label="경고 닫기" icon="close" variant="ghost" size="sm" onPress={() => set(notice, null)} />
          </Row>
        </Callout>
      )}
      {read(receipt) && (
        <Row align="center" justify="between">
          <Text size="sm" tone="success">{`메시지 접수됨 · ${read(receipt)}`}</Text>
          <IconButton label="전송 알림 닫기" icon="close" variant="ghost" size="sm" onPress={() => set(receipt, null)} />
        </Row>
      )}
      {!current && !error && <Skeleton lines={4} label="보드 읽는 중" />}
      {current && needs.length === 0 && <EmptyState icon="check" title="기다리는 세션이 없습니다" />}
      {needs.map((item) => <Item key={item.key} item={item} />)}
      {current && <ActivityHistory entries={current.activity ?? []} unavailable={current.activityUnavailable} />}
      {done.length > 0 && <Heading level={3}>{`완료 ${done.length}`}</Heading>}
      {done.map((item) => <Item key={item.key} item={item} />)}
      {current && <Text size="xs" muted>{`작업 중 ${current.working}`}</Text>}
      {current?.incomplete && <Text size="xs" tone="warning">일부 워크스페이스를 읽지 못해 빠진 세션이 있을 수 있습니다.</Text>}
    </Stack>
  )
}
