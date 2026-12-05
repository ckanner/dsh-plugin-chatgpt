import { SERVICE_TIER_VARIANTS, serviceTierVariant } from '../models/served.ts'
import type { RemoteResult } from './result.ts'

/** The narrow part of DSH's native model directory used by this contribution. */
export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ModelDirectorySnapshot {
  current: ModelSelection | null
  routable?: boolean | null
  status?: string
  pending?: unknown
  groups: readonly {
    id?: string
    provider?: { id: string }
    models: readonly { id: string }[]
  }[]
}

export interface ModelDirectory {
  store: {
    getSnapshot(): ModelDirectorySnapshot
    subscribe(listener: () => void): () => void
  }
  select(selection: ModelSelection): Promise<RemoteResult<unknown> | undefined>
}

export type Speed = 'normal' | 'fast' | 'ultrafast'

export interface SpeedChoices {
  current: Speed
  ultraListed: boolean
  options: readonly { speed: Speed, model: string }[]
}

/** Both members must be in the native roster; variants are never inferred by suffix. */
export function speedChoices(state: ModelDirectorySnapshot, allowUltraFast: boolean): SpeedChoices | undefined {
  const current = state.current
  if (current?.provider !== 'chatgpt') return undefined
  const variant = serviceTierVariant(current.model)
  // A saved UltraFast choice may no longer be routed after opt-out. Allow a
  // downgrade when the native directory still lists usable Normal/Fast choices.
  if (state.routable !== true && !(state.routable === false && variant?.tier === 'ultrafast')) return undefined
  const base = variant?.base ?? current.model
  const fast = SERVICE_TIER_VARIANTS.find(entry => entry.base === base && entry.tier === 'priority')
  if (fast === undefined) return undefined
  const group = state.groups.find(group => (group.provider?.id ?? group.id) === 'chatgpt')
  if (!group?.models.some(model => model.id === base) || !group.models.some(model => model.id === fast.id)) return undefined

  const ultra = SERVICE_TIER_VARIANTS.find(entry => entry.base === base && entry.tier === 'ultrafast')
  const ultraListed = state.routable === true && ultra !== undefined && group.models.some(model => model.id === ultra.id)
  const options: { speed: Speed, model: string }[] = [
    { speed: 'normal', model: base },
    { speed: 'fast', model: fast.id },
  ]
  if (allowUltraFast && ultraListed) options.push({ speed: 'ultrafast', model: ultra.id })
  return {
    current: variant?.tier === 'ultrafast' ? 'ultrafast' : variant?.tier === 'priority' ? 'fast' : 'normal',
    ultraListed,
    options,
  }
}

export function selectionPending(state: ModelDirectorySnapshot): boolean {
  return state.pending != null || state.status === 'selecting' || state.status === 'loading'
}

/** Recheck the native snapshot at click time rather than replaying a stale menu row. */
export function speedSelection(
  expected: ModelSelection | null,
  latest: ModelDirectorySnapshot,
  speed: Speed,
  allowUltraFast: boolean,
): ModelSelection | undefined {
  const current = latest.current
  if (expected === null || current === null || selectionPending(latest)
    || expected.provider !== current.provider || expected.model !== current.model
    || expected.reasoningEffort !== current.reasoningEffort) return undefined
  const model = speedChoices(latest, allowUltraFast)?.options.find(option => option.speed === speed)?.model
  return model === undefined ? undefined : { ...current, model }
}
