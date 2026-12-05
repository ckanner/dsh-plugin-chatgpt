import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type ModelDirectorySnapshot, type ModelSelection, speedChoices, speedSelection } from '../src/client/speed.ts'

const normal = 'gpt-6.2-astra'
const fast = 'gpt-6.2-astra-fast'
const ultra = 'gpt-6.2-astra-ultrafast'

function snapshot(model = normal, opts: Partial<ModelDirectorySnapshot> = {}): ModelDirectorySnapshot {
  return {
    current: { provider: 'chatgpt', model }, routable: true,
    groups: [{ provider: { id: 'chatgpt' }, models: [normal, fast, ultra].map(id => ({ id })) }],
    ...opts,
  }
}

function rows(state: ModelDirectorySnapshot, enabled: boolean) {
  return speedChoices(state, enabled)?.options.map(row => [row.speed, row.model])
}

const firstTwo = [['normal', normal], ['fast', fast]]

describe('ChatGPT speed contribution', () => {
  it('lists normal and fast and marks the exact native model selected', () => {
    assert.deepEqual(rows(snapshot(), false), firstTwo)
    assert.equal(speedChoices(snapshot(fast), false)?.current, 'fast')
    assert.equal(speedChoices(snapshot('unknown-fast'), true), undefined)
  })

  it('requires both explicit Host consent and a current roster entry for UltraFast', () => {
    assert.deepEqual(rows(snapshot(), true), [...firstTwo, ['ultrafast', ultra]])
    assert.deepEqual(rows(snapshot(), false), firstTwo, 'stale roster alone is insufficient')
    const staleTrue = snapshot(normal, { groups: [{ id: 'chatgpt', models: [{ id: normal }, { id: fast }] }] })
    assert.deepEqual(rows(staleTrue, true), firstTwo, 'consent alone is insufficient')
    assert.equal(speedSelection(staleTrue.current, staleTrue, 'ultrafast', true), undefined)
  })

  it('recovers a stale UltraFast selection without offering disabled UltraFast', () => {
    const stale = snapshot(ultra, { routable: false })
    assert.equal(speedChoices(stale, false)?.current, 'ultrafast')
    assert.deepEqual(rows(stale, false), firstTwo)
    assert.deepEqual(rows(stale, true), firstTwo)
    assert.deepEqual(speedSelection(stale.current, stale, 'normal', false), { provider: 'chatgpt', model: normal })
    assert.equal(speedSelection(stale.current, stale, 'ultrafast', true), undefined)
    assert.equal(rows(snapshot(ultra, { routable: false, groups: [] }), false), undefined)
  })

  it('keeps Terra on Normal/Fast even with opt-in and unrelated tiers in the roster', () => {
    const terra = 'gpt-6.1-terra'
    const terraFast = 'gpt-6.1-terra-fast'
    const state = snapshot(terra, { groups: [{ id: 'chatgpt', models: [terra, terraFast, ultra, 'gpt-6.1-terra-ultrafast'].map(id => ({ id })) }] })
    assert.deepEqual(rows(state, true), [['normal', terra], ['fast', terraFast]])
  })

  it('does not render for unmatched providers, unroutable normal selections, or incomplete rosters', () => {
    assert.equal(rows(snapshot(normal, { current: { provider: 'other', model: normal } }), true), undefined)
    assert.equal(rows(snapshot(normal, { routable: false }), true), undefined)
    assert.equal(rows(snapshot(normal, { groups: [{ provider: { id: 'chatgpt' }, models: [{ id: fast }] }] }), true), undefined)
  })

  it('preserves explicit effort and does not invent effort for provider defaults', () => {
    const current: ModelSelection = { provider: 'chatgpt', model: normal, reasoningEffort: 'high' }
    const state = snapshot(normal, { current })
    assert.deepEqual(speedSelection(current, state, 'fast', false), { ...current, model: fast })
    const noEffort = snapshot()
    assert.deepEqual(speedSelection(noEffort.current, noEffort, 'fast', false), { provider: 'chatgpt', model: fast })
  })

  it('rejects a click when selection, effort, or native pending state changed', () => {
    const current = snapshot().current
    assert.equal(speedSelection(current, snapshot(fast), 'fast', false), undefined)
    assert.equal(speedSelection(current, snapshot(normal, { current: { provider: 'chatgpt', model: normal, reasoningEffort: 'low' } }), 'fast', false), undefined)
    assert.equal(speedSelection(current, snapshot(normal, { status: 'selecting' }), 'fast', false), undefined)
    assert.equal(speedSelection(current, snapshot(normal, { pending: { model: fast } }), 'fast', false), undefined)
  })
})
