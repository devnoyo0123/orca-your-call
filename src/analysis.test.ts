import { assert, test } from 'orca/testing'
import { command, gitEvidence, parseReport, redact } from './analysis'

test('redacts credentials in conversation excerpts', () => {
  const raw = [
    'Authorization: Bearer secret-string', 'GITHUB_TOKEN=secret-string',
    '{"api_key":"secret-string"}', 'https://user:secret-string@example.com',
    'sk-secret-string', '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-string'
  ]
  for (const line of raw) assert.ok(!redact(line).includes('secret-string'))
})

test('uses explicit model as one argument and disables shell and persistent sessions', () => {
  const claude = command({ provider: 'claude', name: 'sonnet' })
  assert.equal(claude[claude.indexOf('--tools') + 1], '')
  assert.ok(claude.includes('--no-session-persistence'))
  assert.ok(claude.includes('--strict-mcp-config'))
  assert.equal(claude[claude.indexOf('--model') + 1], 'sonnet')
  const codex = command({ provider: 'codex', name: '' })
  assert.ok(codex.includes('--ephemeral'))
  assert.ok(codex.includes('read-only'))
  assert.equal(codex[codex.indexOf('shell_tool') - 1], '--disable')
  assert.ok(!codex.includes('--model'))
  assert.throws(() => command({ provider: 'codex', name: '--trust' }))
})

test('bounds AI options and keeps Git and model details authoritative', async () => {
  const input = { kind: 'needs', text: 'example', model: { provider: 'claude', name: '' } } as const
  const raw = JSON.stringify({ summary: '질문', options: ['A', {}, 'B', 'C', 'D', 'E', 'F', 'G'], git: 'fake', model: 'fake' })
  const report = parseReport(raw, input, 'shared')
  assert.deepEqual(report.options, ['A', 'B', 'C', 'D', 'E', 'F'])
  assert.equal(report.git, 'shared')
  assert.equal(report.model, 'claude · 기본 모델')
  assert.equal(report.verification, '')
  assert.equal(parseReport(raw, { ...input, kind: 'done' }, '').verification, '검증 근거 없음')
  assert.deepEqual(parseReport(raw, { ...input, kind: 'done' }, '').options, [])
  assert.throws(() => parseReport('{}', input, ''))
  assert.equal(await gitEvidence(), '로컬 Git 정보 없음')
})

test('passes explicit effort to the selected CLI, preserving its default when omitted', () => {
  const claude = { provider: 'claude', name: 'sonnet' } as const
  const codex = { provider: 'codex', name: '' } as const
  assert.ok(!command(claude).includes('--effort'))
  assert.ok(!command(codex).some(arg => arg.startsWith('model_reasoning_effort=')))
  assert.deepEqual(command({ ...claude, effort: 'high' }).slice(-2), ['--effort', 'high'])
  assert.deepEqual(command({ ...codex, effort: 'ultra' }).slice(-3), ['-c', 'model_reasoning_effort="ultra"', '-'])
  assert.throws(() => command({ ...claude, effort: 'ultra' }))
  assert.throws(() => command({ ...codex, effort: 'high"\nweb_search="live' }))
  const model = { ...claude, effort: 'high' }
  assert.equal(parseReport('{"summary":"ok"}', { kind: 'done', text: 'example', model }, '').model, 'claude · sonnet · high')
})
