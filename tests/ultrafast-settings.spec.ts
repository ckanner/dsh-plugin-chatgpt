import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SettingsService } from '@deepseek-ai/cordis'
import { bindUltraFastSettings, UltraFastSettingsError } from '../src/ultrafast-settings.ts'

describe('UltraFast opt-in', () => {
  it('fails closed when native Settings or the plugin entry identity is missing', async () => {
    const noSettings = bindUltraFastSettings('chatgpt', () => undefined, () => true)
    const noEntry = bindUltraFastSettings(undefined, () => { throw new Error('must not look up another entry') }, () => true)
    for (const binding of [noSettings, noEntry]) {
      assert.equal(binding.allowed(), false)
      assert.equal(binding.editable(), false)
      await assert.rejects(binding.set(true), UltraFastSettingsError)
    }
  })

  it('persists the opt-in through the owning native settings entry and reads the live value on restart', async () => {
    let saved: boolean | undefined
    let revision = 17
    let updates = 0
    const service: SettingsService = {
      configure: () => () => {},
      describe(options) {
        assert.equal(options?.redactSecrets, true)
        return [{ ns: 'chatgpt', revision: 1 }, { ns: 'my-chatgpt', revision }]
      },
      async update(ns, patch, expectedRevision) {
        assert.equal(ns, 'my-chatgpt')
        assert.equal(expectedRevision, revision)
        assert.deepEqual(Object.keys(patch), ['allowUltraFast'])
        assert.equal(typeof patch.allowUltraFast, 'boolean')
        saved = patch.allowUltraFast === true
        revision += 1
        updates += 1
      },
    }
    const bindingOf = () => bindUltraFastSettings('my-chatgpt', () => service, () => saved)
    const first = bindingOf()
    assert.equal(first.allowed(), false)
    assert.equal(first.editable(), true)
    assert.equal(await first.set(false), false)
    assert.equal(updates, 0)
    await assert.rejects(first.set('true' as unknown as boolean), UltraFastSettingsError)
    assert.equal(updates, 0)
    assert.equal(await first.set(true), true)
    assert.equal(updates, 1)
    // A re-created plugin binds to the native Settings value, not a process cache.
    const restarted = bindingOf()
    assert.equal(restarted.allowed(), true)
    assert.equal(await restarted.set(false), true)
    assert.equal(first.allowed(), false)
    assert.equal(updates, 2)
  })

  it('does not let a later disable overtake a pending enable', async () => {
    let current = false
    let entered!: () => void
    let resume!: () => void
    const writing = new Promise<void>(resolve => { entered = resolve })
    const blocked = new Promise<void>(resolve => { resume = resolve })
    const binding = bindUltraFastSettings('chatgpt', () => ({
      configure: () => () => {},
      describe: () => [{ ns: 'chatgpt', revision: 0 }],
      async update(_ns, patch) {
        if (patch.allowUltraFast === true) {
          entered()
          await blocked
        }
        current = patch.allowUltraFast === true
      },
    }), () => current)
    const enabled = binding.set(true)
    await writing
    const disabled = binding.set(false)
    assert.equal(binding.allowed(), false, 'before the durable enable completes')
    resume()
    assert.deepEqual(await Promise.all([enabled, disabled]), [true, true])
    assert.equal(binding.allowed(), false)
  })
})
