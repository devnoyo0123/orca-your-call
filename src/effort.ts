import type { Model } from './protocol'

// Older settings omit effort. In that case the provider decides.
export function validEffort(provider: Model['provider'], effort: unknown): boolean {
  if (effort === undefined) return true
  if (typeof effort !== 'string') return false
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ||
    (provider === 'codex' && ['ultra', 'persistent'].includes(effort))
}
