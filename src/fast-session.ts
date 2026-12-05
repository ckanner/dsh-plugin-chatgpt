import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { SERVICE_TIER_VARIANTS } from './models/served.ts'

interface SessionRegistry { get(id: string): object | undefined }
interface Agent {
  session: object
  status: string
  model: { current(): { provider: string, model: string } | undefined }
}
interface SessionController { resolveAgent(id: string): Promise<Agent | { agent: Agent } | { error: unknown }> }

/** Fast is attached to a live session and its base model, never a global default. */
export function bindFastSession(get: (name: string) => unknown, provider: string) {
  const preferences = new WeakMap<object, string>()
  const sessions = () => get('sessions') as SessionRegistry | undefined
  function enabled(id: string, model: string): boolean {
    const session = sessions()?.get(id)
    return session !== undefined && preferences.get(session) === model
  }
  async function access(id: string, model: string, value?: boolean): Promise<boolean> {
    const controller = get('sessionController') as SessionController | undefined
    if (typeof controller?.resolveAgent !== 'function' || !SERVICE_TIER_VARIANTS.some(entry => entry.base === model && entry.tier === 'priority')) {
      throw new RemoteError('chatgpt/speed-unavailable', 'Fast is unavailable for this model or host.', {})
    }
    const result = await controller.resolveAgent(id)
    if ('error' in result) throw result.error
    const agent = 'agent' in result ? result.agent : result
    const selected = agent.model.current()
    if (sessions()?.get(id) !== agent.session || selected?.provider !== provider || selected.model !== model) {
      throw new RemoteError('chatgpt/speed-stale', 'The current model changed. Reopen the speed menu.', {})
    }
    if (value !== undefined) {
      if (agent.status === 'running') throw new RemoteError('chatgpt/speed-busy', 'Wait until the current turn finishes.', {})
      if (value) preferences.set(agent.session, model)
      else preferences.delete(agent.session)
    }
    return preferences.get(agent.session) === model
  }
  return { enabled, access }
}

export type FastSession = ReturnType<typeof bindFastSession>
