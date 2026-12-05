import type { CSSProperties, KeyboardEvent } from 'react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { unwrap } from './result.ts'
import { type SpeedLocale, useSpeedCopy } from './speed-copy.ts'
import { type ModelDirectory, type ModelDirectorySnapshot, type Speed, selectionPending, speedChoices, speedSelection } from './speed.ts'

export interface SpeedSlotProps {
  locked: boolean
  dismiss(): void
  reportFailure(message: string): void
}

const rowStyle: CSSProperties = {
  width: '100%', minHeight: 32, display: 'flex', alignItems: 'center',
  justifyContent: 'space-between', gap: 12, border: 0, borderRadius: 6, padding: '4px 8px',
  fontFamily: 'var(--dsw-font-family, inherit)', fontSize: 13, fontWeight: 400,
  color: 'var(--dsw-alias-label-primary, inherit)', textAlign: 'start', background: 'transparent',
}

// Match the host model selector's root cells (13/20) and option names (13/18).
const triggerStyle: CSSProperties = { ...rowStyle, lineHeight: '20px' }
const optionStyle: CSSProperties = { ...rowStyle, lineHeight: '18px' }
const currentValueStyle: CSSProperties = {
  color: 'var(--dsw-alias-label-tertiary, inherit)', textAlign: 'end', minWidth: 0,
  overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
}

// Cover the root pane inside its existing popover (not a second floating layer).
// This keeps native outside-click handling, anchoring and viewport clamping.
const panelStyle: CSSProperties = {
  position: 'absolute', inset: 0, zIndex: 1, boxSizing: 'border-box', padding: 4,
  background: 'var(--dsw-alias-bg-module-platform, Canvas)', borderRadius: 'inherit', overflowY: 'auto',
}

/** A second-level card inside the host's model popover. */
export function SpeedMenu({ directory, locale, locked, dismiss, reportFailure, readAllowUltraFast, sessionId, fastControl }: SpeedSlotProps & {
  sessionId: string
  fastControl: { read(id: string, model: string): Promise<boolean>, write(id: string, model: string, value: boolean): Promise<boolean> }
  directory: ModelDirectory
  locale: SpeedLocale | undefined
  readAllowUltraFast(): Promise<boolean>
}) {
  const t = useSpeedCopy(locale)
  const subscribe = useCallback((listener: () => void) => directory.store.subscribe(listener), [directory])
  const getSnapshot = useCallback(() => directory.store.getSnapshot(), [directory])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [allowedRoster, setAllowedRoster] = useState<ModelDirectorySnapshot['groups']>()
  const trigger = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const rows = useRef(new Map<Speed, HTMLButtonElement>())
  const inFlight = useRef(false)
  const mounted = useRef(false)
  const id = useId()
  const allowed = state.groups === allowedRoster
  const [fast, setFast] = useState<{ model: string, enabled: boolean }>()
  const model = state.current?.model
  const choices = speedChoices(state, allowed, fast?.model === model && fast?.enabled === true)
  const fastModel = choices?.options[0]?.model === model ? model : undefined
  const ultraListed = choices?.ultraListed === true
  const blocked = locked || saving || selectionPending(state)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // A cached model directory alone cannot authorize UltraFast. A newly loaded
  // roster must be checked again; stale or failed Host reads are never accepted.
  useEffect(() => {
    if (!ultraListed) return
    let active = true
    void readAllowUltraFast().then(allowed => {
      if (active) setAllowedRoster(allowed ? state.groups : undefined)
    }, () => { if (active) setAllowedRoster(undefined) })
    return () => { active = false }
  }, [state.groups, readAllowUltraFast, ultraListed])

  useEffect(() => {
    if (fastModel === undefined) return
    let active = true
    void fastControl.read(sessionId, fastModel).then(enabled => {
      if (active && !inFlight.current) setFast({ model: fastModel, enabled })
    }, () => { if (active && !inFlight.current) setFast(undefined) })
    return () => { active = false }
  }, [fastControl, fastModel, sessionId, expanded])

  const focusOption = useRef<Speed | undefined>(undefined)
  useLayoutEffect(() => {
    if (expanded && focusOption.current !== undefined) {
      (rows.current.get(focusOption.current) ?? rows.current.get('normal') ?? back.current)?.focus()
      focusOption.current = undefined
    }
  }, [expanded])

  if (!choices) return null
  const currentLabel = choices.current === 'ultrafast' && !choices.options.some(o => o.speed === 'ultrafast')
    ? t.unavailable : t[choices.current]

  const collapse = () => {
    trigger.current?.focus()
    setExpanded(false)
  }
  const expand = () => {
    if (blocked) return
    focusOption.current = choices.current
    setExpanded(true)
  }
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (expanded && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.preventDefault()
      event.stopPropagation()
      collapse()
    } else if (!expanded && event.key === 'ArrowRight' && event.target === trigger.current) {
      event.preventDefault()
      event.stopPropagation()
      expand()
    } else if (expanded && ['ArrowDown', 'ArrowUp', 'Tab', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      event.stopPropagation()
      const items = [back.current, ...choices.options.map(({ speed }) => rows.current.get(speed))]
      const current = items.findIndex(node => node === event.target)
      const forward = event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : current < 0 ? (forward ? 0 : items.length - 1)
          : (current + items.length + (forward ? 1 : -1)) % items.length
      items[index]?.focus()
    }
  }

  async function choose(speed: Speed) {
    if (locked || inFlight.current) return
    const latest = directory.store.getSnapshot()
    const selected = speedSelection(state.current, latest, speed, latest.groups === allowedRoster)
    if (selected === undefined) {
      reportFailure(t.stale)
      return
    }
    if (speed === 'ultrafast' && selected.model === latest.current?.model) {
      collapse()
      return
    }
    inFlight.current = true
    setSaving(true)
    try {
      if (selected.model !== latest.current?.model) {
        const result = await directory.select(selected)
        if (result === undefined) throw new Error(t.stale)
        unwrap(result)
      }
      if (speed !== 'ultrafast') {
        const enabled = await fastControl.write(sessionId, selected.model, speed === 'fast')
        if (mounted.current) setFast({ model: selected.model, enabled })
      }
      if (mounted.current) dismiss()
    } catch (error) {
      if (mounted.current) reportFailure(`${t.selectFailed}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      inFlight.current = false
      if (mounted.current) setSaving(false)
    }
  }

  return (
    <div role="none" onKeyDown={keyDown} style={expanded ? { minHeight: 34 * choices.options.length } : undefined}>
      <button
        ref={trigger} type="button" role="menuitem" data-testid="chatgpt-speed-trigger"
        aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? id : undefined} aria-disabled={blocked || undefined}
        tabIndex={expanded ? -1 : undefined}
        style={triggerStyle}
        onClick={() => { if (expanded) collapse(); else expand() }}
      >
        <span>{t.label}</span><span style={currentValueStyle}>{currentLabel} <span aria-hidden="true">›</span></span>
      </button>
      {expanded ? (
        <div role="menu" aria-label={t.label} id={id} data-testid="chatgpt-speed-card" style={panelStyle}>
          <button ref={back} type="button" role="menuitem" aria-label={t.back}
            data-testid="chatgpt-speed-back" style={{ ...triggerStyle, justifyContent: 'flex-start' }} onClick={collapse}>
            <span aria-hidden="true">‹</span><span>{t.label}</span>
          </button>
          {choices.options.map(({ speed }) => (
            <button
              key={speed}
              ref={node => { if (node === null) rows.current.delete(speed); else rows.current.set(speed, node) }}
              type="button" role="menuitemradio" aria-checked={choices.current === speed}
              aria-disabled={blocked || undefined} data-testid={`chatgpt-speed-${speed}`}
              title={speed === 'fast' ? t.fastNote : speed === 'ultrafast' ? t.ultraNote : undefined}
              style={{ ...optionStyle, ...(choices.current === speed ? { background: 'color-mix(in srgb, currentColor 9%, transparent)' } : {}) }}
              onClick={() => { if (!blocked) void choose(speed) }}
            >
              <span>{t[speed]}</span><span aria-hidden="true">{choices.current === speed ? '✓' : ''}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
