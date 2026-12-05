/** The subset of the optional DSH settings service used by this binding. */
interface SettingsWriter {
  describe(options?: { redactSecrets?: boolean }): readonly { ns: string, revision: number }[]
  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): Promise<void>
}

/** Live opt-in backed by the host's own revisioned, persistent Settings service. */
export interface UltraFastSettings {
  allowed(): boolean
  editable(): boolean
  /** Persist an explicit selection, returning whether the effective policy changed. */
  set(value: boolean): Promise<boolean>
}

export class UltraFastSettingsError extends Error {}

/** No separate configuration file or hard dependency on the settings service. */
export function bindUltraFastSettings(
  namespace: string | undefined,
  service: () => SettingsWriter | undefined,
  readValue: () => boolean | undefined,
): UltraFastSettings {
  function writer(): SettingsWriter | undefined {
    if (namespace === undefined || namespace.length === 0) return undefined
    const settings = service()
    return typeof settings?.describe === 'function' && typeof settings.update === 'function' ? settings : undefined
  }

  const allowed = () => writer() !== undefined && readValue() === true
  // Changes from two browser windows must not overtake each other; a failed
  // write does not poison the queue or mark the requested value as active.
  let writes: Promise<unknown> = Promise.resolve()
  return {
    allowed,
    editable: () => writer() !== undefined,
    set(value) {
      const change = writes.then(async () => {
        if (typeof value !== 'boolean') throw new UltraFastSettingsError('The UltraFast setting must be a boolean.')
        const settings = writer()
        if (namespace === undefined || settings === undefined) {
          throw new UltraFastSettingsError('ChatGPT settings are not available on this host.')
        }
        if (allowed() === value) return false
        try {
          const revision = settings.describe({ redactSecrets: true }).find(entry => entry.ns === namespace)?.revision
          if (revision === undefined) throw new Error('ChatGPT settings entry not found')
          await settings.update(namespace, { allowUltraFast: value }, revision)
          if (allowed() !== value) throw new Error('ChatGPT settings write not reflected')
        } catch {
          // Keep implementation errors (which can carry paths and other settings)
          // on the host side, not in a public RPC failure payload.
          throw new UltraFastSettingsError('Could not save the UltraFast setting. Refresh the settings card and try again.')
        }
        return true
      })
      writes = change.catch(() => {})
      return change
    },
  }
}
