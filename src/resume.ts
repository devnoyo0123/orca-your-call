import { cli } from './chat'

export type Resumable = { agent: 'claude' | 'codex'; sessionId: string }

// A closed chat keeps its history, but agent.resume needs the provider's own
// session ID. Orca's session search is the only public source that links the two.
export async function findResumable(orcaSessionId: string, path: string, run = cli): Promise<Resumable | undefined> {
  const id = 'orca_session_id:' + orcaSessionId
  const [shown, read] = await Promise.all([
    run('agent', 'show', id), run('agent', 'read', id, '--limit', '40')
  ])
  // An empty chat list can also mean a failed inventory. Never start a second
  // process on a conversation that is still open as a chat.
  const places = JSON.parse(shown).result?.places
  if (!Array.isArray(places) || places.some(place => place?.kind === 'chat')) return
  const { agent, entries } = JSON.parse(read).result ?? {}
  if ((agent !== 'claude' && agent !== 'codex') || !Array.isArray(entries)) return

  const queries = new Set<string>()
  for (const entry of entries) {
    if (entry?.kind !== 'message' || typeof entry.text !== 'string') continue
    const words = entry.text.match(/[\p{L}\p{N}]+/gu)?.slice(0, 12).join(' ')
    if (words) queries.add(words)
    if (queries.size >= 4) break
  }
  for (const query of queries) {
    const { result } = JSON.parse(await run('search', '--query', query, '--scope', 'conversation',
      '--agent', agent, '--path', path, '--sort', 'newest', '--limit', '100'))
    const found = new Set<string>()
    for (const hit of result?.hits ?? []) {
      if (hit?.structuredSession?.sessionId === orcaSessionId && hit.agent === agent &&
          typeof hit.sessionId === 'string' && /^[\w-]{1,128}$/.test(hit.sessionId)) found.add(hit.sessionId)
    }
    if (found.size > 1) return
    const [sessionId] = found
    if (sessionId) return { agent, sessionId }
  }
}
