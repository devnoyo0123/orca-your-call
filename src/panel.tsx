// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom, Badge, Box, Button, Callout, CodeView, Collapsible, EmptyState, Heading, IconButton, plugin, read,
  RelativeTime, Row, set, Skeleton, Stack, Text, type PanelContext
} from 'orca'
import type { Board, BoardItem } from './protocol'

const board = atom<Board | null>(null)
const failure = atom<string | null>(null)
const notice = atom<string | null>(null)
const opened = atom<string | null>(null)
/** Recent output of the open item; null while it loads. */
const output = atom<string | null>(null)

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

function show(next: Board): void {
  set(board, next)
  set(failure, null)
  if (!next.items.some((item) => item.key === read(opened))) set(opened, null)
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
    set(notice, answer.opened ? null : '세션으로 이동하지 못했습니다. 다시 눌러 주세요.')
  } catch (error) {
    set(notice, message(error))
  }
}

async function dismiss(item: BoardItem): Promise<void> {
  try {
    show(await plugin.request('board.dismiss', { key: item.key }))
  } catch (error) {
    set(notice, message(error))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('board.changed', show))
  void load('board.get')
}

function Item({ item }: { item: BoardItem }) {
  const isOpen = read(opened) === item.key
  const text = read(output)
  const place = [item.project, item.workspace].filter((name, index, names) => name && names.indexOf(name) === index)
  return (
    <Box border={item.kind === 'needs' ? 'warning' : true} radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center">
        <Badge tone={item.kind === 'needs' ? 'warning' : 'success'}>{item.kind === 'needs' ? '답 필요' : '완료'}</Badge>
        <Text size="xs" muted><RelativeTime at={item.since} /></Text>
      </Row>
      <Collapsible title={item.title} description={[...place, item.agent].filter(Boolean).join(' · ')} open={isOpen}
        onChange={(open) => toggle(item, open)}>
        {isOpen && (text === null
          ? <Skeleton lines={3} label="출력 읽는 중" />
          : <CodeView code={text} label="최근 출력" wrap maxHeight="md" />)}
      </Collapsible>
      <Row gap="xs">
        <Button size="sm" variant="outline" icon="open-external" onPress={() => openSession(item)}>세션 열기</Button>
        {item.kind === 'done' && <Button size="sm" variant="ghost" icon="check" onPress={() => dismiss(item)}>확인함</Button>}
      </Row>
    </Box>
  )
}

export default function Panel() {
  const current = read(board)
  const error = read(failure)
  const note = read(notice)
  const needs = current?.items.filter((item) => item.kind === 'needs') ?? []
  const done = current?.items.filter((item) => item.kind === 'done') ?? []
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>{`내 결정 ${needs.length}`}</Heading>
        <IconButton icon="refresh" label="새로 고침" variant="ghost" size="sm" onPress={() => load('board.refresh')} />
      </Row>
      {error && <Callout tone="danger" icon="error" title="보드를 읽지 못했습니다"><Text size="sm">{error}</Text></Callout>}
      {note && <Callout tone="warning" icon="warning"><Text size="sm">{note}</Text></Callout>}
      {!current && !error && <Skeleton lines={4} label="보드 읽는 중" />}
      {current && needs.length === 0 && <EmptyState icon="check" title="기다리는 세션이 없습니다" />}
      {needs.map((item) => <Item key={item.key} item={item} />)}
      {done.length > 0 && <Heading level={3}>{`완료 ${done.length}`}</Heading>}
      {done.map((item) => <Item key={item.key} item={item} />)}
      {current && <Text size="xs" muted>{`작업 중 ${current.working}`}</Text>}
      {current?.incomplete && <Text size="xs" tone="warning">일부 워크스페이스를 읽지 못해 빠진 세션이 있을 수 있습니다.</Text>}
    </Stack>
  )
}
