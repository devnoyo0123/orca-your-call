import { defineCheck } from 'orca/testing'

const workspaces = [{
  id: 'w', kind: 'folder', name: 'main', project: 'demo', projectId: 'p', path: '/tmp/w', branch: null, hostId: 'local',
  status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: null }
}]

export default defineCheck({
  empty: { results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } } },
  waiting: {
    results: {
      'workspace.list': { workspaces, truncated: false },
      'statusBar.update': { ok: true },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: 'Pick A or B', agent: 'claude', state: 'waiting', stateStartedAt: 1000 },
          { terminalId: 't2', title: 'Tidy notes', agent: 'codex', state: 'done', stateStartedAt: 2000 }
        ]
      }
    }
  }
})
